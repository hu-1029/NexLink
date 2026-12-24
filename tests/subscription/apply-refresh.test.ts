import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SubscriptionsPage } from '../../src/renderer/pages/subscriptions/SubscriptionsPage';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { tunServiceManager } from '../../src/main/network/service-manager';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import type { ProxyNode } from '../../src/shared/types';

function node(id: string, port: number): ProxyNode {
  return { id: id + port, name: id + port, type: 'http', server: '192.0.2.1', port, subscriptionId: id };
}

function setup(t: TestContext, ids = ['A']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-apply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  store.saveSubscriptions(ids.map(id => ({
    id, name: id, url: 'https://example.org/' + id, type: 'remote', status: 'ok', enabled: true,
    updatedAt: '上次更新', lastUpdateAt: 123, nodeCount: 1, nodes: [node(id, 1000)], userInfo: { download: 1 },
  })));
  store.saveNodes(ids.map(id => node(id, 1000)));
  store.saveState({ activeNodeId: 'A1000', selectedNodeName: 'A1000' });
  const calls: string[][] = [];
  const fetched: string[] = [];
  const core = {
    getStatus: () => ({ running: true }),
    apply: async (): Promise<{ success: boolean; error?: string }> => ({ success: false, error: '配置预检失败' }),
    hotReloadOrRestart: async ({ nodes }: { nodes: ProxyNode[] }) => {
      calls.push(nodes.map(n => n.id));
      return core.apply();
    },
  };
  const manager = new SubscriptionManager(store, core as unknown as MihomoProcessManager, async sub => {
    assert.ok(typeof sub !== 'string');
    fetched.push(sub.id);
    if (sub.id === 'C') return { success: false, nodes: [], error: '节点解析失败', failureStage: 'parse' };
    return { success: true, nodes: [node(sub.id, 2000)], userInfo: { download: 2 } };
  });
  return { manager, dir, store, core, calls, fetched };
}

for (const failure of ['预检失败', '热重载拒绝', '异常']) {
  test('F05 单源' + failure + '保留节点、选中状态和流量，重试一次且不重新拉取', async t => {
    const { manager, dir, store, core, calls, fetched } = setup(t);
    core.apply = async () => {
      assert.equal(store.getSubscriptions()[0].status, 'applying');
      assert.equal(store.getNodes()[0].id, 'A1000');
      if (failure === '异常') throw new Error('连接中断');
      return { success: false, error: failure };
    };
    const result = await manager.updateSubscription('A');
    assert.equal(result.success, false);
    assert.match(result.error!, /应用失败/);
    const saved = new StorageManager(dir);
    const record = saved.getSubscriptions()[0];
    assert.equal(record.status, 'error');
    assert.equal(record.failureStage, 'apply');
    assert.match(record.errorMessage!, new RegExp(failure === '异常' ? '连接中断' : failure));
    assert.equal(record.nodes?.[0].id, 'A1000');
    assert.equal(record.userInfo?.download, 1);
    assert.equal(record.lastUpdateAt, 123);
    assert.equal(saved.getNodes()[0].id, 'A1000');
    assert.equal(saved.getState().activeNodeId, 'A1000');
    core.apply = async () => ({ success: true });
    const results = await Promise.all([manager.retryApply(), manager.retryApply()]);
    assert.ok(results.every(r => r.success));
    assert.deepEqual(calls, [['A2000'], ['A2000']]);
    assert.deepEqual(fetched, ['A']);
    const applied = new StorageManager(dir);
    assert.equal(applied.getSubscriptions()[0].status, 'ok');
    assert.equal(applied.getSubscriptions()[0].userInfo?.download, 2);
    assert.ok(applied.getSubscriptions()[0].lastAppliedAt);
    assert.equal(applied.getState().activeNodeId, 'A2000');
    assert.equal(applied.getNodes()[0].id, 'A2000');
  });
}

test('F05 批量失败区分解析和应用，恢复后合并重试，只提交成功解析的订阅', async t => {
  const { manager, store, calls, core, fetched } = setup(t, ['A', 'B', 'C']);
  const result = await manager.updateAllSubscriptions();
  assert.equal(result.success, false);
  assert.deepEqual(store.getSubscriptions().map(s => s.failureStage), ['apply', 'apply', 'parse']);
  assert.deepEqual(store.getNodes().map(n => n.id), ['A1000', 'B1000', 'C1000']);
  core.apply = async () => ({ success: true });
  assert.equal((await manager.retryApply()).success, true);
  assert.deepEqual(store.getSubscriptions().map(s => s.status), ['ok', 'ok', 'error']);
  assert.deepEqual(store.getNodes().map(n => n.id), ['A2000', 'B2000', 'C1000']);
  assert.deepEqual(calls, [['A2000', 'B2000', 'C1000'], ['A2000', 'B2000', 'C1000']]);
  assert.equal(fetched.length, 3);
});

