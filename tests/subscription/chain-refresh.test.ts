import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { resolveCoreLifecyclePayload } from '../../src/main/ipc';
import { buildMihomoConfig, type BuildConfigOptions } from '../../src/main/core/config-builder';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { PAUSED_CHAIN, PROXY_GROUP_SELECT } from '../../src/shared/constants';
import { getNodeFingerprint } from '../../src/services/node/dedup';
import { generateDeterministicNodeId } from '../../src/services/node/node-utils';
import type { ProxyNode } from '../../src/shared/types';

const nodes: ProxyNode[] = ['A', 'B'].map((id, i) => ({
  id, name: id, subscriptionId: id, type: 'http', server: '192.0.2.' + (i + 1), port: 8080,
}));
const chain = { id: 'chain-1', name: 'Demo', enabled: true, nodeIds: ['A', 'B'] };

for (const blocked of ['settings.json', 'state.json']) {
  test('F01 迁移期间 ' + blocked + ' 写入失败时保留旧节点库，恢复写入后重试引用', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-id-retry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const [a, b] = nodes;
    const name = 'A (2)';
    const oldId = generateDeterministicNodeId(a.type, a.server, a.port, getNodeFingerprint(a), name, a.subscriptionId);
    const seed = new StorageManager(dir);
    seed.saveSubscriptions(nodes.map(n => ({
      id: n.id, name: n.name, type: 'local', enabled: true, nodes: [n], status: 'ok', nodeCount: 1, updatedAt: '',
    })));
    seed.saveNodes([{ ...a, id: oldId, name }, b]);
    seed.saveSettings({ proxyChains: [{ ...chain, nodeIds: [oldId, b.id] }] });
    seed.saveState({ outboundMode: 'node', activeNodeId: oldId, selectedNodeName: name });
    const store = new StorageManager();
    const disk = store as unknown as { atomicWriteJSON(file: string, value: unknown): void };
    const write = disk.atomicWriteJSON.bind(store);
    disk.atomicWriteJSON = (file, value) => {
      if (file === blocked) throw new Error('模拟临时写入失败');
      write(file, value);
    };
    store.initialize(dir);
    assert.equal(store.getState().activeNodeId, a.id);
    assert.deepEqual(store.getSettings().proxyChains?.[0].nodeIds, chain.nodeIds);
    const before = () => JSON.parse(fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8'))[0].id;
    assert.equal(before(), oldId);
    assert.throws(() => store.saveNodes(store.getNodes()), /临时写入失败/);
    await assert.rejects(store.saveNodesAsync(store.getNodes()), /临时写入失败/);
    assert.throws(() => store.flushAllSync(), /临时写入失败/);
    assert.equal(before(), oldId);
    disk.atomicWriteJSON = write;
    if (blocked === 'settings.json') await store.saveNodesAsync(store.getNodes());
    else store.flushAllSync();
    assert.equal(before(), a.id);
    const restarted = new StorageManager(dir);
    assert.deepEqual(restarted.getSettings().proxyChains?.[0].nodeIds, chain.nodeIds);
    assert.equal(restarted.getState().activeNodeId, a.id);
  });
}

function startTarget(store: StorageManager) {
  const { nodes, state, settings } = store.getData();
  // 旧窗口传入过期的名称时，也必须以当前链 ID 为准。
  return resolveCoreLifecyclePayload({ selectedNodeName: 'A' }, settings, nodes, state).selectedNodeName;
}

