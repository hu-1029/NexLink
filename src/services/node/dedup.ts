/**
 * 节点智能去重与命名冲突处理
 */

import type { ProxyChain, ProxyNode } from '../../shared/types';
import { RESERVED_PROXY_GROUP_NAMES } from '../../shared/constants';
import { generateDeterministicNodeId } from './node-utils';

/**
 * 计算节点的唯一指纹特征
 * 包含协议、服务器地址、端口、认证密钥、网络模式、伪装域名与路径
 * 并在具备订阅归属 (subscriptionId) 时进行命名空间隔离，绝不误删跨订阅节点
 */
export function getNodeFingerprint(node: ProxyNode): string {
  const cfg = (node.protocolConfig || {}) as any;
  const raw = (node.rawConfig || {}) as any;

  const authKey =
    cfg.uuid ||
    cfg.password ||
    cfg.auth ||
    cfg.psk ||
    cfg.privateKey ||
    cfg.username ||
    raw.uuid ||
    raw.password ||
    raw.auth ||
    raw['auth-str'] ||
    raw.psk ||
    raw['private-key'] ||
    raw.username ||
    '';

  const path =
    cfg.ws?.path ||
    cfg.grpc?.serviceName ||
    cfg.h2?.path ||
    cfg.xhttp?.path ||
    raw['ws-opts']?.path ||
    raw['grpc-opts']?.['grpc-service-name'] ||
    raw['h2-opts']?.path ||
    raw['xhttp-opts']?.path ||
    raw.path ||
    '';

  const sni = String(cfg.sni || raw.servername || raw.sni || '').toLowerCase();
  const realityKey = cfg.reality?.publicKey || raw['reality-opts']?.['public-key'] || '';
  const shortId = cfg.reality?.shortId || raw['reality-opts']?.['short-id'] || '';
  const network = String(cfg.network || raw.network || 'tcp').toLowerCase();
  const wsHost = String(
    cfg.ws?.headers?.Host ||
      cfg.ws?.headers?.host ||
      cfg.xhttp?.host ||
      raw['ws-opts']?.headers?.Host ||
      raw['xhttp-opts']?.host ||
      ''
  ).toLowerCase();
  const extra = [
    cfg.cipher || '',
    cfg.security || (cfg.tls ? 'tls' : ''),
    cfg.flow || '',
    cfg.protocol || '',
    cfg.protocolParam || '',
    cfg.obfs || '',
    cfg.obfsParam || '',
    cfg.plugin || '',
    cfg.username && (cfg.password || cfg.privateKey) ? cfg.username : '',
    cfg.password && cfg.uuid ? cfg.password : '',
  ].join(':');
  const subId = node.subscriptionId || '';

  return `${subId}#${node.type.toLowerCase()}://${node.server.toLowerCase()}:${node.port}#${network}#${authKey}#${sni}#${wsHost}#${path}#${realityKey}#${shortId}#${extra}`;
}

// 每批单独分配名称。已用集合只增不减，跳过的编号不会再空出。
export function createNodeNameAllocator(usedNames: Set<string>) {
  const nextSuffix = new Map<string, number>();
  return (base: string): string => {
    let name = base;
    if (usedNames.has(base)) {
      let suffix = nextSuffix.get(base) ?? 2;
      // 原始名称也可能带编号，仍需核对全局占用情况。
      do {
        name = `${base} (${suffix++})`;
      } while (usedNames.has(name));
      nextSuffix.set(base, suffix);
    }
    usedNames.add(name);
    return name;
  };
}

/** 新导入的节点沿用旧版编号公式，相同输入产生相同的名称、顺序和 ID。 */
export function deduplicateNodes(nodes: ProxyNode[], existingNodes: ProxyNode[] = []): ProxyNode[] {
  return allocateNodes(nodes, existingNodes, 'import');
}

/** 订阅快照已有自己的节点 ID。跨来源合并只调整显示名，避免其他订阅改变链引用。 */
export function aggregateNodes(nodes: ProxyNode[], existingNodes: ProxyNode[] = []): ProxyNode[] {
  return allocateNodes(nodes, existingNodes, 'aggregate');
}

