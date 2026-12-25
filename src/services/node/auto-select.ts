import type { ProfileItem, ProxyNode } from '../../shared/types';
import { proxyNodeToMihomo } from '../converter/mihomo-generator';
import { isValidPort, isValidServer } from './node-utils';

export const DEFAULT_AUTO_SELECT_INTERVAL_MS = 2 * 60 * 1000; // 2 分钟自动巡检一次
export const DEFAULT_AUTO_SELECT_TOLERANCE_MS = 100; // 至少快 100ms 才优选切换

export interface AutoSelectDecision {
  action: 'switch' | 'keep';
  targetNode: ProxyNode | null;
  reason: 'initial-or-scope-changed' | 'failover' | 'faster' | 'within-tolerance' | 'no-reachable';
}

/**
 * 按当前「所属订阅」作用域筛选智能优选候选节点：
 * - scopeSubId === 'all'：所有已启用订阅中的有效节点（含无归属的本地/手动节点）
 * - scopeSubId === 具体订阅 ID：仅限该订阅下的有效节点
 */
export function getScopedAutoCandidates(
  nodes: ProxyNode[],
  subscriptions: ProfileItem[],
  scopeSubId: string = 'all'
): ProxyNode[] {
  const validNodes = nodes.filter(n => isValidServer(n.server) && isValidPort(n.port));
  const enabledSubIds = new Set(
    subscriptions.filter((s) => s.enabled !== false).map((s) => s.id)
  );

  if (!scopeSubId || scopeSubId === 'all') {
    return validNodes.filter((n) => !n.subscriptionId || enabledSubIds.has(n.subscriptionId));
  }

  if (!enabledSubIds.has(scopeSubId)) return [];
  return validNodes.filter((n) => n.subscriptionId === scopeSubId);
}

export function getNodeConversionError(node: ProxyNode): string | undefined {
  if (!node.server || !node.port || !isValidServer(node.server) || !isValidPort(node.port)) {
    return `非法参数坏节点 (${node.server}:${node.port})`;
  }
  try {
    proxyNodeToMihomo(node);
    return undefined;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function canConvertNodeToMihomo(node: ProxyNode): boolean {
  return getNodeConversionError(node) === undefined;
}

/**
 * 筛选作用域内真正可生成 Mihomo 出站的优选候选节点，供主进程与渲染层共用。
 */
export function getConvertibleAutoCandidates(
  nodes: ProxyNode[],
  subscriptions: ProfileItem[],
  scopeSubId: string = 'all'
): ProxyNode[] {
  return getScopedAutoCandidates(nodes, subscriptions, scopeSubId).filter(canConvertNodeToMihomo);
}

// 刷新、重启和界面恢复共用同一范围。空范围保持空选，不能从聚合池补位。
export function resolveScopedAutoNode(
  candidates: ProxyNode[],
  activeNodeId?: string,
  selectedNodeName?: string,
  previous?: ProxyNode
): ProxyNode | undefined {
  const name = previous?.name || selectedNodeName;
  if (!candidates.length) return undefined;
  return candidates.find(n => n.id === activeNodeId) ??
    candidates.find(n => n.name === name && (!previous || n.type === previous.type)) ??
    evaluateAutoSelectCandidate({ candidates }).targetNode ??
    candidates[0];
}

/**
 * 评估智能优选与故障转移决策：
 * 1. 若作用域内无任何已测通节点 (delay > 0)，保持当前状态避免盲目抖动；
 * 2. 若当前节点不在作用域内（初次开启或切换所属订阅），立即切换至作用域内最快可用节点；
 * 3. 若当前节点本次测试超时/失败 (delay <= 0 或未测通)，立即触发故障转移至最快可用节点；
 * 4. 若当前节点健康在线，仅当存在另一可用节点比当前快 >= toleranceMs (默认 100ms) 时才优选切换。
 */
export function evaluateAutoSelectCandidate(options: {
  candidates: ProxyNode[];
  currentNodeId?: string;
  toleranceMs?: number;
}): AutoSelectDecision {
  const { candidates, currentNodeId, toleranceMs = DEFAULT_AUTO_SELECT_TOLERANCE_MS } = options;

  const reachable = candidates
    .filter((n) => typeof n.delay === 'number' && n.delay > 0)
    .sort((a, b) => (a.delay || 0) - (b.delay || 0));

  if (reachable.length === 0) {
    return { action: 'keep', targetNode: null, reason: 'no-reachable' };
  }

  const best = reachable[0];
  const current = currentNodeId ? candidates.find((n) => n.id === currentNodeId) : undefined;

  if (!current) {
    return { action: 'switch', targetNode: best, reason: 'initial-or-scope-changed' };
  }

  const currentDelay = current.delay;
  if (typeof currentDelay !== 'number' || currentDelay <= 0) {
    return { action: 'switch', targetNode: best, reason: 'failover' };
  }

  if (best.id !== current.id && currentDelay - (best.delay || 0) >= toleranceMs) {
    return { action: 'switch', targetNode: best, reason: 'faster' };
  }

  return { action: 'keep', targetNode: current, reason: 'within-tolerance' };
}