test('F05 批量与手动刷新共用下载时，批量收尾不得自动重试已失败的配置', async t => {
  const { store, core, calls } = setup(t, ['A', 'B']);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const manager = new SubscriptionManager(store, core as unknown as MihomoProcessManager, async sub => {
    assert.ok(typeof sub !== 'string');
    if (sub.id === 'B') {
      await wait;
      return { success: false, nodes: [], error: '下载失败' };
    }
    return { success: true, nodes: [node(sub.id, 2000)] };
  });
  const batch = manager.updateAllSubscriptions();
  assert.equal((await manager.updateSubscription('A')).success, false);
  release();
  assert.equal((await batch).success, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(store.getSubscriptions().map(s => s.failureStage), ['apply', 'fetch']);
});

test('F05 修改来源或删除后不能重试过期配置', async t => {
  const { manager, calls, store } = setup(t, ['A', 'B']);
  await manager.updateAllSubscriptions();
  await manager.editSubscription({ id: 'A', name: 'A', url: 'https://example.org/new' });
  await manager.deleteSubscription('B');
  const before = calls.length;
  assert.equal((await manager.retryApply()).success, false);
  assert.equal(calls.length, before);
  assert.equal(store.getSubscriptions()[0].status, 'pending');
});

test('F05 内核应用期间切换来源，迟到的确认不能提交旧节点', async t => {
  const { manager, core, store, calls } = setup(t);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  core.apply = async () => { notify(); await wait; return { success: true }; };
  const updating = manager.updateSubscription('A');
  await started;
  await manager.editSubscription({ id: 'A', name: 'new', url: 'https://example.org/new' });
  release();
  assert.equal((await updating).success, false);
  assert.deepEqual(calls, [['A2000'], ['A1000']]);
  assert.equal(store.getNodes()[0].id, 'A1000');
  assert.equal(store.getSubscriptions()[0].status, 'pending');
});

test('F05 订阅页展示未应用和重试入口，成功后移除提示', async t => {
  const { manager, store, core } = setup(t);
  // React 服务端渲染使用 Zustand 初始快照。
  const initial = useProfileStore.getInitialState();
  const old = initial.subscriptions;
  t.after(() => { initial.subscriptions = old; });
  await manager.updateSubscription('A');
  initial.subscriptions = store.getSubscriptions();
  const failed = renderToStaticMarkup(createElement(SubscriptionsPage));
  assert.match(failed, /未应用/);
  assert.match(failed, /已下载，应用失败/);
  assert.match(failed, /重试应用/);
  core.apply = async () => ({ success: true });
  await manager.retryApply();
  initial.subscriptions = store.getSubscriptions();
  const success = renderToStaticMarkup(createElement(SubscriptionsPage));
  assert.doesNotMatch(success, /重试应用|应用失败|未应用/);
  assert.match(success, /正常/);
});

test('F05 真实 Mihomo 预检，模拟 API 拒绝后保留配置文件，重试相同配置仍会下发', async t => {
  const resources = path.resolve('resources');
  if (process.platform !== 'win32' || !['mihomo/mihomo.exe', 'rules/geosite.dat', 'rules/geoip.metadb']
    .every(file => fs.existsSync(path.join(resources, file)))) {
    return t.skip('需要本机 Windows 内核与规则文件');
  }
  const { dir, store } = setup(t);
  const core = new MihomoProcessManager();
  core.initialize(dir, resources);
  const file = path.join(dir, 'runtime', 'config.yaml');
  fs.writeFileSync(file, 'mode: rule\n');
  const sent: string[] = [];
  let restarts = 0;
  Object.assign(core, {
    currentStatus: { ...core.getStatus(), running: true, state: 'running' },
    tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }),
    restartInternal: async () => { restarts++; return { success: false }; },
    apiClient: {
      reloadConfigs: async (candidate: string) => {
        sent.push(fs.readFileSync(candidate, 'utf8'));
        return sent.length > 1;
      },
      selectProxy: async () => true,
      startTrafficStream: () => () => {},
      startLogStream: () => () => {},
    },
  });
  const manager = new SubscriptionManager(store, core, async () => ({ success: true, nodes: [node('A', 2000)] }));
  store.saveSettings({ customRules: ['INVALID-RULE,example.org,DIRECT'] });
  assert.equal((await manager.updateSubscription('A')).success, false);
  assert.equal(sent.length, 0);
  assert.match(store.getSubscriptions()[0].errorMessage!, /预检失败/);
  assert.ok(!store.getSubscriptions()[0].errorMessage!.includes(dir));
  assert.equal(fs.readFileSync(file, 'utf8'), 'mode: rule\n');
  store.saveSettings({ customRules: [] });
  assert.equal((await manager.retryApply()).success, false);
  assert.equal(sent.length, 1, store.getSubscriptions()[0].errorMessage);
  assert.equal(fs.readFileSync(file, 'utf8'), 'mode: rule\n');
  assert.equal(fs.existsSync(path.join(dir, 'runtime', 'config.pending.yaml')), false);
  assert.equal((await manager.retryApply()).success, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.equal(fs.readFileSync(file, 'utf8'), sent[1]);
  assert.equal(restarts, 0);

  // 服务分支只操作模拟的锁定目录接口，不调用系统安装的服务。
  const lockedCopies: string[] = [];
  t.mock.method(tunServiceManager, 'reloadCoreViaService', async (content: string) => {
    lockedCopies.push(content);
    return { ok: true, lockedConfigPath: 'locked-config' };
  });
  Object.assign(core, {
    runMode: 'service',
    apiClient: { reloadConfigs: async () => { throw new Error('服务重载被拒绝'); } },
  });
  const rejected = await core.hotReloadOrRestart({
    nodes: [node('A', 3000)], settings: store.getSettings(), preserveRunning: true,
  });
  assert.equal(rejected.success, false);
  assert.equal(lockedCopies.length, 2);
  assert.equal(lockedCopies[1], sent[1]);
  assert.equal(fs.readFileSync(file, 'utf8'), sent[1]);
  assert.equal(restarts, 0);
});
