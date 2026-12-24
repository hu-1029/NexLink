import type { DownloadMode, DownloadResult, ProxyNode } from '../../shared/types';
import { getScopedAutoCandidates } from '../../services/node/auto-select';
import { nodeDelayMethod } from '../../services/node/node-utils';
import { useProfileStore } from './useProfileStore';

type Method = NonNullable<ProxyNode['delayMethod']>;

export interface NodeTests {
  isTestingSpeed: boolean;
  isTestingDownloadSpeed: boolean;
  delayTestMethod: Method;
  testingNodeIds: string[];
  testingSpeedNodeIds: string[];
  testTotal: number;
  lastManualRun: number;
  testSpeedMessage: string | null;
  setDelayTestMethod: (method: Method) => void;
  clearTestMessage: () => void;
  testSingleNodeDelay: (id: string) => Promise<void>;
  testSingleNodeSpeed: (id: string, mode?: DownloadMode) => Promise<void>;
  testAllDelays: (coreRunning?: boolean, visible?: ProxyNode[]) => Promise<void>;
  testAllSpeeds: (visible?: ProxyNode[], mode?: DownloadMode) => Promise<void>;
  cancelDownloadSpeedTest: () => Promise<void>;
}

type State = NodeTests & { nodes: ProxyNode[]; subscriptionFilter: string };

export async function runProbePool<T>(
  nodes: T[],
  concurrency: number,
  probe: (node: T) => Promise<void>,
  stopped: () => boolean = () => false
) {
  let cursor = 0;
  const worker = async () => {
    while (!stopped() && cursor < nodes.length) await probe(nodes[cursor++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length) }, worker));
}

function sameTarget(current: ProxyNode, target?: ProxyNode) {
  return target && current.server === target.server && current.port === target.port &&
    current.name === target.name && current.type === target.type && current.protocolConfig === target.protocolConfig;
}

