import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useProxyStore } from '../../src/renderer/store/useProxyStore';
import { NodesPage } from '../../src/renderer/pages/nodes/NodesPage';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { DEFAULT_SETTINGS } from '../../src/main/storage/store';
import { isolateCoreNetwork } from '../fixtures/isolate-core-network';
import { PAUSED_AUTO, PAUSED_CHAIN, PROXY_GROUP_SELECT } from '../../src/shared/constants';
import type { ProxyNode } from '../../src/shared/types';

const state = useProxyStore.getState;
isolateCoreNetwork();
const nodes: ProxyNode[] = ['A', 'B', 'C'].map((id, index) => ({
  id, name: id, type: 'http', server: '192.0.2.1', port: 8000 + index,
}));
const chain = { id: 'chain', name: 'Demo', nodeIds: ['B', 'C'], enabled: true, createdAt: 1 };

function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>(done => { resolve = done; });
  return { promise, resolve };
}

function setup(t: TestContext) {
  const original = state();
  const oldWindow = globalThis.window;
  t.after(() => {
    useProxyStore.setState(original, true);
    globalThis.window = oldWindow;
  });
  useProxyStore.setState({
    nodes, chains: [chain], activeNodeId: 'A', selectedOutboundName: 'A',
    activeChainId: '', activeOutboundMode: 'node', pendingRecovery: null,
  });
  const saved: { activeNodeId: string; selectedNodeName: string; activeChainId?: string }[] = [];
  const core = {
    getStatus: async () => ({ running: true, state: 'running' }),
    selectNode: async (_group: string, _name: string) => true,
  };
  (globalThis as any).window = { nexlinkAPI: { core, storage: {
    saveState: async (selection: typeof saved[number]) => { saved.push(selection); return true; },
  } } };
  return { core, saved };
}

for (const reason of ['拒绝', '超时', '读取状态失败', '启动中']) {
  test('F06 ' + reason + '时普通节点和代理链均不高亮、不保存', async t => {
    const { core, saved } = setup(t);
    if (reason === '读取状态失败') core.getStatus = async () => { throw new Error('无响应'); };
    if (reason === '启动中') core.getStatus = async () => ({ running: false, state: 'starting' });
    core.selectNode = async () => {
      if (reason === '超时') throw new Error('请求超时');
      return reason !== '拒绝';
    };
    await state().setActiveNodeId('B');
    assert.equal(state().activeNodeId, 'A');
    await state().setActiveChain(chain);
    assert.equal(state().activeOutboundMode, 'node');
    assert.equal(state().activeChainId, '');
    assert.equal(state().selectedOutboundName, 'A');
    assert.deepEqual(saved, []);
  });
}

test('F06 等内核确认后才切换，按名称切换也同时保存正确 ID', async t => {
  const { core, saved } = setup(t);
  const ack = deferred();
  core.selectNode = () => ack.promise;
  const request = state().setActiveOutboundMode('node', 'B');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state().selectedOutboundName, 'A');
  assert.deepEqual(saved, []);
  ack.resolve(true);
  await request;
  assert.equal(state().activeNodeId, 'B');
  assert.equal(saved[0].activeNodeId, 'B');
  assert.equal(saved[0].selectedNodeName, 'B');
});

test('F06 从代理链切回节点失败，保留代理链，待切换目标消失时不保存', async t => {
  const { core, saved } = setup(t);
  await state().setActiveChain(chain);
  core.selectNode = async () => false;
  await state().setActiveNodeId('A');
  assert.equal(state().activeChainId, chain.id);
  const ack = deferred();
  core.selectNode = () => ack.promise;
  const switching = state().setActiveNodeId('A');
  await new Promise(resolve => setImmediate(resolve));
  state().setNodes(nodes.slice(1));
  ack.resolve(true);
  await switching;
  assert.equal(state().activeChainId, chain.id);
  assert.equal(state().pendingSelection, null);
  assert.deepEqual(saved.map(s => s.selectedNodeName), ['🔗 Demo']);
});