function allocateNodes(nodes: ProxyNode[], existingNodes: ProxyNode[], mode: 'import' | 'aggregate'): ProxyNode[] {
  const seenFingerprints = new Set<string>();
  const seenIds = new Set<string>();
  const seenNames = new Set<string>(RESERVED_PROXY_GROUP_NAMES);

  // 预装入已有节点的指纹、ID 与名称
  for (const n of existingNodes) {
    seenFingerprints.add(getNodeFingerprint(n));
    if (n.id) seenIds.add(n.id);
    seenNames.add(n.name);
  }

  const allocateName = createNodeNameAllocator(seenNames);
  const result: ProxyNode[] = [];

  for (const node of nodes) {
    const fp = getNodeFingerprint(node);
    if (seenFingerprints.has(fp)) {
      // 相同出站协议与密钥服务器的重复节点，直接跳过
      continue;
    }
    seenFingerprints.add(fp);

    const finalName = allocateName(node.name);
    let finalId = mode === 'import' && finalName !== node.name
      ? generateDeterministicNodeId(node.type, node.server, node.port, fp, finalName, node.subscriptionId)
      : node.id;
    if (!finalId || seenIds.has(finalId)) {
      finalId = generateDeterministicNodeId(node.type, node.server, node.port, fp, node.name, node.subscriptionId);
    }
    let idSalt = 2;
    while (seenIds.has(finalId)) {
      finalId = generateDeterministicNodeId(node.type, node.server, node.port, `${fp}#${idSalt++}`, node.name, node.subscriptionId);
    }
    seenIds.add(finalId);
    result.push({
      ...node,
      id: finalId,
      name: finalName,
    });
  }

  return result;
}

const LEGACY_SUFFIX_RE = / \(\d+\)$/;

// 指纹包含订阅归属。重复项标为歧义，两条迁移路径都不能猜测对应关系。
function uniqueByFingerprint(nodes: ProxyNode[]) {
  const index = new Map<string, ProxyNode | null>();
  for (const node of nodes) {
    const fp = getNodeFingerprint(node);
    index.set(fp, index.has(fp) ? null : node);
  }
  return index;
}

/**
 * 计算旧版（将显示编号写入 node.id）到新版稳定 ID 的严格 1:1 迁移映射。
 * 仅在同时满足以下条件时生成映射：
 * 1. 旧 ID 在新节点集中已不存在；
 * 2. 同订阅归属且同完整指纹在旧集与新集中各自恰好只有 1 条记录（双向唯一）；
 * 3. 旧 ID 精确等于旧版按带后缀名称生成的确定性 ID，避免误迁已删除或人工改动的引用。
 */
export function buildLegacyNodeIdMigration(
  previousNodes: ProxyNode[],
  nextNodes: ProxyNode[]
): Map<string, string> {
  const migration = new Map<string, string>();
  const nextIds = new Set(nextNodes.map(node => node.id));
  if (!previousNodes.some(node => node.id && !nextIds.has(node.id))) return migration;
  const nextByFp = uniqueByFingerprint(nextNodes);
  for (const [fp, oldNode] of uniqueByFingerprint(previousNodes)) {
    if (!oldNode?.id || nextIds.has(oldNode.id)) continue;
    const target = nextByFp.get(fp);
    if (!target?.id) continue;
    const legacyId = generateDeterministicNodeId(
      oldNode.type,
      oldNode.server,
      oldNode.port,
      fp,
      oldNode.name,
      oldNode.subscriptionId
    );
    const hadLegacySuffix = oldNode.name !== target.name || LEGACY_SUFFIX_RE.test(oldNode.name);
    if (oldNode.id === legacyId && hadLegacySuffix) {
      migration.set(oldNode.id, target.id);
    }
  }

  return migration;
}

// 同源刷新可能新增、移除或重排同名节点。只比较同一订阅的两份快照，
// 即使编号已在上一次刷新时消失，也要保留首次导入时分配的 ID。
export function retainSubscriptionIds(incoming: ProxyNode[], previous?: ProxyNode[]): ProxyNode[] {
  if (!previous?.length) return incoming;
  const occupied = new Set(incoming.map(node => node.id));
  if (!previous.some(node => node.id && !occupied.has(node.id))) return incoming;
  const byFingerprint = uniqueByFingerprint(previous);
  const replacements = new Map<ProxyNode, string>();
  for (const [fp, node] of uniqueByFingerprint(incoming)) {
    const old = byFingerprint.get(fp);
    if (!node || !old?.id || occupied.has(old.id)) continue;
    if (old.name.replace(LEGACY_SUFFIX_RE, '') !== node.name.replace(LEGACY_SUFFIX_RE, '')) continue;
    occupied.add(old.id);
    replacements.set(node, old.id);
  }
  if (!replacements.size) return incoming;
  return incoming.map(node => {
    const id = replacements.get(node);
    return id ? { ...node, id } : node;
  });
}

export function migrateProxyChainsNodeIds(
  chains: ProxyChain[] | undefined,
  migration: Map<string, string>
): { chains: ProxyChain[] | undefined; changed: boolean } {
  if (!Array.isArray(chains) || migration.size === 0) {
    return { chains, changed: false };
  }
  let changed = false;
  const nextChains = chains.map(chain => {
    if (!Array.isArray(chain.nodeIds)) return chain;
    let chainChanged = false;
    const nextNodeIds = chain.nodeIds.map(id => {
      const mapped = migration.get(id);
      if (mapped && mapped !== id) {
        chainChanged = true;
        return mapped;
      }
      return id;
    });
    if (!chainChanged) return chain;
    changed = true;
    return { ...chain, nodeIds: nextNodeIds };
  });
  return { chains: changed ? nextChains : chains, changed };
}
