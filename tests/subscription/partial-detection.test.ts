import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { test, type TestContext } from 'node:test';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { StorageManager, subscriptionSummary } from '../../src/main/storage/store';
import { fetchSubscription } from '../../src/main/subscription/fetcher';
import { importIpNodes } from '../../src/main/subscription/ip-nodes';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import type { IpImport, ProfileItem } from '../../src/shared/types';

const auto: IpImport = { mode: 'proxy', protocol: 'auto', auth: 'inline' };
const a = 'http://192.0.2.1:80';
const b = '192.0.2.2:443';
const c = '192.0.2.3:1080';
const initial = [a, 'https://' + b].join('\n');

async function setup(t: TestContext, text = initial) {
  // 所有未标协议的地址均模拟协商失败，不发起网络连接。
  const fail = () => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.destroy());
    return socket;
  };
  t.mock.method(net, 'createConnection', fail);
  t.mock.method(tls, 'connect', fail);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f14-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const { nodes } = await importIpNodes(text, 's', auto);
  const saved: ProfileItem = {
    id: 's', name: 'pool', type: 'remote', url: 'https://example.org/pool', enabled: true,
    autoUpdateInterval: 30, ipImport: auto, status: 'ok', nodes, nodeCount: nodes.length,
    updatedAt: '2026-01-01 01:00', lastUpdateAt: 1000, userInfo: { download: 7 },
  };
  store.saveSubscriptions([saved]);
  store.saveNodes(nodes);
  store.saveState({ activeNodeId: nodes[1].id, selectedNodeName: nodes[1].name });
  const reload = t.mock.fn(async () => ({ success: true }));
  const core = { getStatus: () => ({ running: true }), hotReloadOrRestart: reload } as unknown as MihomoProcessManager;
  let rawText = '';
  const manager = new SubscriptionManager(store, core, async (sub, options) => {
    assert.ok(typeof sub !== 'string');
    // 本地样本允许文档地址，实际仍经过 fetcher、候选提交和内核确认。
    return fetchSubscription({ ...sub, type: 'local', url: undefined }, {
      ...options, preparedSource: { success: true, nodes: [], rawText, userInfo: { download: 9 } },
    });
  });
  const source = (...rows: string[]) => { rawText = rows.join('\n'); };
  const refresh = (...rows: string[]) => { source(...rows); return manager.updateSubscription('s'); };
  return { manager, saved, store, dir, reload, refresh, source, current: () => store.getSubscriptions()[0] };
}

test('F14 两个自动识别地址一成一败，首次只导入成功项，刷新时保留匹配的旧节点', async () => {
  const text = ['192.0.2.1:80', b].join('\n');
  const detect = async ({ port }: { port: number }) => port === 80 ? 'http' as const : undefined;
  const first = await importIpNodes(text, 's', auto, { detect });
  assert.equal(first.nodes.length, 1);
  assert.equal(first.skippedEndpoints, 1);
  const previous = await importIpNodes(text, 's', auto, { detect: async () => 'socks5' });
  const result = await importIpNodes(text, 's', auto, {
    detect, previous: { nodes: previous.nodes, updatedAt: '2026-01-01 01:00' },
  });
  assert.equal(result.nodes.length, 2);
  assert.equal(result.nodes[0].type, 'http');
  assert.deepEqual(result.nodes[1], previous.nodes[1]);
  assert.equal(result.skippedEndpoints, 0);
});

test('F14 全部识别失败时保留节点、选择和流量，不重复应用旧版本', async t => {
  const { store, current, saved, reload, refresh } = await setup(t);
  const result = await refresh('192.0.2.1:80', b);
  assert.equal(result.success, false);
  assert.match(result.error!, /全部 2 项/);
  assert.equal(current().status, 'error');
  assert.deepEqual(current().nodes, saved.nodes);
  assert.deepEqual(current().userInfo, saved.userInfo);
  assert.equal(current().lastUpdateAt, 1000);
  assert.equal(store.getState().activeNodeId, saved.nodes![1].id);
  assert.equal(reload.mock.callCount(), 0);
});

test('F14 部分成功沿用仍在源中的旧节点和选择，复核记录可重启读取，恢复后清除', async t => {
  const { saved, current, store, dir, refresh } = await setup(t);
  const active = saved.nodes![1];
  store.saveNodes([saved.nodes![0], { ...active, delay: 55 }]);
  assert.ok((await refresh(a, b, c)).success);
  assert.equal(current().status, 'partial');
  assert.equal(current().nodeCount, 2);
  assert.equal(current().retainedEndpoints, 1);
  assert.equal(current().skippedEndpoints, 1);
  assert.equal(current().userInfo?.download, 9);
  assert.equal(store.getState().activeNodeId, active.id);
  assert.equal(store.getNodes()[1].delay, 55);
  const restored = new StorageManager(dir).getSubscriptions()[0];
  assert.deepEqual(restored.ipReview, {
    previousUpdatedAt: saved.updatedAt, previousCount: 2,
    entries: [{ address: b, retainedProtocol: 'https' }, { address: c }],
  });
  assert.equal(restored.status, 'partial');
  assert.equal(subscriptionSummary(restored).ipReview, undefined);
  assert.ok((await refresh(a, 'socks5://' + b, 'http://' + c)).success);
  assert.equal(current().status, 'ok');
  assert.equal(current().nodeCount, 3);
  assert.equal(current().nodes![1].type, 'socks5');
  assert.equal(current().ipReview, undefined);
  assert.equal(current().retainedEndpoints, undefined);
  assert.equal(current().skippedEndpoints, 0);
});

