import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import YAML from 'yaml';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { buildMihomoConfig, type BuildConfigOptions } from '../../src/main/core/config-builder';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { resolveCoreLifecyclePayload } from '../../src/main/ipc';
import { PAUSED_AUTO, PROXY_GROUP_SELECT } from '../../src/shared/constants';
import { useProxyStore } from '../../src/renderer/store/useProxyStore';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import type { ProfileItem, ProxyNode } from '../../src/shared/types';

const nodes: ProxyNode[] = ['A', 'B'].map((id, i) => ({
  id, name: id, subscriptionId: id, type: 'http', server: '192.0.2.' + (i + 1), port: 8080,
}));
const subs: ProfileItem[] = nodes.map(n => ({
  id: n.id, name: n.name, enabled: true, type: 'remote', nodes: [n],
  status: 'ok', nodeCount: 1, updatedAt: '',
}));
const selected = { outboundMode: 'auto' as const, autoScopeSubId: 'A', activeNodeId: 'A', selectedNodeName: 'A' };

function restart(dir: string) {
  const { nodes, settings, state } = new StorageManager(dir).getData();
  const opts = resolveCoreLifecyclePayload({ selectedNodeName: 'B' }, settings, nodes, state);
  return { state, target: opts.selectedNodeName };
}

for (const action of ['停用', '删除', '清空']) {
  test('F02 ' + action + ' A 不会切换到 B，只有明确扩大范围且测通后才保存全部', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-scope-'));
    const originalWindow = globalThis.window;
    const proxy = useProxyStore.getState();
    const profile = useProfileStore.getState();
    t.after(() => {
      useProxyStore.setState(proxy, true);
      useProfileStore.setState(profile, true);
      globalThis.window = originalWindow;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const store = new StorageManager(dir);
    store.saveSubscriptions(subs);
    store.saveNodes(nodes);
    store.saveState(selected);
    const calls: Omit<BuildConfigOptions, 'apiSecret'>[] = [];
    const core = {
      getStatus: () => ({ running: true }),
      hotReloadOrRestart: async (opts: Omit<BuildConfigOptions, 'apiSecret'>) => {
        calls.push(opts);
        return { success: true };
      },
    } as unknown as MihomoProcessManager;
    const manager = new SubscriptionManager(store, core);
    if (action === '停用') await manager.toggleSubscription('A');
    if (action === '删除') await manager.deleteSubscription('A');
    if (action === '清空') {
      store.saveSubscriptions([{ ...subs[0], nodes: [], nodeCount: 0 }, subs[1]]);
      await manager.reaggregateAndSyncCore();
    }
    const paused = { ...selected, activeNodeId: '', selectedNodeName: '' };
    assert.deepEqual(store.getState(), paused);
    assert.deepEqual(restart(dir), { state: paused, target: PAUSED_AUTO });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].selectedNodeName, PAUSED_AUTO);
    const cfg = YAML.parse(buildMihomoConfig({ ...calls[0], apiSecret: 'test' }));
    const group = (name: string) => cfg['proxy-groups'].find((g: {name: string}) => g.name === name);
    assert.equal(group(PROXY_GROUP_SELECT).proxies[0], PAUSED_AUTO);
    assert.deepEqual(group(PAUSED_AUTO).proxies, ['REJECT']);

    const probes: string[] = [];
    const switches: string[] = [];
    let delay = -1;
    (globalThis as any).window = { nexlinkAPI: {
      storage: {
        saveNodes: async (nodes: ProxyNode[]) => store.saveNodes(nodes),
        saveState: async (state: typeof selected) => store.saveState(state),
      },
      core: {
        getStatus: async () => ({ running: true }),
        testNodeDelay: async (node: ProxyNode) => { probes.push(node.name); return delay; },
        selectNode: async (_group: string, name: string) => { switches.push(name); return true; },
      },
    } };
    const ui = useProxyStore.getState;
    useProfileStore.getState().setSubscriptions(store.getSubscriptions());
    ui().setNodes(store.getNodes());
    ui().hydrateActiveNode('B', 'B', 'auto', 'A');
    assert.equal(ui().activeNodeId, '');
    assert.equal(ui().selectedOutboundName, '');
    await ui().runAutoSelectCheck({ reason: 'interval', coreRunning: true });
    assert.deepEqual(probes, []);
    assert.deepEqual(switches, []);

    ui().setSubscriptionFilter('all');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui().subscriptionFilter, 'A');
    assert.equal(ui().autoScopeSubId, 'A');
    assert.deepEqual(store.getState(), paused);
    assert.deepEqual(switches, []);

    delay = 24;
    ui().setSubscriptionFilter('all');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(switches, ['B']);
    assert.equal(ui().autoScopeSubId, 'all');
    assert.equal(ui().subscriptionFilter, 'all');
    assert.equal(ui().activeNodeId, 'B');
    assert.deepEqual(restart(dir), {
      state: { ...selected, autoScopeSubId: 'all', activeNodeId: 'B', selectedNodeName: 'B' }, target: 'B',
    });
    await manager.reaggregateAndSyncCore();
    assert.equal(calls.at(-1)?.selectedNodeName, 'B');
  });
}

