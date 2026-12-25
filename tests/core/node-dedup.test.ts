import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';
import { buildMihomoConfig } from '../../src/main/core/config-builder';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { buildSpeedTestMihomoConfig } from '../../src/main/services/speed-tester';
import { DEFAULT_SETTINGS, StorageManager } from '../../src/main/storage/store';
import { importIpNodes } from '../../src/main/subscription/ip-nodes';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { aggregateNodes, createNodeNameAllocator, deduplicateNodes, getNodeFingerprint, retainSubscriptionIds } from '../../src/services/node/dedup';
import { generateDeterministicNodeId } from '../../src/services/node/node-utils';
import { RESERVED_PROXY_GROUP_NAMES } from '../../src/shared/constants';
import type { ProxyNode } from '../../src/shared/types';

function node(name: string, port: number, subscriptionId = 'A'): ProxyNode {
  return { id: subscriptionId + port, name, type: 'http', server: '192.0.2.1', port, subscriptionId };
}

test('F10 已有编号有空缺时从最小可用编号开始，显式后缀按独立名称处理', () => {
  const existing = [node('香港', 1), node('香港 (3)', 2), node('香港 (6)', 3)];
  const incoming = ['香港', '香港 (2)', '香港 (4)', '香港', '香港', '香港 (2)']
    .map((name, i) => node(name, 100 + i));
  const original = structuredClone({ existing, incoming });
  const result = deduplicateNodes(incoming, existing);
  assert.deepEqual(result.map(n => n.name), [
    '香港 (2)', '香港 (2) (2)', '香港 (4)', '香港 (5)', '香港 (7)', '香港 (2) (3)',
  ]);
  assert.deepEqual({ existing, incoming }, original);
  assert.deepEqual(deduplicateNodes(incoming, existing), result);
});

test('F10 首次导入同名节点与旧版 ID 逐项相同，重新解析保留已有快照引用', () => {
  const input = Array.from({ length: 2000 }, (_, i) => node('Shared', 1000 + i));
  const imported = deduplicateNodes(input);
  const expected = input.map((n, i) => {
    if (!i) return n;
    const name = 'Shared (' + (i + 1) + ')';
    return { ...n, name, id: generateDeterministicNodeId(n.type, n.server, n.port, getNodeFingerprint(n), name, n.subscriptionId) };
  });
  assert.deepEqual(imported, expected);
  const snapshot = aggregateNodes(input);
  assert.deepEqual(retainSubscriptionIds(imported, snapshot), snapshot);
  assert.deepEqual(retainSubscriptionIds(imported, imported), imported);
  assert.deepEqual(retainSubscriptionIds(imported, snapshot.map(n => ({ ...n, subscriptionId: 'B' }))), imported);
});

test('F10 相同指纹不占用名称或编号，跨订阅同地址保留，重名编号不改变稳定 ID', () => {
  const existing = [node('旧节点', 80)];
  const input = [
    node('新', 80), node('新', 81), node('新', 81), node('新', 81, 'B'), node('新', 82),
  ];
  const result = aggregateNodes(input, existing);
  assert.deepEqual(result.map(n => [n.name, n.port, n.subscriptionId]), [
    ['新', 81, 'A'], ['新 (2)', 81, 'B'], ['新 (3)', 82, 'A'],
  ]);
  assert.deepEqual(result.map(n => n.id), [input[1].id, input[3].id, input[4].id]);

  // 同一订阅下若原始 ID 冲突但指纹不同，按原始名称和指纹分配唯一 ID，仍不受显示编号影响
  const collidingA: ProxyNode = {
    ...node('同名', 443, 'A'),
    id: 'same-id',
    type: 'vless',
    protocolConfig: { uuid: 'u1', network: 'ws', ws: { path: '/a' } },
  };
  const collidingB: ProxyNode = {
    ...collidingA,
    protocolConfig: { uuid: 'u1', network: 'ws', ws: { path: '/b' } },
  };
  const withOtherSub = aggregateNodes([node('同名', 80, 'X'), collidingA, collidingB]);
  const withoutOtherSub = aggregateNodes([collidingA, collidingB]);
  assert.notEqual(withOtherSub[1].id, withOtherSub[2].id);
  assert.deepEqual(
    withOtherSub.slice(1).map(n => n.id),
    withoutOtherSub.map(n => n.id)
  );
  assert.equal(withOtherSub[2].id, generateDeterministicNodeId(
    collidingB.type, collidingB.server, collidingB.port, getNodeFingerprint(collidingB), collidingB.name, collidingB.subscriptionId
  ));
});