for (const name of ['Demo', '🔗 Demo']) {
  test('F01 链式出站保留、改名、缺跳与恢复，旧名称 ' + name, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-chain-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const initial = new StorageManager(dir);
    initial.saveSettings({ proxyChains: [{ ...chain, name: name === 'Demo' ? '🔗 Demo' : 'Demo' }] });
    initial.saveNodes(nodes);
    initial.saveSubscriptions(nodes.map(n => ({
      id: n.id, name: n.name, enabled: true, type: 'remote', nodes: [n],
      status: 'ok', nodeCount: 1, updatedAt: '',
    })));
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      outboundMode: 'chain', activeNodeId: '', selectedNodeName: name,
    }));
    const store = new StorageManager(dir);
    assert.equal(store.getState().activeChainId, chain.id);
    assert.equal(startTarget(store), '🔗 Demo');
    const calls: Omit<BuildConfigOptions, 'apiSecret'>[] = [];
    const core = {
      getStatus: () => ({ running: true }),
      hotReloadOrRestart: async (opts: Omit<BuildConfigOptions, 'apiSecret'>) => {
        calls.push(opts);
        return { success: true };
      },
    } as unknown as MihomoProcessManager;
    const manager = new SubscriptionManager(store, core, async sub => ({
      success: true, nodes: nodes.filter(n => n.subscriptionId === sub.id),
    }));
    const check = (expected: string) => {
      assert.equal(calls.length, 1);
      const opts = calls.pop()!;
      assert.equal(opts.selectedNodeName, expected);
      const config = YAML.parse(buildMihomoConfig({ ...opts, apiSecret: 'test' }));
      const group = (name: string) => config['proxy-groups'].find((g: { name: string }) => g.name === name);
      assert.equal(group(PROXY_GROUP_SELECT).proxies[0], expected);
      if (expected === PAUSED_CHAIN) assert.deepEqual(group(expected).proxies, ['REJECT']);
      else assert.equal(config.proxies.find((p: { name: string }) => p.name === expected)['dialer-proxy'], 'A');
      const restarted = new StorageManager(dir);
      assert.equal(startTarget(restarted), expected);
      assert.equal(restarted.getState().activeChainId, chain.id);
      assert.equal(restarted.getState().activeNodeId, '');
      assert.equal(restarted.getState().outboundMode, 'chain');
    };

    await manager.updateSubscription('A');
    check('🔗 Demo');
    store.saveSettings({ proxyChains: [{ ...chain, name: '改名' }] });
    assert.equal(store.getState().selectedNodeName, '🔗 改名');
    await manager.updateAllSubscriptions();
    check('🔗 改名');
    await manager.toggleSubscription('B');
    check(PAUSED_CHAIN);
    await manager.toggleSubscription('B');
    check('🔗 改名');

    store.saveSettings({ proxyChains: [{ ...chain, enabled: false }] });
    assert.equal(startTarget(store), PAUSED_CHAIN);
    store.saveSettings({ proxyChains: [{ ...chain, id: 'replacement' }] });
    await manager.reaggregateAndSyncCore();
    check(PAUSED_CHAIN);
    store.saveState({ outboundMode: 'node', activeNodeId: 'A', selectedNodeName: 'A' });
    assert.equal(store.getState().activeChainId, undefined);
    assert.equal(startTarget(store), 'A');
  });
}

test('F01 无关订阅的同名节点改名后，代理链中一跳的 ID 保持不变且重启后仍可用', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-chain-rename-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const subs = ['X', 'A', 'B'].map((id, i) => ({
    id,
    name: id,
    type: 'local' as const,
    enabled: true,
    status: 'ok' as const,
    nodeCount: 0,
    updatedAt: '',
    rawContent: `proxies:\n - {name: ${i === 2 ? 'Exit' : 'Shared'}, type: http, server: 127.0.0.1, port: ${i + 1}}`,
  }));
  store.saveSubscriptions(subs);
  const core = { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager;
  const manager = new SubscriptionManager(store, core);
  await manager.updateAllSubscriptions();

  const beforeNodes = store.getNodes();
  const hopA = beforeNodes.find(n => n.subscriptionId === 'A')!;
  const hopB = beforeNodes.find(n => n.subscriptionId === 'B')!;
  assert.equal(hopA.name, 'Shared (2)');
  store.saveSettings({ proxyChains: [{ id: 'demo', name: 'demo', enabled: true, nodeIds: [hopA.id, hopB.id] }] });
  store.saveState({ outboundMode: 'chain', activeChainId: 'demo', activeNodeId: '', selectedNodeName: 'demo' });
  assert.equal(startTarget(store), '🔗 demo');

  store.saveSubscriptions(
    store.getSubscriptions().map(s => (s.id === 'X' ? { ...s, rawContent: s.rawContent!.replace('Shared', 'Other') } : s))
  );
  assert.equal((await manager.updateSubscription('X')).success, true);

  const afterA = store.getNodes().find(n => n.subscriptionId === 'A')!;
  assert.equal(afterA.name, 'Shared');
  assert.equal(afterA.id, hopA.id);
  assert.equal(startTarget(store), '🔗 demo');

  const restarted = new StorageManager(dir);
  assert.equal(startTarget(restarted), '🔗 demo');
});

