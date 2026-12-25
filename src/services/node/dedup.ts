/**
 * 节点智能去重与命名冲突处理
 */

import type { ProxyNode } from '../../shared/types';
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

/**
 * 智能去重节点数组，并在同名节点间添加递增编号后缀
 */
export function deduplicateNodes(nodes: ProxyNode[], existingNodes: ProxyNode[] = []): ProxyNode[] {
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
    // 显示编号会随其他订阅增删改名变化，节点 ID 必须与显示编号解耦，仅在缺失或真实 ID 冲突时按稳定指纹分配
    let finalId = node.id;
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
