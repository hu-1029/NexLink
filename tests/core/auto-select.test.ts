import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  DEFAULT_AUTO_SELECT_INTERVAL_MS,
  DEFAULT_AUTO_SELECT_TOLERANCE_MS,
  evaluateAutoSelectCandidate,
  getScopedAutoCandidates,
} from '../../src/services/node/auto-select';
import { computeDownloadSpeedBps } from '../../src/main/services/speed-tester';
import { formatDownloadSpeedText } from '../../src/renderer/pages/nodes/NodesPage';
import { useProxyStore } from '../../src/renderer/store/useProxyStore';
import { useProfileStore } from '../../src/renderer/store/useProfileStore';
import type { ProfileItem, ProxyNode } from '../../src/shared/types';

const makeNode = (id: string, subId?: string, delay?: number): ProxyNode => ({
  id,
  name: `node-${id}`,
  type: 'vless',
  server: `${id}.example.com`,
  port: 443,
  subscriptionId: subId,
  delay,
});

const makeSub = (id: string, enabled = true): ProfileItem => ({
  id,
  name: `sub-${id}`,
  type: 'remote',
  url: `https://example.com/${id}`,
  nodeCount: 1,
  updatedAt: '2026-11-30 10:00',
  status: 'ok',
  enabled,
});

