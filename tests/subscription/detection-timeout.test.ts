import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { StorageManager } from '../../src/main/storage/store';
import { DetectionBatch, DetectionTimeout } from '../../src/main/subscription/detection-batch';
import { importIpNodes } from '../../src/main/subscription/ip-nodes';
import { fetchSubscription } from '../../src/main/subscription/fetcher';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { IP_DETECTION_LIMIT_MS } from '../../src/shared/constants';
import type { IpImport, ProfileItem, ProxyNode } from '../../src/shared/types';

const auto: IpImport = { mode: 'proxy', protocol: 'auto', auth: 'none' };
const slow = Array.from({ length: 600 }, (_, i) => '192.0.2.1:' + (10000 + i)).join('\n');
const mixed = 'http://192.0.2.1:8888\n' + slow;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  return t.mock.timers;
}

test('F13 600 个慢地址共用一次预算，识别器忽略取消也能按时返回，迟到结果不产生进度', async t => {
  const timer = clock(t);
  const signals: AbortSignal[] = [];
  const progress: number[] = [];
  let finish!: (p: 'http') => void;
  const late = new Promise<'http'>(resolve => { finish = resolve; });
  const task = importIpNodes(mixed, 's', auto, {
    detect: async (_, signal) => { signals.push(signal!); return late; },
    onProgress: done => progress.push(done),
  });
  assert.equal(signals.length, 6);
  timer.tick(IP_DETECTION_LIMIT_MS - 1);
  assert.ok(signals.every(s => !s.aborted));
  timer.tick(1);
  await assert.rejects(task, DetectionTimeout);
  assert.ok(signals.every(s => s.aborted));
  finish('http');
  await tick();
  assert.equal(signals.length, 6);
  assert.deepEqual(progress, [0, 1]);
});

test('F13 暂停时不分配新地址、不提交最后一行，继续后复用同一批结果', async t => {
  clock(t);
  const batch = new DetectionBatch();
  const progress: number[] = [];
  let calls = 0;
  const task = importIpNodes(slow.split('\n').slice(0, 9).join('\n'), 's', auto, {
    batch, detect: async () => { calls++; return 'http'; },
    onProgress: done => progress.push(done),
  });
  assert.equal(batch.setPaused(true), true);
  await tick();
  assert.equal(calls, 6);
  assert.deepEqual(progress, [0]);
  assert.equal(batch.setPaused(false), true);
  const result = await task;
  assert.equal(calls, 9);
  assert.equal(result.nodes.length, 9);
  assert.equal(batch.setPaused(true), false);
});

for (const stop of ['取消', '超时']) {
  test('F13 暂停中' + stop + '会释放等待，已完成的部分结果也不得提交', async t => {
    const timer = clock(t);
    const batch = new DetectionBatch();
    const controller = new AbortController();
    const task = importIpNodes(mixed, 's', auto, {
      signal: controller.signal, batch, detect: async () => 'http',
    });
    batch.setPaused(true);
    await tick();
    if (stop === '取消') controller.abort();
    else timer.tick(IP_DETECTION_LIMIT_MS);
    await assert.rejects(task, stop === '取消' ? { name: 'AbortError' } : DetectionTimeout);
    assert.equal(batch.paused, undefined);
    assert.equal(batch.setPaused(false), false);
  });
}

test('F13 指定协议或全量带协议前缀时不进入自动识别', async t => {
  const timer = clock(t);
  const detect = t.mock.fn(async () => 'http' as const);
  const fixed = importIpNodes(slow, 's', { ...auto, protocol: 'https' }, { detect });
  const explicit = importIpNodes('http://192.0.2.1:80', 's', auto, { detect });
  timer.tick(IP_DETECTION_LIMIT_MS * 2);
  assert.equal((await fixed).nodes.length, 600);
  assert.equal((await explicit).nodes.length, 1);
  assert.equal(detect.mock.callCount(), 0);
});

function setup(t: TestContext, fetcher: typeof fetchSubscription) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f13-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const node: ProxyNode = { id: 'old', name: 'old', server: '192.0.2.1', port: 80, type: 'http', subscriptionId: 's' };
  const sub: ProfileItem = {
    id: 's', name: 'pool', type: 'remote', enabled: true, url: 'https://example.org/list', ipImport: auto,
    status: 'ok', nodes: [node], nodeCount: 1, updatedAt: '旧版本', lastUpdateAt: 123, lastAppliedAt: 456,
    userInfo: { download: 100 }, autoUpdateInterval: 30,
  };
  store.saveSubscriptions([sub]);
  store.saveNodes([node]);
  store.saveState({ activeNodeId: node.id, selectedNodeName: node.name });
  const reload = t.mock.fn(async () => ({ success: true }));
  const core = { getStatus: () => ({ running: true }), hotReloadOrRestart: reload } as unknown as MihomoProcessManager;
  return { manager: new SubscriptionManager(store, core, fetcher), store, dir, node, reload };
}

