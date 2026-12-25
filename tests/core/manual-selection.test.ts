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
import { PROXY_GROUP_SELECT } from '../../src/shared/constants';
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
    activeChainId: '', activeOutboundMode: 'node',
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
  }
});