export function createNodeTests(
  set: (patch: Partial<State>) => void,
  get: () => State
): NodeTests {
  let generation = 0;
  let flushPending: (() => void) | undefined;
  const idle = {
    isTestingSpeed: false,
    isTestingDownloadSpeed: false,
    testingNodeIds: [],
    testingSpeedNodeIds: [],
    testTotal: 0,
  };
  const save = () => window.nexlinkAPI?.storage?.saveNodes(get().nodes).catch(console.error);

  const stop = async () => {
    if (!get().testTotal) return;
    flushPending?.();
    flushPending = undefined;
    generation++;
    const pending = window.nexlinkAPI?.core?.cancelSpeedTest?.();
    save();
    set({ ...idle, testSpeedMessage: '测试已停止，已保留完成的结果。' });
    await pending?.catch(console.error);
  };

  const run = async (nodes: ProxyNode[], download: boolean, single: boolean, coreRunning?: boolean, mode: DownloadMode = 'standard') => {
    if (get().testTotal) {
      set({ testSpeedMessage: '已有测试进行中，请等待完成或先停止当前测试。' });
      return;
    }
    const targets = new Map(nodes.map(n => [n.id, n]));
    const ids = [...targets.keys()];
    if (!ids.length) {
      set({ testSpeedMessage: '当前范围没有可测试的节点。' });
      return;
    }

    const runId = ++generation;
    const stopped = () => runId !== generation;
    const method = get().delayTestMethod;
    const core = window.nexlinkAPI?.core;
    const pending = new Map<string, number>();
    const speeds = new Map<string, DownloadResult | number>();
    let passed = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let message = '';
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!pending.size || stopped()) return;
      const state = get();
      const next = state.nodes.map(n => {
        const delay = pending.get(n.id);
        if (delay === undefined || !sameTarget(n, targets.get(n.id))) return n;
        return { ...n, delay, delayMethod: nodeDelayMethod(method, n.type), delayTestedAt: Date.now(), isAlive: delay > 0 };
      });
      const remaining = state.testingNodeIds.filter(id => !pending.has(id));
      pending.clear();
      set({ nodes: next, testingNodeIds: remaining });
    };
    const updateSpeeds = () => {
      const state = get();
      set({
        testingSpeedNodeIds: state.testingSpeedNodeIds.filter(id => !speeds.has(id)),
        nodes: state.nodes.map(n => {
          const result = speeds.get(n.id);
          if (result === undefined || !sameTarget(n, targets.get(n.id))) return n;
          if (typeof result === 'number') return { ...n, downloadSpeed: result, downloadTest: undefined };
          if (n.downloadTest === result.downloadTest) return n;
          return { ...n, downloadSpeed: result.downloadSpeed, downloadTest: result.downloadTest };
        }),
      });
    };

    flushPending = flush;
    set({
      lastManualRun: runId,
      testTotal: ids.length,
      isTestingSpeed: !download,
      isTestingDownloadSpeed: download,
      testingNodeIds: ids,
      testingSpeedNodeIds: download ? ids : [],
      testSpeedMessage: null,
    });

    try {
      if (method === 'CONNECT' && coreRunning === undefined) {
        coreRunning = await core?.getStatus?.().then(status => status.running).catch(() => false);
        if (stopped()) return;
      }
      if (method === 'CONNECT' && !coreRunning) {
        message = 'CONNECT 需要先启动代理核心。';
        if (!download) return;
        message = '核心未运行，已跳过 CONNECT 延迟测试。';
        set({ testingNodeIds: [], testSpeedMessage: message });
      } else {
        // 同一主机的 ICMP 和相同端口的 TCP 在本轮内复用，代理握手仍逐节点执行。
        const groups = new Map<string, ProxyNode[]>();
        for (const node of targets.values()) {
          const actual = nodeDelayMethod(method, node.type);
          const key = actual === 'CONNECT' ? 'proxy:' + node.id
            : actual === 'ICMP' ? 'icmp:' + node.server : 'tcp:' + node.server + ':' + node.port;
          const group = groups.get(key);
          if (group) group.push(node);
          else groups.set(key, [node]);
        }
        await runProbePool([...groups.values()], method === 'CONNECT' ? 6 : 8, async group => {
          const { name, server, port, type } = group[0];
          const actual = nodeDelayMethod(method, type);
          const value = await core.testNodeDelay({ name, server, port, type }, actual, 2500, true).catch(() => -1);
          if (stopped()) return;
          const delay = Number.isFinite(value) && value > 0 ? value : -1;
          if (delay > 0) passed += group.length;
          for (const node of group) pending.set(node.id, delay);
          timer ??= setTimeout(flush, 80);
        }, stopped);
        if (stopped()) return;
        flush();
        message = `延迟成功 ${passed}/${ids.length}`;
      }

      if (download && !stopped()) {
        const record = (id: string, result?: DownloadResult | number) => {
          const target = targets.get(id);
          if (!target || result === undefined || speeds.has(id)) return;
          if (typeof result === 'number') {
            speeds.set(id, result > 0 ? result : -1);
            return;
          }
          const delayMethod = method === 'CONNECT' && !coreRunning ? undefined : nodeDelayMethod(method, target.type);
          speeds.set(id, { downloadSpeed: result.downloadSpeed, downloadTest: { ...result.downloadTest, delayMethod } });
        };
        if (single) {
          const result = await core.testNodeSpeed(nodes[0], mode);
          if (stopped()) return;
          record(ids[0], result);
        } else {
          unsubscribe = core.onSpeedTestProgress?.(event => {
            if (stopped() || event.runId !== runId || !targets.has(event.nodeId)) return;
            record(event.nodeId, event);
            updateSpeeds();
          });
          const results = await core.testBatchSpeed([...targets.values()], runId, mode);
          if (stopped()) return;
          for (const id of ids) record(id, results[id]);
        }
        updateSpeeds();
        const success = [...speeds.values()].filter(v => (typeof v === 'number' ? v : v.downloadSpeed) > 0).length;
        message += `  ·  下载成功 ${success}/${ids.length}`;
      }
    } catch (error) {
      console.warn('节点测试失败', error);
      message = '测试中断，请检查代理核心和网络连接。';
    } finally {
      unsubscribe?.();
      clearTimeout(timer);
      if (!stopped()) {
        flush();
        flushPending = undefined;
        save();
        set({ ...idle, testSpeedMessage: message });
      }
    }
  };

  return {
    ...idle,
    lastManualRun: 0,
    delayTestMethod: 'TCP',
    testSpeedMessage: null,
    setDelayTestMethod: method => set({ delayTestMethod: method }),
    clearTestMessage: () => set({ testSpeedMessage: null }),
    testSingleNodeDelay: id => run(get().nodes.filter(n => n.id === id), false, true),
    testSingleNodeSpeed: (id, mode) => run(get().nodes.filter(n => n.id === id), true, true, undefined, mode),
    testAllDelays: (coreRunning, visible) => run(visible ?? get().nodes, false, false, coreRunning),
    testAllSpeeds: (visible, mode) => get().isTestingDownloadSpeed ? stop() : run(
      visible ?? getScopedAutoCandidates(get().nodes, useProfileStore.getState().subscriptions, get().subscriptionFilter),
      true, false, undefined, mode
    ),
    cancelDownloadSpeedTest: stop,
  };
}