test('F02 重启修复旧版本已越界的选择，恢复订阅只回到原范围', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  store.saveSubscriptions([{ ...subs[0], enabled: false }, subs[1]]);
  store.saveNodes(nodes);
  const stale = { ...selected, activeNodeId: 'B', selectedNodeName: 'B' };
  store.saveState(stale);
  assert.equal(store.getState().activeNodeId, '');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(stale));
  const loaded = new StorageManager(dir);
  assert.equal(loaded.getState().activeNodeId, '');
  assert.equal(restart(dir).target, PAUSED_AUTO);
  const core = { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager;
  await new SubscriptionManager(loaded, core).toggleSubscription('A');
  assert.deepEqual(restart(dir), { state: selected, target: 'A' });
});

test('F02 范围 A 含不可转换节点时优先选同范围有效节点；全不可转换时刷新失败，存量异常则暂停', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-scope-bad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const badVmess: ProxyNode = {
    id: 'A-bad', name: 'A', subscriptionId: 'A', type: 'vmess', server: '192.0.2.1', port: 8080,
  };
  const goodA: ProxyNode = {
    id: 'A-good', name: 'A-good', subscriptionId: 'A', type: 'http', server: '192.0.2.3', port: 8080,
  };
  const store = new StorageManager(dir);
  store.saveSubscriptions(subs);
  store.saveNodes(nodes);
  store.saveState(selected);

  const calls: Omit<BuildConfigOptions, 'apiSecret'>[] = [];
  const core = {
    getStatus: () => ({ running: false }),
    hotReloadOrRestart: async (opts: Omit<BuildConfigOptions, 'apiSecret'>) => {
      calls.push(opts);
      return { success: true };
    },
  } as unknown as MihomoProcessManager;

  // 离线刷新全部变成不可转换节点：必须保留旧订阅与旧选中状态，不得静默标记 ok
  const badOnlyMgr = new SubscriptionManager(store, core, async () => ({ success: true, nodes: [badVmess] }));
  const badRes = await badOnlyMgr.updateSubscription('A');
  assert.equal(badRes.success, false);
  assert.equal(store.getSubscriptions()[0].status, 'error');
  assert.equal(store.getSubscriptions()[0].failureStage, 'apply');
  assert.equal(store.getSubscriptions()[0].canRetryApply, true);
  assert.equal(store.getState().activeNodeId, 'A');
  assert.equal(store.getNodes().find(n => n.subscriptionId === 'A')?.id, 'A');

  // 混合可转换与不可转换节点：在 A 范围内选择有效节点 A-good，不选坏节点或 B
  const mixedMgr = new SubscriptionManager(store, core, async () => ({ success: true, nodes: [badVmess, goodA] }));
  const mixedRes = await mixedMgr.updateSubscription('A');
  assert.equal(mixedRes.success, true);
  assert.equal(store.getState().activeNodeId, 'A-good');
  assert.equal(store.getState().selectedNodeName, 'A-good');

  // 存量数据库若仅剩坏节点（非刷新路径），启动加载时必须暂停而非落到 B
  store.saveSubscriptions([{ ...subs[0], nodes: [badVmess], nodeCount: 1 }, subs[1]]);
  store.saveNodes([badVmess, nodes[1]]);
  store.saveState({ outboundMode: 'auto', autoScopeSubId: 'A', activeNodeId: 'A-bad', selectedNodeName: 'A' });
  const reloaded = new StorageManager(dir);
  assert.equal(reloaded.getState().activeNodeId, '');
  assert.equal(restart(dir).target, PAUSED_AUTO);
});