describe('智能优选与订阅作用域故障转移测试 (auto-select)', () => {
  it('1. 默认配置应为 2 分钟巡检 + 100ms 防抖切换门槛', () => {
    assert.strictEqual(DEFAULT_AUTO_SELECT_INTERVAL_MS, 120_000);
    assert.strictEqual(DEFAULT_AUTO_SELECT_TOLERANCE_MS, 100);
  });

  it('2. 所属订阅作用域筛选：全部已启用排除禁用订阅，单订阅仅选该订阅节点', () => {
    const subs = [makeSub('s1', true), makeSub('s2', true), makeSub('s3', false)];
    const nodes = [
      makeNode('n1', 's1', 150),
      makeNode('n2', 's2', 90),
      makeNode('n3', 's3', 40), // 所属订阅已禁用
      makeNode('manual', undefined, 200),
    ];

    const allCandidates = getScopedAutoCandidates(nodes, subs, 'all');
    assert.deepStrictEqual(
      allCandidates.map((n) => n.id),
      ['n1', 'n2', 'manual']
    );

    assert.deepStrictEqual(getScopedAutoCandidates(nodes, subs, 's3'), []);
    assert.deepStrictEqual(getScopedAutoCandidates(nodes, [], 's1'), []);
    assert.deepStrictEqual(getScopedAutoCandidates([{ ...nodes[0], port: 99999 }], subs, 's1'), []);
    const s1Candidates = getScopedAutoCandidates(nodes, subs, 's1');
    assert.deepStrictEqual(
      s1Candidates.map((n) => n.id),
      ['n1']
    );

    const s2Candidates = getScopedAutoCandidates(nodes, subs, 's2');
    assert.deepStrictEqual(
      s2Candidates.map((n) => n.id),
      ['n2']
    );
  });

  it('3. 100ms 门槛防抖：差值小于 100ms 保持当前节点不动，>= 100ms 才优选切换', () => {
    const subs = [makeSub('s1', true)];
    const stableNodes = [makeNode('a', 's1', 180), makeNode('b', 's1', 90)]; // 差 90ms < 100ms
    const stay = evaluateAutoSelectCandidate({
      candidates: getScopedAutoCandidates(stableNodes, subs, 's1'),
      currentNodeId: 'a',
      toleranceMs: 100,
    });
    assert.strictEqual(stay.action, 'keep');
    assert.strictEqual(stay.reason, 'within-tolerance');
    assert.strictEqual(stay.targetNode?.id, 'a');

    const fasterNodes = [makeNode('a', 's1', 210), makeNode('b', 's1', 110)]; // 差 100ms >= 100ms
    const upgrade = evaluateAutoSelectCandidate({
      candidates: getScopedAutoCandidates(fasterNodes, subs, 's1'),
      currentNodeId: 'a',
      toleranceMs: 100,
    });
    assert.strictEqual(upgrade.action, 'switch');
    assert.strictEqual(upgrade.reason, 'faster');
    assert.strictEqual(upgrade.targetNode?.id, 'b');
  });

  it('4. 故障转移与订阅切换对齐：当前节点超时立即切换；切出订阅作用域立即切入新订阅最优', () => {
    const subs = [makeSub('s1', true), makeSub('s2', true)];
    const failoverNodes = [makeNode('a', 's1', -1), makeNode('b', 's1', 320)];
    const failover = evaluateAutoSelectCandidate({
      candidates: getScopedAutoCandidates(failoverNodes, subs, 's1'),
      currentNodeId: 'a',
      toleranceMs: 100,
    });
    assert.strictEqual(failover.action, 'switch');
    assert.strictEqual(failover.reason, 'failover');
    assert.strictEqual(failover.targetNode?.id, 'b');

    // 当前节点在 s1，用户将所属订阅切换为 s2 时，应立即切换至 s2 最优节点
    const allNodes = [makeNode('a', 's1', 80), makeNode('c', 's2', 190), makeNode('d', 's2', 140)];
    const scopeSwitch = evaluateAutoSelectCandidate({
      candidates: getScopedAutoCandidates(allNodes, subs, 's2'),
      currentNodeId: 'a',
      toleranceMs: 100,
    });
    assert.strictEqual(scopeSwitch.action, 'switch');
    assert.strictEqual(scopeSwitch.reason, 'initial-or-scope-changed');
    assert.strictEqual(scopeSwitch.targetNode?.id, 'd');
  });

  it('5. 节点下载测速计算与速度药丸格式化输出', () => {
    assert.strictEqual(computeDownloadSpeedBps(0, 1000), -1);
    assert.strictEqual(computeDownloadSpeedBps(1024 * 1024 * 10, 2000), 5 * 1024 * 1024);

    assert.strictEqual(formatDownloadSpeedText(undefined), '测速');
    assert.strictEqual(formatDownloadSpeedText(-1), '失败');
    assert.strictEqual(formatDownloadSpeedText(512), '512 B/s');
    assert.strictEqual(formatDownloadSpeedText(850 * 1024), '850 KB/s');
    assert.strictEqual(formatDownloadSpeedText(12.5 * 1024 * 1024), '12.5 MB/s');
  });

  it('6. 测速必联动延迟测试，测延迟不触发下载测速', async () => {
    const prevWindow = (globalThis as any).window;
    const prevNodes = useProxyStore.getState().nodes;
    const prevSubs = useProfileStore.getState().subscriptions;
    const prevFilter = useProxyStore.getState().subscriptionFilter;
    const prevMethod = useProxyStore.getState().delayTestMethod;

    const delayCalls: string[] = [];
    const batchSpeedCalls: string[][] = [];
    const singleSpeedCalls: string[] = [];

    try {
      (globalThis as any).window = {
        nexlinkAPI: {
          core: {
            getStatus: async () => ({ running: false }),
            testNodeDelay: async (node: { name: string }) => {
              delayCalls.push(node.name);
              return 123;
            },
            testBatchSpeed: async (nodes: ProxyNode[]) => {
              batchSpeedCalls.push(nodes.map((n) => n.name));
              const map: Record<string, number> = {};
              for (const n of nodes) map[n.id] = 750 * 1024;
              return map;
            },
            testNodeSpeed: async (node: ProxyNode) => {
              singleSpeedCalls.push(node.name);
              return 512 * 1024;
            },
          },
          storage: {
            saveNodes: async () => {},
          },
        },
      };

      const sub = makeSub('s1', true);
      const n1 = makeNode('a1', 's1');
      const n2 = makeNode('a2', 's1');
      useProfileStore.setState({ subscriptions: [sub] });
      useProxyStore.setState({
        nodes: [n1, n2],
        subscriptionFilter: 'all',
        delayTestMethod: 'TCP',
      });

      // 1) testAllSpeeds 应同时触发延迟探测与下载测速
      await useProxyStore.getState().testAllSpeeds();
      assert.deepStrictEqual(delayCalls.sort(), ['node-a1', 'node-a2']);
      assert.strictEqual(batchSpeedCalls.length, 1);
      for (const n of useProxyStore.getState().nodes) {
        assert.strictEqual(n.delay, 123);
        assert.strictEqual(n.isAlive, true);
        assert.strictEqual(n.downloadSpeed, 750 * 1024);
      }

      // 2) testSingleNodeSpeed 应同时触发单节点延迟探测与单节点下载测速
      delayCalls.length = 0;
      useProxyStore.setState({
        nodes: [makeNode('a1', 's1'), makeNode('a2', 's1')],
      });
      await useProxyStore.getState().testSingleNodeSpeed('a1');
      assert.deepStrictEqual(delayCalls, ['node-a1']);
      assert.deepStrictEqual(singleSpeedCalls, ['node-a1']);
      const updatedA1 = useProxyStore.getState().nodes.find((n) => n.id === 'a1')!;
      assert.strictEqual(updatedA1.delay, 123);
      assert.strictEqual(updatedA1.downloadSpeed, 512 * 1024);

      // 3) testAllDelays 仅测延迟，不触发下载测速
      delayCalls.length = 0;
      batchSpeedCalls.length = 0;
      singleSpeedCalls.length = 0;
      useProxyStore.setState({
        nodes: [makeNode('a1', 's1'), makeNode('a2', 's1')],
      });
      await useProxyStore.getState().testAllDelays(false);
      assert.deepStrictEqual(delayCalls.sort(), ['node-a1', 'node-a2']);
      assert.strictEqual(batchSpeedCalls.length, 0);
      assert.strictEqual(singleSpeedCalls.length, 0);
      for (const n of useProxyStore.getState().nodes) {
        assert.strictEqual(n.delay, 123);
        assert.strictEqual(n.downloadSpeed, undefined);
      }
    } finally {
      (globalThis as any).window = prevWindow;
      useProfileStore.setState({ subscriptions: prevSubs });
      useProxyStore.setState({
        nodes: prevNodes,
        subscriptionFilter: prevFilter,
        delayTestMethod: prevMethod,
        isTestingSpeed: false,
        isTestingDownloadSpeed: false,
        testingNodeIds: [],
        testingSpeedNodeIds: [],
      });
    }
  });

  it('7. P0-5：testAllDelays 并发测速池提速且测速期间节点列表增删不被旧快照覆写', async () => {
    const prevWindow = (globalThis as any).window;
    const prevNodes = useProxyStore.getState().nodes;
    const prevMethod = useProxyStore.getState().delayTestMethod;

    let inFlight = 0;
    let maxInFlight = 0;

    try {
      (globalThis as any).window = {
        nexlinkAPI: {
          core: {
            getStatus: async () => ({ running: false }),
            testNodeDelay: async (node: { name: string }) => {
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              // 模拟在首个节点探测期间用户删除 n2 并新增 n_added
              if (node.name === 'node-n1') {
                useProxyStore.setState((s) => ({
                  nodes: [
                    ...s.nodes.filter((n) => n.id !== 'n2'),
                    makeNode('n_added', 's1'),
                  ],
                }));
              }
              await new Promise((r) => setTimeout(r, 25));
              inFlight--;
              return 88;
            },
          },
          storage: {
            saveNodes: async () => {},
          },
        },
      };

      const initialNodes = Array.from({ length: 12 }, (_, idx) => makeNode(`n${idx + 1}`, 's1'));
      useProxyStore.setState({
        nodes: initialNodes,
        delayTestMethod: 'TCP',
        isTestingSpeed: false,
      });

      const t0 = performance.now();
      await useProxyStore.getState().testAllDelays(false);
      const elapsedMs = performance.now() - t0;

      assert.ok(maxInFlight >= 2 && maxInFlight <= 8, `期望受控并发数在 2..8，实际 maxInFlight=${maxInFlight}`);
      assert.ok(elapsedMs < 2000, `12 节点并发延迟测速不应像旧串行实现那样超过 2s（实际 ${elapsedMs.toFixed(1)}ms）`);

      const finalIds = useProxyStore.getState().nodes.map((n) => n.id);
      assert.strictEqual(finalIds.includes('n2'), false, '测速期间被删除的节点不得被旧快照复活');
      assert.strictEqual(finalIds.includes('n_added'), true, '测速期间新增的节点不得被旧快照丢弃');
      assert.strictEqual(
        useProxyStore.getState().nodes.find((n) => n.id === 'n1')?.delay,
        88
      );
    } finally {
      (globalThis as any).window = prevWindow;
      useProxyStore.setState({
        nodes: prevNodes,
        delayTestMethod: prevMethod,
        isTestingSpeed: false,
        testingNodeIds: [],
      });
    }
  });

  it('7. P1-13: updateNode 校验端口与地址、清理旧 rawConfig 并重生成 rawUri，编辑活跃节点时触发热重载', async () => {
    const prevWindow = (globalThis as any).window;
    const prevNodes = useProxyStore.getState().nodes;
    const prevActiveId = useProxyStore.getState().activeNodeId;
    const prevSelectedName = useProxyStore.getState().selectedOutboundName;
    const prevMode = useProxyStore.getState().activeOutboundMode;

    const savedNodesCalls: ProxyNode[][] = [];
    const savedStateCalls: any[] = [];
    const hotReloadCalls: any[] = [];

    try {
      (globalThis as any).window = {
        nexlinkAPI: {
          core: {
            getStatus: async () => ({ running: true }),
            hotReload: async (payload: any) => {
              hotReloadCalls.push(payload);
              return { success: true };
            },
          },
          storage: {
            saveNodes: async (nodes: ProxyNode[]) => {
              savedNodesCalls.push(nodes);
              return true;
            },
            saveState: async (st: any) => {
              savedStateCalls.push(st);
              return true;
            },
          },
        },
      };

      const vlessNode: ProxyNode = {
        id: 'edit-n1',
        name: '旧香港节点',
        type: 'vless',
        server: 'old.example.com',
        port: 443,
        rawUri: 'vless://11111111-2222-3333-4444-555555555555@old.example.com:443#旧香港节点',
        rawConfig: { server: 'old.example.com', port: 443 },
        protocolConfig: {
          uuid: '11111111-2222-3333-4444-555555555555',
          network: 'tcp',
          security: 'tls',
          sni: 'old.example.com',
        },
      };

      useProxyStore.setState({
        nodes: [vlessNode],
        activeNodeId: 'edit-n1',
        activeOutboundMode: 'node',
        selectedOutboundName: '旧香港节点',
      });

      // 非法端口与空服务器应拒绝
      const badPortRes = await useProxyStore.getState().updateNode('edit-n1', { port: 70000 });
      assert.strictEqual(badPortRes.success, false);
      const badServerRes = await useProxyStore.getState().updateNode('edit-n1', { server: '   ' });
      assert.strictEqual(badServerRes.success, false);
      assert.strictEqual(hotReloadCalls.length, 0);

      // 合法修改名称、服务器、端口和 sni
      const okRes = await useProxyStore.getState().updateNode('edit-n1', {
        name: '日本新节点',
        server: 'jp.example.com',
        port: 8443,
        protocolConfig: { sni: 'jp.example.com' },
      });
      assert.strictEqual(okRes.success, true);
      const updated = useProxyStore.getState().nodes[0];
      assert.strictEqual(updated.name, '日本新节点');
      assert.strictEqual(updated.server, 'jp.example.com');
      assert.strictEqual(updated.port, 8443);
      assert.strictEqual(updated.rawConfig, undefined, '编辑后必须清理旧 rawConfig');
      assert.ok(updated.rawUri?.includes('jp.example.com:8443'), '编辑后 rawUri 必须同步重生成');
      assert.strictEqual(updated.rawUri?.includes('old.example.com'), false, '编辑后 rawUri 不得残留旧服务器');
      assert.strictEqual(useProxyStore.getState().selectedOutboundName, '日本新节点');
      assert.strictEqual(savedNodesCalls.length, 1);
      assert.strictEqual(savedStateCalls.length, 1);
      assert.strictEqual(hotReloadCalls.length, 1, '编辑当前活跃节点且核心运行时必须自动触发热重载');
      assert.strictEqual(hotReloadCalls[0].selectedNodeName, '日本新节点');
    } finally {
      (globalThis as any).window = prevWindow;
      useProxyStore.setState({
        nodes: prevNodes,
        activeNodeId: prevActiveId,
        selectedOutboundName: prevSelectedName,
        activeOutboundMode: prevMode,
      });
    }
  });
});