for (const target of ['C', '🔗 Demo']) {
  test('F06 迟到的 B 不覆盖后选的 ' + target, async t => {
    const { core, saved } = setup(t);
    const first = deferred();
    core.selectNode = async (_, name) => name === 'B' ? first.promise : true;
    const previous = state().setActiveNodeId('B');
    await new Promise(resolve => setImmediate(resolve));
    if (target === 'C') await state().setActiveNodeId('C');
    else await state().setActiveChain(chain);
    first.resolve(true);
    await previous;
    assert.equal(state().selectedOutboundName, target);
    assert.deepEqual(saved.map(s => s.selectedNodeName), [target]);
  });
}

test('F06 离线预选保存节点或链，重启水合后仍标明待应用', async t => {
  const { core, saved } = setup(t);
  core.getStatus = async () => ({ running: false, state: 'stopped' });
  let calls = 0;
  core.selectNode = async () => { calls++; return false; };
  await state().setActiveNodeId('B');
  await state().setActiveChain(chain);
  assert.equal(calls, 0);
  assert.equal(saved[0].activeNodeId, 'B');
  assert.equal(saved[1].activeChainId, chain.id);
  state().hydrateActiveNode('', saved[1].selectedNodeName, 'chain', undefined, saved[1].activeChainId);
  assert.equal(state().activeChainId, chain.id);
  const initial = useProxyStore.getInitialState();
  const backup = { ...initial };
  t.after(() => { Object.assign(initial, backup); });
  Object.assign(initial, state(), { selectedGroupId: 'chain' });
  const markup = renderToStaticMarkup(createElement(NodesPage, { coreRunning: false }));
  assert.match(markup, /待应用/);
  assert.doesNotMatch(markup, /正在使用|当前出站/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(NodesPage, { coreRunning: true })), /待应用/);
});

function simulatedCore() {
  const manager = new MihomoProcessManager();
  const selected: Record<string, string> = { [PROXY_GROUP_SELECT]: 'A', GLOBAL: 'A' };
  const api = {
    getProxyGroup: async (group: string) => ({ now: selected[group] }),
    selectProxy: async (group: string, name: string) => { selected[group] = name; return true; },
  };
  Object.assign(manager, { currentStatus: { running: true, mode: 'global' }, apiClient: api });
  return { manager, api, selected };
}

test('F06 GLOBAL 超时或拒绝，恢复两个组，界面和存储保持 A', async t => {
  const { core, saved } = setup(t);
  const { manager, api, selected } = simulatedCore();
  core.selectNode = manager.selectOutbound.bind(manager);
  const apply = api.selectProxy;
  let failures = 0;
  api.selectProxy = async (group, name) => {
    await apply(group, name);
    if (group === 'GLOBAL' && name !== 'A') {
      failures++;
      if (name === 'B') throw new Error('请求超时');
      return false;
    }
    return true;
  };
  await state().setActiveNodeId('B');
  await state().setActiveChain(chain);
  assert.equal(failures, 2);
  assert.deepEqual(Object.values(selected), ['A', 'A']);
  assert.equal(state().activeNodeId, 'A');
  assert.deepEqual(saved, []);
});

for (const accepted of [true, false]) {
  test('F06 内核串行处理慢 B 和快速 C，C ' + (accepted ? '成功' : '失败'), async t => {
    const { core, saved } = setup(t);
    const { manager, api, selected } = simulatedCore();
    const entered = deferred();
    const release = deferred();
    const queued = deferred();
    const apply = api.selectProxy;
    api.selectProxy = async (group, name) => {
      if (name === 'B') { entered.resolve(true); await release.promise; }
      if (name === 'C' && !accepted) return false;
      return apply(group, name);
    };
    core.selectNode = (group, name) => {
      const res = manager.selectOutbound(group, name);
      if (name === 'C') queued.resolve(true);
      return res;
    };
    const first = state().setActiveNodeId('B');
    await entered.promise;
    const last = state().setActiveNodeId('C');
    await queued.promise;
    release.resolve(true);
    await Promise.all([first, last]);
    const expected = accepted ? 'C' : 'A';
    assert.deepEqual(Object.values(selected), [expected, expected]);
    assert.equal(state().activeNodeId, expected);
    assert.deepEqual(saved.map(s => s.activeNodeId), accepted ? ['C'] : []);
  });
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert.ok(address && typeof address === 'object');
  return address.port;
}