test('F13 定时刷新超时关闭所有连接，保留上次节点和流量，按失败退避后可恢复', async t => {
  const timer = clock(t);
  // 模拟永不建立连接的套接字，所有分支均不访问网络。
  const sockets: net.Socket[] = [];
  const stall = () => {
    const socket = new net.Socket();
    sockets.push(socket);
    return socket;
  };
  t.mock.method(net, 'createConnection', stall);
  t.mock.method(tls, 'connect', stall);
  let calls = 0;
  const { manager, store, dir, node, reload } = setup(t, async (sub, options) => {
    calls++;
    assert.ok(typeof sub !== 'string');
    // 本地合成列表允许使用文档地址，保留远程订阅的定时调度行为。
    return fetchSubscription({ ...sub, type: 'local', url: undefined }, {
      ...options, preparedSource: { success: true, nodes: [], rawText: calls === 1 ? mixed : 'http://192.0.2.2:8080' },
    });
  });
  const refresh = manager.checkScheduledUpdates();
  assert.equal(sockets.length, 6);
  for (let i = 0; i < IP_DETECTION_LIMIT_MS / 1000; i++) {
    timer.tick(1000);
    await tick();
  }
  await refresh;
  assert.ok(sockets.length > 6 && sockets.every(s => s.destroyed));
  assert.equal(reload.mock.callCount(), 0);
  const restored = new StorageManager(dir);
  const sub = restored.getSubscriptions()[0];
  assert.equal(sub.failureStage, 'detect');
  assert.match(sub.errorMessage!, /上限/);
  assert.deepEqual(sub.nodes, [node]);
  assert.deepEqual(sub.userInfo, { download: 100 });
  assert.equal(sub.lastUpdateAt, 123);
  assert.equal(sub.lastAppliedAt, 456);
  assert.equal(restored.getState().activeNodeId, 'old');
  await manager.checkScheduledUpdates();
  assert.equal(calls, 1);
  timer.tick(30 * 60 * 1000);
  await manager.checkScheduledUpdates();
  assert.equal(store.getSubscriptions()[0].status, 'ok');
  assert.equal(store.getNodes()[0].port, 8080);
  assert.equal(reload.mock.callCount(), 1);
});

for (const action of ['停止刷新', '停用', '删除', '停止调度', '关闭自动更新']) {
  test('F13 ' + action + '后，迟到的定时结果不写回、不额外重载', async t => {
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const { manager, store, reload } = setup(t, async (_, options) => {
      signal = options?.signal;
      await wait;
      return { success: true, nodes: [{ id: 'late', name: 'late', type: 'http', server: '192.0.2.2', port: 99 }] };
    });
    const refreshing = manager.checkScheduledUpdates();
    if (action === '停用') await manager.toggleSubscription('s');
    else if (action === '删除') await manager.deleteSubscription('s');
    else if (action === '停止调度') manager.stopScheduler();
    else if (action === '关闭自动更新') await manager.editSubscription({ id: 's', name: 'pool', autoUpdateInterval: 0 });
    else assert.ok(manager.cancelRefresh('s'));
    assert.ok(signal?.aborted);
    const before = structuredClone(store.getSubscriptions());
    if (action !== '删除') assert.equal(before[0].failureStage, 'cancelled');
    const count = reload.mock.callCount();
    release();
    await refreshing;
    assert.deepEqual(store.getSubscriptions(), before);
    assert.ok(store.getNodes().every(n => n.id !== 'late'));
    assert.equal(reload.mock.callCount(), count);
  });
}

test('F13 列表排队期间停用下一份订阅，轮到它时不再拉取', async t => {
  const fetched: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { manager, store } = setup(t, async sub => {
    assert.ok(typeof sub !== 'string');
    fetched.push(sub.id);
    await wait;
    return { success: false, nodes: [], error: '模拟失败' };
  });
  const [first] = store.getSubscriptions();
  store.saveSubscriptions([first, { ...first, id: 'second', nodes: [], nodeCount: 0 }]);
  const refreshing = manager.checkScheduledUpdates();
  await manager.toggleSubscription('second');
  release();
  await refreshing;
  assert.deepEqual(fetched, ['s']);
});

test('F13 停止后立即重试，旧刷新返回时不覆盖新结果', async t => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const { manager, store, reload } = setup(t, async () => {
    const id = ++calls === 1 ? 'stopped' : 'new';
    if (id === 'stopped') await wait;
    return { success: true, nodes: [{ id, name: id, type: 'http', server: '192.0.2.2', port: 8080, subscriptionId: 's' }] };
  });
  const old = manager.updateSubscription('s');
  assert.ok(manager.cancelRefresh('s'));
  assert.ok((await manager.updateSubscription('s')).success);
  release();
  assert.ok((await old).cancelled);
  assert.equal(store.getSubscriptions()[0].status, 'ok');
  assert.equal(store.getNodes()[0].id, 'new');
  assert.equal(reload.mock.callCount(), 1);
});
