import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { registerIpcHandlers } from '../../src/main/ipc';
import { StorageManager, storageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import { IPC_CHANNELS } from '../../src/shared/ipc-events';
import type { ProfileItem, ProxyNode, SubscriptionProgress } from '../../src/shared/types';

function directory(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f09-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function node(id: string, base: number): ProxyNode {
  const port = base + Number(id);
  return { id: String(port), name: String(port), type: 'http', server: '192.0.2.1', port, subscriptionId: id };
}

function setup(t: TestContext, count = 12) {
  const dir = directory(t);
  const store = new StorageManager(dir);
  const subs: ProfileItem[] = Array.from({ length: count }, (_, n) => ({
    id: String(n), name: 's' + n, type: 'remote', url: 'https://example.org/token-' + n,
    enabled: true, updatedAt: '上次更新', status: 'ok', nodeCount: 1, nodes: [node(String(n), 1000)],
  }));
  store.saveSubscriptions(subs);
  store.saveNodes(subs.flatMap(s => s.nodes!));
  const saves = t.mock.method(store, 'saveSubscriptions');
  const aggregates = t.mock.method(store, 'saveNodesAsync');
  const core = {
    getStatus: () => ({ running: true }),
    hotReloadOrRestart: t.mock.fn(async (_: { nodes: ProxyNode[] }) => ({ success: true })),
  };
  const failed = new Set<string>();
  const manager = new SubscriptionManager(store, core as unknown as MihomoProcessManager, async sub => {
    assert.ok(typeof sub !== 'string');
    if (failed.has(sub.id)) return { success: false, nodes: [], error: '失败 ' + sub.url, failureStage: 'parse' };
    return { success: true, nodes: [node(sub.id, 2000)] };
  });
  const sync = t.mock.fn(() => store.getRendererData());
  manager.setOnDataChanged(sync);
  const progress: SubscriptionProgress[] = [];
  manager.setOnRefreshProgress(changes => progress.push(...changes));
  return { store, manager, dir, failed, saves, aggregates, sync, progress, core };
}

for (const failures of [0, 5, 12]) {
  test('F09 批量刷新 12 个源，失败 ' + failures + ' 个，保存和全量同步次数有界', async t => {
    const { manager, dir, failed, saves, aggregates, sync, progress, core } = setup(t);
    for (let i = 0; i < failures; i++) failed.add(String(i));
    const result = await manager.updateAllSubscriptions();
    assert.equal(result.success, failures === 0);
    assert.equal(saves.mock.callCount(), failures === 12 ? 1 : 2);
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(aggregates.mock.callCount(), failures === 12 ? 0 : 1);
    assert.equal(core.hotReloadOrRestart.mock.callCount(), failures === 12 ? 0 : 1);
    assert.equal(progress.filter(p => p.status === 'updating').length, 12);
    assert.equal(progress.filter(p => p.status === 'applying').length, 12 - failures);
    assert.equal(progress.filter(p => p.status === 'error').length, failures);
    assert.doesNotMatch(JSON.stringify(progress), /token-|example\.org|nodes|rawContent/);
    const restarted = new StorageManager(dir);
    const expected = restarted.getSubscriptions().map((sub, i) => {
      assert.equal(sub.status, i < failures ? 'error' : 'ok');
      assert.ok(sub.lastCheckAt);
      if (i < failures) assert.equal(sub.failureStage, 'parse');
      const port = (i < failures ? 1000 : 2000) + i;
      assert.equal(sub.nodes?.[0].port, port);
      return port;
    });
    assert.deepEqual(restarted.getNodes().map(n => n.port), expected);
    assert.deepEqual(sync.mock.calls[0].result?.nodes.map(n => n.port), expected);
    if (failures < 12) assert.deepEqual(core.hotReloadOrRestart.mock.calls[0].arguments[0].nodes.map(n => n.port), expected);
  });
}

test('F09 慢批次只增加一次进度保存，拉取和应用阶段中断均使用旧节点', async t => {
  const { manager, dir, saves, core } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let duringApply: StorageManager | undefined;
  core.hotReloadOrRestart.mock.mockImplementation(async () => {
    duringApply = new StorageManager(dir);
    return { success: true };
  });
  const batch = manager.updateAllSubscriptions();
  t.mock.timers.tick(1000);
  assert.equal(saves.mock.callCount(), 1);
  const interrupted = new StorageManager(dir);
  assert.equal(interrupted.getSubscriptions()[0].failureStage, 'fetch');
  assert.equal(interrupted.getNodes()[0].port, 1000);
  assert.ok((await batch).success);
  t.mock.timers.tick(1000);
  assert.equal(saves.mock.callCount(), 3);
  assert.ok(duringApply);
  assert.ok(duringApply.getSubscriptions().every(s => s.status === 'error' && s.failureStage === 'apply'));
  assert.equal(duringApply.getNodes()[0].port, 1000);
  assert.equal(new StorageManager(dir).getNodes()[0].port, 2000);
});

test('F09 退出刷盘早于定时保存，失败可重试，重复刷盘不重复写库', async t => {
  const { manager, store, dir, saves } = setup(t, 2);
  const batch = manager.updateAllSubscriptions();
  saves.mock.mockImplementationOnce(() => { throw new Error('模拟写入中断'); });
  assert.throws(() => store.flushAllSync(), /模拟写入中断/);
  store.flushAllSync();
  store.flushAllSync();
  assert.equal(saves.mock.callCount(), 2);
  const reopened = new StorageManager(dir);
  assert.ok(reopened.getSubscriptions().every(s => s.failureStage === 'fetch'));
  assert.deepEqual(reopened.getNodes().map(n => n.port), [1000, 1001]);
  await batch;
  await store.flushAllAsync();
  assert.equal(saves.mock.callCount(), 4);
});

test('F09 实际 IPC 处理器合并进度，最终快照取消迟到的推送，界面忽略旧来源', async t => {
  const dir = directory(t);
  storageManager.initialize(dir);
  storageManager.saveSubscriptions(Array.from({ length: 12 }, (_, i) => ({
    id: String(i), name: String(i), type: 'local', enabled: true, status: 'ok', nodeCount: 0, updatedAt: '',
    rawContent: 'trojan://fixture-secret@192.0.2.1:' + (10000 + i) + '#Node' + i,
  })));
  const handlers = new Map<string, (...args: any[]) => Promise<boolean>>();
  const events: { channel: string; value: any }[] = [];
  registerIpcHandlers({
    isDestroyed: () => false,
    webContents: { send: (channel: string, value: unknown) => events.push({ channel, value }) },
  } as any, { ipcMainInstance: {
    handle: (channel, handler) => { handlers.set(channel, handler); },
    removeHandler: channel => { handlers.delete(channel); },
  } });
  const profile = useProfileStore.getState();
  t.after(() => useProfileStore.setState(profile, true));
  const initial = storageManager.getRendererData().subscriptions;
  initial[1].sourceRevision = 1;
  profile.setSubscriptions(initial);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const batch = handlers.get(IPC_CHANNELS.SUB_UPDATE_ALL)!({});
  t.mock.timers.tick(50);
  assert.equal(events.length, 1);
  assert.equal(events[0].channel, IPC_CHANNELS.SUB_REFRESH_PROGRESS);
  assert.equal(events[0].value.length, 3);
  assert.doesNotMatch(JSON.stringify(events[0].value), /fixture-secret|rawContent|nodes/);
  profile.applyRefreshProgress(events[0].value);
  const current = useProfileStore.getState().subscriptions;
  assert.equal(current[0].status, 'updating');
  assert.equal(current[1], initial[1]);
  assert.equal(current[3], initial[3]);
  assert.equal(await batch, true);
  t.mock.timers.tick(1000);
  assert.deepEqual(events.map(e => e.channel), [IPC_CHANNELS.SUB_REFRESH_PROGRESS, IPC_CHANNELS.DATA_SYNC]);
  assert.equal(events[1].value.nodes.length, 12);
  assert.ok(events[1].value.subscriptions.every((s: ProfileItem) => s.status === 'ok'));
});

test('F09 订阅库提交后、异步写节点前中断，重启按共同提交版本重聚合并保留手动节点', async t => {
  const root = directory(t);
  const dir = path.join(root, 'store');
  const snap = path.join(root, 'snap');
  let held = '';
  const protection = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (v: string) => {
      held = v;
      return Buffer.from('synthetic');
    },
    decryptStringAsync: async () => ({ result: held, shouldReEncrypt: false }),
  };
  const open = async (targetDir: string) => {
    const s = new StorageManager();
    await s.initializeProtected(targetDir, protection);
    return s;
  };
  const store = await open(dir);
  const manual: ProxyNode = { id: 'manual-1', name: 'Manual', server: '192.0.2.9', port: 9000, type: 'http' };
  const items: ProfileItem[] = Array.from({ length: 12 }, (_, i) => ({
    id: 's' + i, name: 's' + i, type: 'local', enabled: true, status: 'ok', nodeCount: 1,
    nodes: [{ id: `s${i}-1000`, name: 's' + i, server: '192.0.2.1', port: 1000, type: 'http', subscriptionId: 's' + i }],
    updatedAt: '',
  }));
  store.saveSubscriptions(items);
  store.saveNodes([...items.flatMap(s => s.nodes!), manual]);

  const core = {
    getStatus: () => ({ running: true }),
    hotReloadOrRestart: async () => ({ success: true }),
  } as unknown as MihomoProcessManager;
  const manager = new SubscriptionManager(store, core, async sub => {
    const id = typeof sub === 'string' ? sub : sub.id;
    return {
      success: true,
      nodes: [{ id: `${id}-2000`, name: id, server: '192.0.2.1', port: 2000, type: 'http', subscriptionId: id }],
    };
  });
  const writeNodes = store.saveNodesAsync.bind(store);
  store.saveNodesAsync = (...args) => {
    fs.cpSync(dir, snap, { recursive: true });
    return writeNodes(...args);
  };

  assert.equal((await manager.updateAllSubscriptions()).success, true);

  for (const targetDir of [dir, snap]) {
    const reopened = await open(targetDir);
    const subs = reopened.getSubscriptions();
    const nodes = reopened.getNodes();
    assert.equal(subs.filter(x => x.nodes?.[0].port === 2000).length, 12, targetDir);
    assert.equal(nodes.filter(n => n.subscriptionId && n.port === 2000).length, 12, targetDir);
    assert.equal(nodes.filter(n => n.subscriptionId && n.port === 1000).length, 0, targetDir);
    assert.equal(nodes.some(n => n.id === manual.id && !n.subscriptionId), true, targetDir);
  }
});
