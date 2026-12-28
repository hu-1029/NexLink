import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NetworkTester } from '../../src/main/services/network-tester';
import { isDownloadResponse } from '../../src/main/services/speed-tester';
import { NodesPage } from '../../src/renderer/pages/nodes/NodesPage';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import { useProxyStore } from '../../src/renderer/store/useProxyStore';
import type { ProxyNode } from '../../src/shared/types';

const initial = useProxyStore.getState();
const initialProfiles = useProfileStore.getState();
const oldWindow = globalThis.window;
const state = useProxyStore.getState;
const makeNode = (id: string): ProxyNode => ({
  id,
  name: id,
  type: 'vless',
  server: id + '.example.com',
  port: 443,
  protocolConfig: { uuid: '11111111-2222-3333-4444-555555555555' },
});

function prepare(nodes: ProxyNode[], core: Record<string, unknown>) {
  (globalThis as any).window = { nexlinkAPI: { core } };
  const subscriptions = [...new Set(nodes.map(n => n.subscriptionId))].flatMap(id => id ? [{
    id, name: id, type: 'remote' as const, status: 'ok' as const, updatedAt: '', enabled: true,
    nodeCount: nodes.filter(n => n.subscriptionId === id).length,
  }] : []);
  useProfileStore.setState({ subscriptions });
  useProxyStore.setState({ nodes });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('节点列表重新挂载时恢复本次会话的排序，新会话恢复默认顺序', t => {
  // 服务端渲染时 Zustand 从初始快照读取节点。
  const snapshot = useProxyStore.getInitialState();
  const previousNodes = snapshot.nodes;
  t.after(() => {
    snapshot.nodes = previousNodes;
    globalThis.window = oldWindow;
  });
  snapshot.nodes = [
    { ...makeNode('slow-node'), delay: 300 },
    { ...makeNode('fast-node'), delay: 50 },
  ];
  const session = new Map([['nodes.sortBy', 'delay-asc']]);
  (globalThis as any).window = { sessionStorage: { getItem: (key: string) => session.get(key) ?? null } };
  const render = () => renderToStaticMarkup(createElement(NodesPage, { coreRunning: false }));

  const restored = render();
  assert.match(restored, /value="delay-asc" selected/);
  assert.match(restored, />fast-node<.*>slow-node</s);

  session.clear();
  const restarted = render();
  assert.match(restarted, /value="default" selected/);
  assert.match(restarted, />slow-node<.*>fast-node</s);
});

describe('节点延迟与下载测速', () => {
  afterEach(() => {
    useProxyStore.setState(initial, true);
    useProfileStore.setState(initialProfiles, true);
    (globalThis as any).window = oldWindow;
  });

  it('代理或 ICMP 失败时不能用其他探测方式的成功结果替代', async () => {
    const tester = new NetworkTester({} as any);
    tester.testTcpDelay = async () => 12;
    tester.testIcmpDelay = async () => -1;
    tester.testConnectDelay = async () => { throw new Error('unreachable'); };
    const node = makeNode('a');
    assert.equal(await tester.testDelay(node, 'CONNECT'), -1);
    assert.equal(await tester.testDelay(node, 'ICMP'), -1);
    tester.testTcpDelay = async () => -1;
    tester.testIcmpDelay = async () => 20;
    assert.equal(await tester.testDelay(node, 'TCP'), -1);
    assert.equal(await tester.testDelay({ ...node, type: 'hy2' }, 'TCP'), 20);
    const controller = new AbortController();
    controller.abort();
    assert.equal(await tester.testDelay(node, 'ICMP', 2500, controller.signal), -1);
  });

  it('两类测试都服从筛选，同一 TCP 端点只探测一次，下载逐节点测试', async () => {
    const a = makeNode('a');
    const b = { ...makeNode('b'), server: a.server };
    const hidden = makeNode('hidden');
    let calls = 0;
    const batches: string[][] = [];
    prepare([a, b, hidden], {
      testNodeDelay: async () => { calls++; return 23; },
      testBatchSpeed: async (nodes: ProxyNode[]) => {
        batches.push(nodes.map(n => n.id));
        return { a: 1000, b: 2000 };
      },
    });
    await state().testAllDelays(false, [a, b]);
    assert.equal(calls, 1);
    await state().testAllSpeeds([b, a]);
    assert.equal(calls, 2);
    assert.deepEqual(batches, [['b', 'a']]);
    assert.deepEqual(state().nodes.map(n => n.delay), [23, 23, undefined]);
    assert.deepEqual(state().nodes.map(n => n.downloadSpeed), [1000, 2000, undefined]);
    assert.equal(state().nodes[2], hidden);
  });

  it('CONNECT 逐节点测量，核心关闭后下载不覆盖原延迟', async () => {
    const a = makeNode('a');
    const b = { ...makeNode('b'), server: a.server };
    const calls: string[] = [];
    prepare([a, b], {
      getStatus: async () => ({ running: false }),
      testNodeDelay: async (node: ProxyNode, method: string) => {
        calls.push(method);
        return node.name === 'a' ? 42 : -1;
      },
      testDelay: async () => 99,
      testNodeSpeed: async () => 60000,
    });
    state().setDelayTestMethod('CONNECT');
    await state().testAllDelays(true);
    await state().testSingleNodeSpeed('a');
    assert.deepEqual(calls, ['CONNECT', 'CONNECT']);
    assert.deepEqual(state().nodes.map(n => n.delay), [42, -1]);
    assert.equal(state().nodes[0].downloadSpeed, 60000);
    assert.match(state().testSpeedMessage!, /跳过 CONNECT/);
  });

  it('探测时停止可保留已完成结果，不再调度后续节点，重新测速不受旧任务影响', async () => {
    const nodes = Array.from({ length: 15 }, (_, i) => makeNode(String(i)));
    const slow = deferred<number>();
    const ninth = deferred<void>();
    let calls = 0;
    let cancelled = 0;
    let downloads = 0;
    prepare(nodes, {
      testNodeDelay: async () => {
        if (++calls === 1) return 11;
        if (calls === 9) ninth.resolve();
        return slow.promise;
      },
      testBatchSpeed: async () => { downloads++; return {}; },
      cancelSpeedTest: async () => { cancelled++; },
    });
    const first = state().testAllSpeeds();
    await ninth.promise;
    await state().cancelDownloadSpeedTest();
    assert.equal(state().nodes[0].delay, 11);
    assert.equal(cancelled, 1);
    prepare(state().nodes, { testNodeDelay: async () => 77 });
    await state().testSingleNodeDelay('1');
    slow.resolve(300);
    await first;
    assert.equal(calls, 9);
    assert.equal(downloads, 0);
    assert.equal(state().nodes[1].delay, 77);
    assert.equal(state().testTotal, 0);
  });

  it('旧的下载进度和结束事件不能修改新一轮的结果及状态', async () => {
    const old = deferred<Record<string, number>>();
    const current = deferred<Record<string, number>>();
    const started = [deferred<void>(), deferred<void>()];
    const runs: number[] = [];
    let progress!: (event: { runId: number; nodeId: string; downloadSpeed: number }) => void;
    prepare([makeNode('a')], {
      testNodeDelay: async () => 12,
      onSpeedTestProgress: (fn: typeof progress) => { progress = fn; },
      testBatchSpeed: async (_nodes: ProxyNode[], id: number) => {
        started[runs.length].resolve();
        runs.push(id);
        return runs.length === 1 ? old.promise : current.promise;
      },
    });
    const first = state().testAllSpeeds();
    await started[0].promise;
    await state().cancelDownloadSpeedTest();
    const second = state().testAllSpeeds();
    await started[1].promise;
    progress({ runId: runs[0], nodeId: 'a', downloadSpeed: 200 });
    old.resolve({ a: 200 });
    await first;
    assert.equal(state().nodes[0].downloadSpeed, undefined);
    assert.equal(state().isTestingDownloadSpeed, true);
    current.resolve({ a: 500 });
    await second;
    assert.equal(state().nodes[0].downloadSpeed, 500);
    assert.equal(state().isTestingDownloadSpeed, false);
  });

  it('点击优选卡片等待最后一个节点，旧延迟和先返回的成绩都不能提前切换', async () => {
    const slow = deferred<number>();
    const switches: string[] = [];
    const saved: string[] = [];
    const nodes = Array.from({ length: 9 }, (_, index) => ({
      ...makeNode(String(index)), delay: index === 1 ? 1 : 500,
    }));
    prepare(nodes, {
      getStatus: async () => ({ running: true }),
      testNodeDelay: async ({ name }: { name: string }) => name === '8' ? slow.promise : 70,
      selectNode: async (_group: string, name: string) => { switches.push(name); return true; },
    });
    (globalThis as any).window.nexlinkAPI.storage = {
      saveNodes: async () => {},
      saveState: async (value: { activeNodeId: string }) => { saved.push(value.activeNodeId); },
    };
    useProxyStore.setState({ activeNodeId: '0', selectedOutboundName: '0' });
    const pending = state().setActiveOutboundMode('auto');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state().isAutoTesting, true);
    assert.equal(state().activeNodeId, '0');
    assert.equal(state().activeOutboundMode, 'node');
    assert.deepEqual(switches, []);
    assert.deepEqual(saved, []);
    slow.resolve(20);
    await pending;
    assert.deepEqual(switches, ['8']);
    assert.deepEqual(saved, ['8']);
    assert.equal(state().activeNodeId, '8');
    assert.equal(state().activeOutboundMode, 'auto');
    assert.equal(state().isAutoTesting, false);
  });

  it('手动优选按当前订阅比较，全失败保留原节点，定时巡检仍使用 100ms 门槛', async () => {
    const nodes = ['a', 'b', 'c'].map(id => ({
      ...makeNode(id), subscriptionId: id === 'c' ? 'other' : 'current', delay: 1,
    }));
    const calls: string[] = [];
    const switches: string[] = [];
    let delays: Record<string, number> = {};
    prepare(nodes, {
      testNodeDelay: async ({ name }: { name: string }) => { calls.push(name); return delays[name] ?? -1; },
      selectNode: async (_group: string, name: string) => { switches.push(name); return true; },
    });
    useProxyStore.setState({ activeNodeId: 'a', subscriptionFilter: 'current', autoScopeSubId: 'other' });
    await state().runAutoSelectCheck({ reason: 'manual', coreRunning: true });
    assert.deepEqual(calls.sort(), ['a', 'b']);
    assert.equal(state().activeNodeId, 'a');
    assert.equal(state().activeOutboundMode, 'node');
    assert.deepEqual(switches, []);
    delays = { a: 50, b: 40, c: 1 };
    await state().runAutoSelectCheck({ reason: 'manual', coreRunning: true });
    assert.equal(state().activeNodeId, 'b');
    assert.equal(state().autoScopeSubId, 'current');
    delays = { a: 15, b: 40 };
    await state().runAutoSelectCheck({ reason: 'interval', coreRunning: true });
    assert.equal(state().activeNodeId, 'b');
    assert.deepEqual(switches, ['b']);
  });

  it('优选中切换订阅时不预选首节点，旧订阅迟到的结果也不能切换', async () => {
    const first = deferred<number>();
    const second = deferred<number>();
    const switches: string[] = [];
    prepare(['a', 'b', 'c'].map(id => ({ ...makeNode(id), subscriptionId: id })), {
      getStatus: async () => ({ running: true }),
      testNodeDelay: async ({ name }: { name: string }) => name === 'b' ? first.promise : second.promise,
      selectNode: async (_group: string, name: string) => { switches.push(name); return true; },
    });
    useProxyStore.setState({
      activeNodeId: 'a', activeOutboundMode: 'auto', subscriptionFilter: 'a', autoScopeSubId: 'a',
    });
    state().setSubscriptionFilter('b');
    await new Promise(resolve => setImmediate(resolve));
    state().setSubscriptionFilter('c');
    first.resolve(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state().activeNodeId, 'a');
    assert.equal(state().isAutoTesting, true);
    assert.deepEqual(switches, []);
    second.resolve(25);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(switches, ['c']);
    assert.equal(state().activeNodeId, 'c');
    assert.equal(state().isAutoTesting, false);
  });

  it('优选过程中主动点选节点，保留用户选择', async () => {
    const pending = deferred<number>();
    const switches: string[] = [];
    prepare([makeNode('a'), makeNode('b')], {
      getStatus: async () => ({ running: true }),
      testNodeDelay: async ({ name }: { name: string }) => name === 'a' ? pending.promise : 80,
      selectNode: async (_group: string, name: string) => { switches.push(name); return true; },
    });
    const run = state().runAutoSelectCheck({ reason: 'manual', coreRunning: true });
    const manual = state().setActiveNodeId('b');
    pending.resolve(1);
    await Promise.all([run, manual]);
    assert.deepEqual(switches, ['b']);
    assert.equal(state().activeOutboundMode, 'node');
    assert.equal(state().activeNodeId, 'b');
  });

  it('后台优选晚返回时保留用户手动测试结果', async () => {
    const auto = deferred<number>();
    prepare([makeNode('a')], {
      testNodeDelay: async (_node: ProxyNode, method: string) => method === 'CONNECT' ? auto.promise : 5,
    });
    const background = state().runAutoSelectCheck({ reason: 'manual', coreRunning: true });
    await state().testSingleNodeDelay('a');
    auto.resolve(77);
    await background;
    assert.equal(state().nodes[0].delay, 5);
    assert.equal(state().nodes[0].delayMethod, 'TCP');
  });

  it('排除重定向、错误页、压缩响应和过小的下载样本', () => {
    assert.equal(isDownloadResponse(200, { 'transfer-encoding': 'chunked' }), true);
    assert.equal(isDownloadResponse(206, { 'content-length': '65536' }), true);
    assert.equal(isDownloadResponse(302, {}), false);
    assert.equal(isDownloadResponse(200, { 'content-type': 'text/html' }), false);
    assert.equal(isDownloadResponse(200, { 'content-encoding': 'gzip' }), false);
    assert.equal(isDownloadResponse(200, { 'content-length': '400' }), false);
  });
});
