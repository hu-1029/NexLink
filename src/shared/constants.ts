/**
 * NexLink 跨进程共享核心常量与纯辅助函数
 */

import type { ProxyNode } from './types';

export const DEFAULT_CORE_VERSION = 'v1.19.29';
export const DEFAULT_CORE_DISPLAY_VERSION = `Mihomo Meta ${DEFAULT_CORE_VERSION}`;

export const PROXY_GROUP_SELECT = '🚀 节点选择';
export const PROXY_GROUP_AUTO = '⚡ 自动选择';
export const PROXY_GROUP_FALLBACK = '🐟 漏网之鱼';
export const PROXY_GROUP_CHAIN = '🔗 链式代理';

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
]);

/**
 * 统一解析当前应当应用的目标出站节点/策略组名称
 */
export function resolveSelectedNodeName(
  nodes: Array<Pick<ProxyNode, 'id' | 'name'>>,
  state?: { activeNodeId?: string; selectedNodeName?: string } | null,
  explicitName?: string
): string | undefined {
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
