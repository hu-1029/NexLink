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
import type { ProxyNode } from '../../src/shared/types';

const nodes: ProxyNode[] = ['A', 'B'].map((id, i) => ({
  id, name: id, subscriptionId: id, type: 'http', server: '192.0.2.' + (i + 1), port: 8080,
}));
const chain = { id: 'chain-1', name: 'Demo', enabled: true, nodeIds: ['A', 'B'] };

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