test('F06 真实 Mihomo 回环 API 切换节点、代理链和无效目标', async t => {
  const resources = path.resolve('resources');
  if (process.platform !== 'win32' || !['mihomo/mihomo.exe', 'rules/geosite.dat', 'rules/geoip.metadb']
    .every(file => fs.existsSync(path.join(resources, file)))) return t.skip('需要 Windows 内核及规则资源');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-select-'));
  const manager = new MihomoProcessManager();
  t.after(async () => {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  manager.initialize(dir, resources);
  Object.assign(manager, { tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }) });
  const [mixedPort, apiPort] = await Promise.all([freePort(), freePort()]);
  const settings = { ...DEFAULT_SETTINGS, mixedPort, apiPort, proxyChains: [chain],
    systemProxy: false, tunMode: false, allowLan: false, mode: 'global' as const };
  const declined = await manager.start({ nodes, selectedNodeName: '无效预选', settings });
  assert.equal(declined.success, false);
  assert.match(declined.error!, /预选出站未能应用/);
  assert.equal(manager.getStatus().running, false);
  const started = await manager.start({ nodes, selectedNodeName: 'A', settings });
  assert.ok(started.success, started.error);
  const readBoth = async () => Promise.all([PROXY_GROUP_SELECT, 'GLOBAL'].map(async group =>
    (await manager.getApiClient().getProxyGroup(group)).now
  ));
  assert.deepEqual(await readBoth(), ['A', 'A']);
  for (const target of ['B', '🔗 Demo']) {
    assert.equal(await manager.selectOutbound(PROXY_GROUP_SELECT, target), true);
    assert.deepEqual(await readBoth(), [target, target]);
  }
  await assert.rejects(manager.selectOutbound(PROXY_GROUP_SELECT, '不存在的目标'));
  assert.deepEqual(await readBoth(), ['🔗 Demo', '🔗 Demo']);
});

test('F06 迟到的 B 成功且 C 等待状态查询期间失败或被拒，仍保持三方回到 A', async t => {
  for (const mode of ['reject-c', 'status-fail-after-b', 'status-fail-before-b'] as const) {
    const { core, saved } = setup(t);
    const { manager, api, selected } = simulatedCore();
    const entered = deferred();
    const release = deferred();
    const statusWait = deferred();
    let statusCalls = 0;

    api.selectProxy = async (group, name) => {
      if (name === 'B' && group === 'GLOBAL') {
        entered.resolve(true);
        await release.promise;
      }
      if (name === 'C') return false;
      selected[group] = name;
      return true;
    };
    core.getStatus = async () => {
      if (++statusCalls === 2) {
        await statusWait.promise;
        if (mode !== 'reject-c') throw new Error('状态查询失败');
      }
      return { running: true, state: 'running' };
    };
    core.selectNode = manager.selectOutbound.bind(manager);

    const first = state().setActiveNodeId('B');
    await entered.promise;
    const last = state().setActiveNodeId('C');
    if (mode === 'status-fail-before-b') {
      statusWait.resolve(true);
      await last;
      release.resolve(true);
      await first;
    } else {
      release.resolve(true);
      await first;
      statusWait.resolve(true);
      await last;
    }

    assert.equal(state().activeNodeId, 'A', mode);
    assert.deepEqual(saved, [], mode);
    assert.deepEqual(Object.values(selected), ['A', 'A'], mode);
    assert.equal(state().pendingRecovery, null, mode);
  }
});