test('F10 保留策略组名从 2 开始，已有编号不挤占其他组的编号', () => {
  const names = [...RESERVED_PROXY_GROUP_NAMES];
  const inputs = names.flatMap((name, i) => [node(name, 100 + i), node(name, 200 + i)]);
  const actual = deduplicateNodes(inputs, [node('DIRECT (2)', 99)]);
  assert.deepEqual(actual.map(n => n.name), names.flatMap(name => name === 'DIRECT'
    ? ['DIRECT (3)', 'DIRECT (4)'] : [name + ' (2)', name + ' (3)']));
});

test('F10 两万条同名节点的名称查询次数随数量线性增长', () => {
  // 统计查询次数，避免将机器负载或垃圾回收引起的耗时波动作为回归。
  let lookups = 0;
  class CountedNames extends Set<string> {
    has(name: string) { lookups++; return super.has(name); }
  }
  const used = new CountedNames();
  const allocate = createNodeNameAllocator(used);
  const count = 20000;
  for (let i = 1; i <= count; i++) {
    assert.equal(allocate('Node'), i === 1 ? 'Node' : 'Node (' + i + ')');
  }
  assert.equal(used.size, count);
  assert.ok(lookups <= 2 * count);
});

test('F10 IP 列表导入、跨订阅聚合和重启后保留同名节点的顺序、ID 和选中状态', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f10-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const text = '192.0.2.1:80 # HK\n192.0.2.1:81 # HK';
  const sources = await Promise.all(['A', 'B'].map(async id => {
    const { nodes } = await importIpNodes(text, id, { mode: 'proxy', protocol: 'http', auth: 'none' });
    assert.deepEqual(nodes.map(n => n.name), ['HK', 'HK (2)']);
    return { id, name: id, type: 'local' as const, enabled: true, updatedAt: '', status: 'ok' as const, nodeCount: 2, nodes };
  }));
  store.saveSubscriptions(sources);
  const core = { getStatus: () => ({ running: false }) } as MihomoProcessManager;
  const nodes = await new SubscriptionManager(store, core).reaggregateAndSyncCore();
  assert.deepEqual(nodes.map(n => n.name), ['HK', 'HK (2)', 'HK (3)', 'HK (2) (2)']);
  assert.equal(new Set(nodes.map(n => n.id)).size, 4);
  store.saveState({ activeNodeId: nodes[2].id, selectedNodeName: nodes[2].name });
  const reopened = new StorageManager(dir);
  const again = await new SubscriptionManager(reopened, core).reaggregateAndSyncCore();
  assert.deepEqual(again.map(n => [n.name, n.id]), nodes.map(n => [n.name, n.id]));
  assert.equal(reopened.getState().activeNodeId, nodes[2].id);
  assert.equal(reopened.getState().selectedNodeName, 'HK (3)');
});

test('F10 运行和测速配置沿用各自的保留名，选路名称与生成的代理一致', () => {
  const nodes = [' HK ', 'HK (3)', 'HK', 'HK', 'DIRECT', 'SPEEDTEST', 'PASS'].map((n, i) => node(n, 80 + i));
  const normal = YAML.parse(buildMihomoConfig({
    nodes, settings: DEFAULT_SETTINGS, apiSecret: 'test', selectedNodeName: 'HK (4)',
  }));
  const common = ['HK', 'HK (3)', 'HK (2)', 'HK (4)', 'DIRECT (2)'];
  assert.deepEqual(normal.proxies.map((n: ProxyNode) => n.name), [...common, 'SPEEDTEST', 'PASS (2)']);
  assert.equal(normal['proxy-groups'][0].proxies[0], 'HK (4)');
  const { yamlText, idToName } = buildSpeedTestMihomoConfig(nodes, 7890, 9097, 'test');
  const speed = YAML.parse(yamlText);
  const expected = [...common, 'SPEEDTEST (2)', 'PASS'];
  assert.deepEqual(nodes.map(n => idToName.get(n.id)), expected);
  assert.deepEqual(speed.proxies.map((n: ProxyNode) => n.name), expected);
  assert.deepEqual(speed['proxy-groups'][0].proxies, expected);
});
