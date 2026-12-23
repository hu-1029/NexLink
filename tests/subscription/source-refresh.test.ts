import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { StorageManager } from '../../src/main/storage/store';
import { fetchSubscription, type FetchSubscriptionResult } from '../../src/main/subscription/fetcher';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';

const A = 'https://a.example/sub';
const B = 'https://b.example/sub';
function result(port: number): FetchSubscriptionResult {
  return {
    success: true, userInfo: { download: port }, skippedEndpoints: port,
    nodes: [{ id: String(port), name: String(port), type: 'http', server: '192.0.2.1', port, subscriptionId: 's' }],
  };
}

function setup(t: TestContext, fetcher?: typeof fetchSubscription) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const saved = result(1000);
  store.saveNodes(saved.nodes);
  store.saveSubscriptions([{
    id: 's', name: 'S', type: 'remote', url: A, enabled: true, autoUpdateInterval: 30,
    status: 'ok', updatedAt: '从未更新', nodeCount: 1, nodes: saved.nodes, userInfo: saved.userInfo,
  }]);
  const calls: {
    url?: string; signal?: AbortSignal;
    resolve: (value: FetchSubscriptionResult) => void; reject: (error: Error) => void;
  }[] = [];
  const reloads: number[][] = [];
  const core = {
    getStatus: () => ({ running: true }),
    hotReloadOrRestart: async ({ nodes }: { nodes: { port: number }[] }) => {
      reloads.push(nodes.map(n => n.port));
      return { success: true };
    },
  } as unknown as MihomoProcessManager;
  // 故意允许取消后返回结果，验证写回保护独立于网络层。
  const delayedFetch: typeof fetchSubscription = (sub, options) => new Promise((resolve, reject) => {
    calls.push({ url: typeof sub === 'string' ? sub : sub.url, signal: options?.signal, resolve, reject });
  });
  const manager = new SubscriptionManager(store, core, fetcher ?? delayedFetch);
  const edit = (url: string) => manager.editSubscription({ id: 's', name: 'S', url });
  const refresh = () => manager.updateSubscription('s');
  const current = () => store.getSubscriptions()[0];
  return { dir, store, manager, edit, refresh, calls, current, reloads };
}

function connectRenderer(t: TestContext, store: StorageManager, manager: SubscriptionManager) {
  const original = globalThis.window;
  const profile = useProfileStore.getState();
  t.after(() => {
    globalThis.window = original;
    useProfileStore.setState(profile, true);
  });
  (globalThis as any).window = { nexlinkAPI: { subscriptions: { update: manager.updateSubscription.bind(manager) } } };
  const sync = () => profile.setSubscriptions(structuredClone(store.getSubscriptions()));
  manager.setOnDataChanged(sync);
  sync();
  return profile;
}

test('F04 新地址立即刷新，旧成功结果晚到不能覆盖节点、流量或已落盘状态', async t => {
  const { dir, edit, refresh, calls, current, reloads } = setup(t);
  const old = refresh();
  await edit(B);
  const latest = refresh();
  assert.deepEqual(calls.map(c => c.url), [A, B]);
  assert.equal(calls[0].signal?.aborted, true);
  calls[1].resolve(result(2000));
  assert.equal((await latest).success, true);
  const snapshot = structuredClone(current());
  calls[0].resolve(result(1001));
  assert.equal((await old).success, false);
  assert.deepEqual(current(), snapshot);
  assert.equal(current().url, B);
  assert.equal(current().status, 'ok');
  assert.equal(current().userInfo?.download, 2000);
  assert.equal(current().skippedEndpoints, 2000);
  assert.deepEqual(reloads, [[2000]]);
  const restarted = new StorageManager(dir);
  assert.equal(restarted.getSubscriptions()[0].nodes?.[0].port, 2000);
  assert.equal(restarted.getNodes()[0].port, 2000);
});