test('F06 迟到的 B 生效且 C 读取策略组超时时，恢复并读回两个组（覆盖普通节点与链式出站）', async t => {
  const secondChain = { id: 'chain2', name: 'Second', nodeIds: ['A', 'C'], enabled: true, createdAt: 2 };
  const cases = [
    {
      label: '优选暂停 -> B -> C',
      mode: 'auto' as const,
      baselineName: PAUSED_AUTO,
      baselineChainId: '',
      firstTarget: () => state().setActiveNodeId('B'),
      lastTarget: () => state().setActiveNodeId('C'),
      midName: 'B',
    },
    {
      label: '代理链暂停 -> B -> C',
      mode: 'chain' as const,
      baselineName: PAUSED_CHAIN,
      baselineChainId: 'missing-chain',
      firstTarget: () => state().setActiveNodeId('B'),
      lastTarget: () => state().setActiveNodeId('C'),
      midName: 'B',
    },
    {
      label: '普通节点 A -> B -> C',
      mode: 'node' as const,
      baselineName: 'A',
      baselineChainId: '',
      firstTarget: () => state().setActiveNodeId('B'),
      lastTarget: () => state().setActiveNodeId('C'),
      midName: 'B',
    },
    {
      label: '链式出站 🔗 Demo -> B -> C',
      mode: 'chain' as const,
      baselineName: '🔗 Demo',
      baselineChainId: chain.id,
      firstTarget: () => state().setActiveNodeId('B'),
      lastTarget: () => state().setActiveNodeId('C'),
      midName: 'B',
    },
    {
      label: '链式出站 🔗 Demo -> 🔗 Second -> C',
      mode: 'chain' as const,
      baselineName: '🔗 Demo',
      baselineChainId: chain.id,
      firstTarget: () => state().setActiveChain(secondChain),
      lastTarget: () => state().setActiveNodeId('C'),
      midName: '🔗 Second',
    },
  ];

  for (const c of cases) {
    const { core, saved } = setup(t);
    const displayName = c.baselineName === PAUSED_AUTO ? ''
      : c.baselineName === PAUSED_CHAIN ? '🔗 Missing' : c.baselineName;
    useProxyStore.setState({
      chains: [chain, secondChain],
      activeOutboundMode: c.mode,
      activeNodeId: c.mode === 'node' ? 'A' : '',
      activeChainId: c.baselineChainId,
      selectedOutboundName: displayName,
    });
    const { manager, api, selected } = simulatedCore();
    selected[PROXY_GROUP_SELECT] = c.baselineName;
    selected.GLOBAL = c.baselineName;
    const entered = deferred();
    const release = deferred();
    const statusWait = deferred();
    let statusCalls = 0;
    let timedOut = false;
    const verifiedReads: string[] = [];

    api.getProxyGroup = async group => {
      if (statusCalls === 2 && !timedOut && group === 'GLOBAL') {
        timedOut = true;
        throw new Error('模拟读取 GLOBAL 超时');
      }
      if (timedOut) verifiedReads.push(group);
      return { now: selected[group] };
    };
    api.selectProxy = async (group, name) => {
      if (name === c.midName && group === 'GLOBAL') {
        entered.resolve(true);
        await release.promise;
      }
      selected[group] = name;
      return true;
    };
    core.getStatus = async () => {
      if (++statusCalls === 2) await statusWait.promise;
      return { running: true, state: 'running' };
    };
    core.selectNode = manager.selectOutbound.bind(manager);

    const first = c.firstTarget();
    await entered.promise;
    const last = c.lastTarget();
    release.resolve(true);
    await first;
    state().hydrateActiveNode(state().activeNodeId, displayName, c.mode, 'all', c.baselineChainId);
    statusWait.resolve(true);
    await last;

    assert.equal(timedOut, true, c.label);
    assert.deepEqual(verifiedReads.sort(), ['GLOBAL', PROXY_GROUP_SELECT].sort(), c.label);
    assert.equal(state().selectedOutboundName, displayName, c.label);
    assert.equal(state().activeOutboundMode, c.mode, c.label);
    assert.equal(state().activeChainId, c.baselineChainId, c.label);
    assert.equal(state().pendingRecovery, null, c.label);
    assert.deepEqual(saved, [], c.label);
    assert.deepEqual(Object.values(selected), [c.baselineName, c.baselineName], c.label);
  }
});