test('F14 定时刷新移除已撤销节点，后续批量刷新不从历史记录复活该节点', async t => {
  const { manager, store, current, source, saved } = await setup(t);
  source(a, c);
  await manager.checkScheduledUpdates();
  assert.equal(current().status, 'partial');
  assert.deepEqual(store.getNodes().map(n => n.server), ['192.0.2.1']);
  assert.notEqual(store.getState().activeNodeId, saved.nodes![1].id);
  source(a, b);
  assert.ok((await manager.updateAllSubscriptions()).success);
  assert.equal(current().nodeCount, 1);
  assert.equal(current().retainedEndpoints, 0);
  assert.deepEqual(current().ipReview?.entries, [{ address: b }]);
  source(a);
  assert.ok((await manager.updateAllSubscriptions()).success);
  assert.equal(current().status, 'ok');
  assert.equal(current().ipReview, undefined);
});

test('F14 同地址多账号逐一匹配，删除、换密码、换端口和新账号均不沿用，复核快照不含凭据或备注', async t => {
  const auth = b + ':alice:secret';
  const { refresh, current } = await setup(t, [a, 'http://' + auth + ' # label', 'https://' + b + ':bob:secret'].join('\n'));
  assert.ok((await refresh(a, auth, b + ':bob:changed', b + ':carol:secret', '192.0.2.2:8443:alice:secret')).success);
  assert.equal(current().retainedEndpoints, 1);
  assert.equal(current().skippedEndpoints, 3);
  assert.equal(current().nodeCount, 2);
  assert.deepEqual(current().nodes![1].protocolConfig, { username: 'alice', password: 'secret' });
  assert.doesNotMatch(JSON.stringify(current().ipReview), /alice|bob|carol|secret|changed|label/);
  assert.ok((await refresh(a, b + ':bob:secret')).success);
  assert.equal(current().nodeCount, 1);
});

test('F14 明确指定新协议时不补回旧协议，旧协议有歧义时也不自动选择', async t => {
  const { refresh, current } = await setup(t, [a, 'http://' + b, 'https://' + b].join('\n'));
  await refresh(a, b);
  assert.equal(current().nodeCount, 1);
  await refresh(a, 'https://' + b);
  await refresh(a, b, 'socks5://' + b);
  assert.equal(current().retainedEndpoints, 0);
  assert.deepEqual(current().nodes?.map(n => n.type), ['http', 'socks5']);
});

test('F14 切换来源后即使第一次刷新失败也不能借用原来源的协议', async t => {
  const { manager, refresh, current } = await setup(t);
  await manager.editSubscription({ id: 's', name: '新源', url: 'https://example.org/new' });
  assert.equal((await refresh(b)).success, false);
  await refresh(a, b);
  assert.equal(current().retainedEndpoints, 0);
  assert.equal(current().nodeCount, 1);
  assert.equal(current().ipReview?.previousCount, 0);
  await refresh(a, 'http://' + b);
  await refresh(a, b);
  assert.equal(current().retainedEndpoints, 1);
});

test('F14 远程列表中禁止识别的地址不能通过沿用旧协议重新加入', async t => {
  const { saved } = await setup(t);
  const result = await fetchSubscription(saved, {
    preparedSource: { success: true, nodes: [], rawText: [a, b].join('\n') },
  });
  assert.equal(result.nodes.length, 1);
  assert.equal(result.retainedEndpoints, 0);
  assert.equal(result.skippedEndpoints, 1);
});

test('F14 内核拒绝时保持上次快照，确认重试后才发布新复核记录', async t => {
  const { manager, current, reload, refresh } = await setup(t);
  await refresh(a, b);
  const before = structuredClone(current().ipReview);
  reload.mock.mockImplementationOnce(async () => ({ success: false }));
  assert.equal((await refresh(a, c)).success, false);
  assert.equal(current().failureStage, 'apply');
  assert.deepEqual(current().ipReview, before);
  assert.equal(current().nodeCount, 2);
  assert.ok((await manager.retryApply()).success);
  assert.equal(current().nodeCount, 1);
  assert.equal(current().status, 'partial');
  assert.deepEqual(current().ipReview?.entries, [{ address: c }]);
});