test('F01/F10 同一订阅移除和恢复同名首项，连续刷新和重启仍引用原来的第二跳', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-same-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager;
  let store = new StorageManager(dir);
  const refresh = async (ports: number[]) => {
    const rawContent = 'proxies:\n' + ports.map(port =>
      ` - {name: ${port === 3 ? 'Entry' : 'Shared'}, type: http, server: 127.0.0.1, port: ${port}}`
    ).join('\n');
    store.saveSubscriptions([{
      id: 'pool', name: 'pool', type: 'local', enabled: true, status: 'ok', nodeCount: 0, updatedAt: '',
      ...store.getSubscriptions()[0], rawContent,
    }]);
    assert.equal((await new SubscriptionManager(store, core).updateSubscription('pool')).success, true);
  };
  await refresh([1, 2, 3]);
  const ids = [3, 2].map(port => store.getNodes().find(n => n.port === port)!.id);
  store.saveSettings({ proxyChains: [{ ...chain, nodeIds: ids }] });
  store.saveState({ outboundMode: 'chain', activeChainId: chain.id, selectedNodeName: '🔗 Demo' });
  for (const ports of [[2, 3], [2, 3], [1, 2, 3], [2, 1, 3]]) {
    await refresh(ports);
    store = new StorageManager(dir);
    assert.equal(startTarget(store), '🔗 Demo');
    assert.deepEqual(store.getSettings().proxyChains?.[0].nodeIds, ids);
    assert.deepEqual(ids.map(id => store.getNodes().find(n => n.id === id)?.port), [3, 2]);
  }
});

