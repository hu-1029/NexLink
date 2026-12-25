/**
 * NexLink 跨进程共享核心常量与纯辅助函数
 */

import type { ProxyChain, ProxyNode } from './types';

export const DEFAULT_CORE_VERSION = 'v1.19.29';
export const IP_DETECTION_LIMIT_MS = 60_000;
export const DOWNLOAD_MODES = {
  standard: { label: '标准', bytes: 15 * 1024 * 1024, windowMs: 4000 },
  light: { label: '小流量', bytes: 1024 * 1024, windowMs: 2000 },
} as const;
export const DEFAULT_CORE_DISPLAY_VERSION = `Mihomo Meta ${DEFAULT_CORE_VERSION}`;

export const PROXY_GROUP_SELECT = '🚀 节点选择';
export const PROXY_GROUP_AUTO = '⚡ 自动选择';
export const PROXY_GROUP_FALLBACK = '🐟 漏网之鱼';
export const PROXY_GROUP_CHAIN = '🔗 链式代理';

export const PAUSED_AUTO = '⏸ 优选范围不可用';
export const PAUSED_CHAIN = '⏸ 代理链不可用';

export const ROLLBACK_CONFIRMED_MARKER = '（内核已恢复原出站）';
export const ROLLBACK_UNCONFIRMED_MESSAGE = '切换失败，无法确认原出站已恢复，请检查代理核心。';

export const RESERVED_PROXY_GROUP_NAMES: ReadonlySet<string> = new Set<string>([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'GLOBAL',
  PROXY_GROUP_SELECT,
  PROXY_GROUP_AUTO,
  PROXY_GROUP_FALLBACK,
  PROXY_GROUP_CHAIN,
  PAUSED_CHAIN,
  PAUSED_AUTO,
]);

export function normalizeChainName(name: string): string {
  return name.trim().replace(/^🔗\s*/, '').trim();
}

export function formatChainOutboundName(name: string): string {
  return `🔗 ${normalizeChainName(name)}`;
}

interface OutboundState {
  activeNodeId?: string;
  selectedNodeName?: string;
  activeChainId?: string;
  autoScopeSubId?: string;
  outboundMode?: 'node' | 'chain' | 'auto';
}

// 仅无 ID 的旧记录允许按名称迁移。链被删除后，即使新建同名链也不能自动接管。
export function findSelectedChain(chains: ProxyChain[] = [], state: OutboundState): ProxyChain | undefined {
  if (!Array.isArray(chains)) return;
  if (state.outboundMode && state.outboundMode !== 'chain') return;
  if (state.activeChainId) return chains.find(c => c.id === state.activeChainId);
  if (state.activeNodeId || !state.selectedNodeName) return;
  const name = normalizeChainName(state.selectedNodeName);
  const matches = chains.filter(c => normalizeChainName(c.name) === name);
  return matches.length === 1 ? matches[0] : undefined;
}

export function isChainAvailable(chain: ProxyChain | undefined, nodes: Pick<ProxyNode, 'id'>[]): boolean {
  return !!chain && chain.enabled !== false && Array.isArray(chain.nodeIds) &&
    chain.nodeIds.length >= 2 && chain.nodeIds.every(id => nodes.some(n => n.id === id));
}

/**
 * 统一解析当前应当应用的目标出站节点/策略组名称
 */
export function resolveSelectedNodeName(
  nodes: Array<Pick<ProxyNode, 'id' | 'name' | 'subscriptionId'>>,
  state: OutboundState | null | undefined,
  chains: ProxyChain[] | undefined,
  explicitName?: string
): string | undefined {
  if (state?.outboundMode === 'chain') {
    const chain = findSelectedChain(chains, state);
    return chain && isChainAvailable(chain, nodes) ? formatChainOutboundName(chain.name) : PAUSED_CHAIN;
  }
  if (state?.outboundMode === 'auto') {
    const scope = state.autoScopeSubId || 'all';
    const active = nodes.find(n => n.id === state.activeNodeId &&
      (scope === 'all' || n.subscriptionId === scope));
    return active?.name || PAUSED_AUTO;
  }
  if (explicitName) {
    return explicitName;
  }
  if (state?.selectedNodeName) {
    return state.selectedNodeName;
  }
  if (state?.activeNodeId) {
    return nodes.find((n) => n.id === state.activeNodeId)?.name;
  }
  return undefined;
}