test('F06 读组或回滚读回无法确认恢复时保留待恢复状态并提示，后续重试确认后清除', async t => {
  for (const scenario of ['persistent-read-timeout', 'verify-mismatch', 'chain-persistent-timeout', 'ipc-false'] as const) {
    const { core, saved } = setup(t);
    const isChain = scenario === 'chain-persistent-timeout';
    const baselineName = isChain ? '🔗 Demo' : 'A';
    const baselineChainId = isChain ? chain.id : '';
    useProxyStore.setState({
      activeOutboundMode: isChain ? 'chain' : 'node',
      activeNodeId: isChain ? '' : 'A',
      activeChainId: baselineChainId,
      selectedOutboundName: baselineName,
    });
    const { manager, api, selected } = simulatedCore();
    selected[PROXY_GROUP_SELECT] = baselineName;
    selected.GLOBAL = baselineName;
    const entered = deferred();
    const release = deferred();
    const statusWait = deferred();
    let statusCalls = 0;
    let blockRead = true;

    api.getProxyGroup = async group => {
      if (scenario === 'verify-mismatch' && statusCalls >= 2 && group === 'GLOBAL') {
        return { now: 'B' };
      }
      if (blockRead && scenario !== 'verify-mismatch' && statusCalls >= 2 && group === 'GLOBAL') {
        throw new Error('模拟持续读取超时');
      }
      return { now: selected[group] };
    };
    api.selectProxy = async (group, name) => {
      if (name === 'B' && group === 'GLOBAL') {
        entered.resolve(true);
        await release.promise;
      }
      if (scenario === 'verify-mismatch' && name === 'C') return false;
      selected[group] = name;
      return true;
    };
    core.getStatus = async () => {
      if (++statusCalls === 2) await statusWait.promise;
      return { running: true, state: 'running' };
    };
    core.selectNode = async (group, name, options?: { rollbackTo?: string }) => {
      if (scenario === 'ipc-false' && statusCalls >= 2 && name === 'C') return false;
      return manager.selectOutbound(group, name, options);
    };

    const first = state().setActiveNodeId('B');
    await entered.promise;
    const last = state().setActiveNodeId('C');
    release.resolve(true);
    await first;
    statusWait.resolve(true);
    await last;

    assert.equal(state().selectedOutboundName, baselineName, scenario);
    state().hydrateActiveNode(state().activeNodeId, baselineName, state().activeOutboundMode, 'all', baselineChainId);
    assert.deepEqual(state().pendingRecovery, { name: 'B', rollbackTo: baselineName }, scenario);
    assert.deepEqual(saved, [], scenario);

    const initial = useProxyStore.getInitialState();
    const backup = { ...initial };
    try {
      Object.assign(initial, state(), { selectedGroupId: isChain ? 'chain' : 'proxy' });
      const markup = renderToStaticMarkup(createElement(NodesPage, { coreRunning: true }));
      assert.match(markup, new RegExp(`待恢复 · 未能确认内核已恢复至 ${baselineName}`));
    } finally {
      Object.assign(initial, backup);
    }

    // 恢复正常后再次选择原出站，必须带 rollbackTo 成功切回并清除待恢复状态
    blockRead = false;
    api.getProxyGroup = async group => ({ now: selected[group] });
    const receivedRollback: (string | undefined)[] = [];
    core.selectNode = async (group, name, options?: { rollbackTo?: string }) => {
      receivedRollback.push(options?.rollbackTo);
      return manager.selectOutbound(group, name, options);
    };
    if (isChain) await state().setActiveChain(chain);
    else await state().setActiveNodeId('A');
    assert.deepEqual(receivedRollback, [baselineName], scenario);
    assert.equal(state().pendingRecovery, null, scenario);
    assert.deepEqual(Object.values(selected), [baselineName, baselineName], scenario);
  }
});