test('F01 旧版重名编号 ID 升级后迁移代理链、选中状态和节点快照；不唯一或非旧公式时保持暂停', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-chain-legacy-id-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const rawX: ProxyNode = {
    id: generateDeterministicNodeId('http', '127.0.0.1', 1, '', 'Shared', 'X'),
    name: 'Shared', subscriptionId: 'X', type: 'http', server: '127.0.0.1', port: 1,
  };
  const rawA: ProxyNode = {
    id: generateDeterministicNodeId('http', '127.0.0.1', 2, '', 'Shared', 'A'),
    name: 'Shared', subscriptionId: 'A', type: 'http', server: '127.0.0.1', port: 2,
  };
  const rawB: ProxyNode = {
    id: generateDeterministicNodeId('http', '127.0.0.1', 3, '', 'Exit', 'B'),
    name: 'Exit', subscriptionId: 'B', type: 'http', server: '127.0.0.1', port: 3,
  };
  // 模拟 v1.1.0 / fc6b53e 按带后缀名称 "Shared (2)" 写入 nodes.json 的历史 ID
  const legacyAId = generateDeterministicNodeId(
    rawA.type, rawA.server, rawA.port, getNodeFingerprint(rawA), 'Shared (2)', rawA.subscriptionId
  );
  assert.notEqual(legacyAId, rawA.id);
  const legacyA: ProxyNode = { ...rawA, id: legacyAId, name: 'Shared (2)', delay: 42, isAlive: true };

  fs.writeFileSync(path.join(dir, 'subscriptions.json'), JSON.stringify([
    { id: 'X', name: 'X', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '',
      rawContent: 'proxies:\n - {name: Shared, type: http, server: 127.0.0.1, port: 1}', nodes: [rawX] },
    { id: 'A', name: 'A', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '',
      rawContent: 'proxies:\n - {name: Shared, type: http, server: 127.0.0.1, port: 2}', nodes: [rawA] },
    { id: 'B', name: 'B', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '',
      rawContent: 'proxies:\n - {name: Exit, type: http, server: 127.0.0.1, port: 3}', nodes: [rawB] },
  ]));
  fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify([rawX, legacyA, rawB]));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    proxyChains: [{ id: 'demo', name: 'demo', enabled: true, nodeIds: [legacyAId, rawB.id] }],
  }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    outboundMode: 'chain', activeNodeId: '', selectedNodeName: '🔗 demo',
  }));

  const store = new StorageManager(dir);
  assert.deepEqual(store.getSettings().proxyChains?.[0].nodeIds, [rawA.id, rawB.id]);
  assert.equal(store.getNodes().find(n => n.subscriptionId === 'A')?.id, rawA.id);
  assert.equal(startTarget(store), '🔗 demo');

  const manager = new SubscriptionManager(store, { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager);
  assert.equal((await manager.updateSubscription('X')).success, true);
  assert.equal(startTarget(store), '🔗 demo');
  assert.equal(store.getNodes().find(n => n.subscriptionId === 'A')?.delay, 42);

  const restarted = new StorageManager(dir);
  assert.equal(startTarget(restarted), '🔗 demo');

  // 非旧版编号公式的历史引用、或旧集中同指纹出现多条无法唯一对应时，不得自动迁移，应保持暂停
  for (const scenario of ['custom-id', 'duplicate-fp'] as const) {
    const subDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-chain-ambiguous-'));
    t.after(() => fs.rmSync(subDir, { recursive: true, force: true }));
    const oldId = scenario === 'custom-id' ? 'custom-unrelated-id' : legacyAId;
    const oldNodes = scenario === 'custom-id'
      ? [{ ...rawA, id: oldId, name: 'Shared (2)' }, rawB]
      : [legacyA, { ...rawA, id: 'legacy-dup-2', name: 'Shared (3)' }, rawB];
    fs.writeFileSync(path.join(subDir, 'subscriptions.json'), JSON.stringify([
      { id: 'A', name: 'A', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '', nodes: [rawA] },
      { id: 'B', name: 'B', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '', nodes: [rawB] },
    ]));
    fs.writeFileSync(path.join(subDir, 'nodes.json'), JSON.stringify(oldNodes));
    fs.writeFileSync(path.join(subDir, 'settings.json'), JSON.stringify({
      proxyChains: [{ id: 'demo', name: 'demo', enabled: true, nodeIds: [oldId, rawB.id] }],
    }));
    fs.writeFileSync(path.join(subDir, 'state.json'), JSON.stringify({
      outboundMode: 'chain', activeChainId: 'demo', activeNodeId: '', selectedNodeName: '🔗 demo',
    }));
    const s = new StorageManager(subDir);
    assert.deepEqual(s.getSettings().proxyChains?.[0].nodeIds, [oldId, rawB.id], scenario);
    const mgr = new SubscriptionManager(s, { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager);
    await mgr.reaggregateAndSyncCore();
    assert.equal(startTarget(s), PAUSED_CHAIN, scenario);
  }

  // 直接选中旧 ID 的普通节点模式下，启动迁移应同步更新 activeNodeId
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-node-legacy-id-'));
  t.after(() => fs.rmSync(nodeDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(nodeDir, 'subscriptions.json'), JSON.stringify([
    { id: 'X', name: 'X', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '', nodes: [rawX] },
    { id: 'A', name: 'A', type: 'local', enabled: true, status: 'ok', nodeCount: 1, updatedAt: '', nodes: [rawA] },
  ]));
  fs.writeFileSync(path.join(nodeDir, 'nodes.json'), JSON.stringify([rawX, legacyA]));
  fs.writeFileSync(path.join(nodeDir, 'state.json'), JSON.stringify({
    outboundMode: 'node', activeNodeId: legacyAId, selectedNodeName: 'Shared (2)',
  }));
  const nodeStore = new StorageManager(nodeDir);
  assert.equal(nodeStore.getState().activeNodeId, rawA.id);
  assert.equal(nodeStore.getNodes().find(n => n.subscriptionId === 'A')?.id, rawA.id);
});