test('F04 A → B → A，旧任务先结束不移除新任务，改名和调整周期仍共用本轮请求', async t => {
  const { manager, refresh, edit, current, calls, reloads } = setup(t);
  const first = manager.checkScheduledUpdates();
  await edit(B);
  const second = manager.updateAllSubscriptions();
  await edit(A);
  const last = refresh();
  assert.deepEqual(calls.map(c => c.url), [A, B, A]);
  calls[0].resolve(result(1001));
  calls[1].reject(new Error('请求超时'));
  await Promise.all([first, second]);
  assert.equal(current().status, 'updating');
  assert.equal(current().lastCheckAt, undefined);
  assert.deepEqual(reloads, []);
  await manager.editSubscription({ id: 's', name: '改名', url: A, autoUpdateInterval: 60 });
  const joined = refresh();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].signal?.aborted, false);
  calls[2].resolve(result(3000));
  assert.ok((await Promise.all([last, joined])).every(r => r.success));
  assert.equal(current().name, '改名');
  assert.equal(current().autoUpdateInterval, 60);
  assert.deepEqual(reloads, [[3000]]);
});

test('F04 稍后刷新取消旧拉取，保留上次节点，旧失败不会让界面报错', async t => {
  const { store, manager, edit, calls, current, reloads } = setup(t);
  const profile = connectRenderer(t, store, manager);
  const old = profile.updateSubscription('s');
  await edit(B);
  assert.equal(calls[0].signal?.aborted, true);
  calls[0].resolve({ success: false, nodes: [], error: '已取消' });
  await old;
  assert.equal(calls.length, 1);
  assert.equal(current().status, 'pending');
  assert.equal(current().nodes?.[0].port, 1000);
  assert.equal(current().userInfo, undefined);
  assert.equal(current().lastCheckAt, undefined);
  assert.deepEqual(useProfileStore.getState().subscriptions[0], current());
  assert.deepEqual(reloads, []);
});

test('F04 新地址超时保留原节点，旧成功不能覆盖错误或退避时间，允许重试', async t => {
  const { edit, refresh, calls, current, reloads } = setup(t);
  const old = refresh();
  await edit(B);
  const latest = refresh();
  calls[1].reject(new Error('请求超时'));
  assert.equal((await latest).success, false);
  assert.equal(current().status, 'error');
  assert.ok(current().lastCheckAt);
  assert.equal(current().nodes?.[0].port, 1000);
  const snapshot = structuredClone(current());
  calls[0].resolve(result(1001));
  await old;
  assert.deepEqual(current(), snapshot);
  const retry = refresh();
  calls[2].resolve(result(2000));
  assert.equal((await retry).success, true);
  assert.deepEqual(reloads, [[2000]]);
});

test('F04 删除订阅取消请求，迟到结果不能恢复订阅或再次热重载', async t => {
  const { manager, refresh, calls, store, reloads } = setup(t);
  const pending = refresh();
  await manager.deleteSubscription('s');
  assert.equal(calls[0].signal?.aborted, true);
  calls[0].resolve(result(1001));
  assert.equal((await pending).success, false);
  assert.deepEqual(store.getSubscriptions(), []);
  assert.deepEqual(store.getNodes(), []);
  assert.deepEqual(reloads, [[]]);
});

test('F04 本机 HTTP 拉取时修改地址，旧连接关闭，界面等待新请求完成', { timeout: 10000 }, async t => {
  const { store, current, manager, edit } = setup(t, (sub, options) =>
    fetchSubscription(sub, { ...options, allowPrivateNetwork: true, retries: 0, timeoutMs: 5000 }));
  const server = http.createServer();
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  store.saveSubscriptions([{ ...current(), url: base + '/old' }]);
  const profile = connectRenderer(t, store, manager);

  const first = once(server, 'request');
  const old = profile.updateSubscription('s');
  const [oldReq, oldRes] = await first;
  assert.equal(oldReq.url, '/old');
  const closed = once(oldRes, 'close');
  oldRes.write('proxies:\n');
  const second = once(server, 'request');
  await edit(base + '/new');
  const latest = profile.updateSubscription('s');
  const [newReq, newRes] = await second;
  assert.equal(newReq.url, '/new');
  await Promise.all([old, closed]);
  assert.equal(useProfileStore.getState().subscriptions[0].status, 'updating');
  newRes.setHeader('Subscription-Userinfo', 'download=123; total=456');
  newRes.end('proxies:\n  - {name: New, type: http, server: 192.0.2.1, port: 8888}\n');
  await latest;
  assert.equal(current().status, 'ok', current().errorMessage);
  assert.equal(current().userInfo?.download, 123);
  assert.equal(store.getNodes()[0].port, 8888);
  assert.deepEqual(useProfileStore.getState().subscriptions[0], current());
});