test('F06 迟到的 B 在 C 提前中止后生效，若回退未确认则保留待恢复状态', async t => {
  const { core } = setup(t);
  const entered = deferred();
  const release = deferred();
  const statusWait = deferred();
  let statusCalls = 0;

  core.getStatus = async () => {
    if (++statusCalls === 2) {
      await statusWait.promise;
      throw new Error('状态查询失败');
    }
    return { running: true, state: 'running' };
  };
  core.selectNode = async (_group, name) => {
    if (name === 'B') {
      entered.resolve(true);
      await release.promise;
      return true;
    }
    throw new Error('回滚超时');
  };

  const first = state().setActiveNodeId('B');
  await entered.promise;
  const last = state().setActiveNodeId('C');
  statusWait.resolve(true);
  await last;
  release.resolve(true);
  await first;

  assert.equal(state().selectedOutboundName, 'A');
  assert.deepEqual(state().pendingRecovery, { name: 'B', rollbackTo: 'A' });
});

test('F06 真实 Mihomo 回环：普通节点与链式出站在读组超时一次后均回到原出站', async t => {
  const resources = path.resolve('resources');
  if (process.platform !== 'win32' || !['mihomo/mihomo.exe', 'rules/geosite.dat', 'rules/geoip.metadb']
    .every(file => fs.existsSync(path.join(resources, file)))) return t.skip('需要 Windows 内核及规则资源');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f06-'));
  const manager = new MihomoProcessManager();
  t.after(async () => {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  manager.initialize(dir, resources);
  Object.assign(manager, { tunPrereqCheckHook: async () => ({ serviceReady: false, isAdmin: false, driverOk: true }) });
  const [mixedPort, apiPort] = await Promise.all([freePort(), freePort()]);
  const settings = { ...DEFAULT_SETTINGS, mixedPort, apiPort, proxyChains: [chain],
    systemProxy: false, tunMode: false, allowLan: false, mode: 'global' as const };
  const started = await manager.start({ nodes, selectedNodeName: 'A', settings });
  assert.ok(started.success, started.error);

  const api = manager.getApiClient();
  const originalGet = api.getProxyGroup.bind(api);
  const originalSelect = api.selectProxy.bind(api);
  const readBoth = () => Promise.all([PROXY_GROUP_SELECT, 'GLOBAL'].map(async g => (await originalGet(g)).now));

  for (const mode of ['node', 'chain'] as const) {
    const baselineName = mode === 'chain' ? '🔗 Demo' : 'A';
    const baselineChainId = mode === 'chain' ? chain.id : '';
    const midName = mode === 'chain' ? 'A' : 'B';
    const midId = midName;
    if (mode === 'chain') assert.equal(await manager.selectOutbound(PROXY_GROUP_SELECT, baselineName), true);
    assert.deepEqual(await readBoth(), [baselineName, baselineName]);

    const { core, saved } = setup(t);
    useProxyStore.setState({
      activeOutboundMode: mode,
      activeNodeId: mode === 'node' ? 'A' : '',
      activeChainId: baselineChainId,
      selectedOutboundName: baselineName,
    });
    const entered = deferred();
    const release = deferred();
    const statusWait = deferred();
    let statusCalls = 0;
    let timedOut = false;

    api.getProxyGroup = async group => {
      if (statusCalls === 2 && !timedOut && group === 'GLOBAL') {
        timedOut = true;
        throw new Error('模拟读取 GLOBAL 超时');
      }
      return originalGet(group);
    };
    api.selectProxy = async (group, name) => {
      if (name === midName && group === 'GLOBAL') {
        entered.resolve(true);
        await release.promise;
      }
      return originalSelect(group, name);
    };
    core.getStatus = async () => {
      if (++statusCalls === 2) await statusWait.promise;
      return manager.getStatus();
    };
    core.selectNode = manager.selectOutbound.bind(manager);

    const first = state().setActiveNodeId(midId);
    await entered.promise;
    const last = state().setActiveNodeId('C');
    release.resolve(true);
    await first;
    statusWait.resolve(true);
    await last;

    assert.equal(timedOut, true, mode);
    assert.deepEqual([state().selectedOutboundName, state().pendingRecovery, ...await readBoth()],
      [baselineName, null, baselineName, baselineName], mode);
    assert.deepEqual(saved, [], mode);
  }
});
