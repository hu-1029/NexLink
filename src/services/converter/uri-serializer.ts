/**
 * 节点分享 URI 与 Mihomo YAML 序列化工具
 * 纯浏览器安全实现：仅使用 Web 标准 API 与 safeBase64Encode，可在渲染进程与主进程安全通用。
 */

import type {
  AnyTlsConfig,
  HttpProxyConfig,
  Hysteria2Config,
  HysteriaConfig,
  MieruConfig,
  ProxyNode,
  ShadowsocksConfig,
  ShadowsocksRConfig,
  SnellConfig,
  Socks5ProxyConfig,
  SshConfig,
  TrojanConfig,
  TuicConfig,
  VlessConfig,
  VmessConfig,
  WireGuardConfig,
} from '../../shared/types';
import { safeBase64Encode } from '../parser/base64';
import { proxyNodeToMihomo } from './mihomo-generator';

function toUrlSafeBase64NoPad(str: string): string {
  return safeBase64Encode(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function formatHostPort(server: string, port: number): string {
  const host = server.trim();
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function buildQuery(entries: Array<[string, string | number | boolean | undefined | null]>): string {
  const params = new URLSearchParams();
  for (const [k, v] of entries) {
    if (v === undefined || v === null || v === '') continue;
    params.set(k, String(v));
  }
  return params.toString();
}

function resolveStr(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') {
      return c.trim();
    }
  }
  return '';
}

function formatSsPluginQuery(plugin: string, pluginOpts?: string | Record<string, any>): string {
  if (!pluginOpts) return plugin;
  if (typeof pluginOpts === 'string') {
    return pluginOpts.trim() ? `${plugin};${pluginOpts.trim()}` : plugin;
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(pluginOpts)) {
    if (v === undefined || v === null || v === false) continue;
    const mappedKey = k === 'mode' && plugin.includes('obfs') ? 'obfs' : k === 'host' && plugin.includes('obfs') ? 'obfs-host' : k;
    if (v === true) {
      parts.push(mappedKey);
    } else {
      parts.push(`${mappedKey}=${String(v)}`);
    }
  }
  return parts.length > 0 ? `${plugin};${parts.join(';')}` : plugin;
}

export interface NodeShareUriOptions {
  /** 是否优先直接返回未编辑节点自带的 rawUri（默认为 true；编辑/测试 round-trip 时传 false） */
  preferRawUri?: boolean;
}

/**
 * 将 ProxyNode 序列化为标准协议分享 URI（支持全部 15 种协议，纯渲染进程安全）
 */
export function nodeToShareUri(node: ProxyNode, options?: NodeShareUriOptions): string {
  if (options?.preferRawUri !== false && typeof node.rawUri === 'string' && node.rawUri.trim()) {
    return node.rawUri.trim();
  }

  const server = (node.server || '').trim();
  const port = Number(node.port);
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`节点 "${node.name}" 服务器或端口无效，无法序列化分享链接`);
  }

  const name = (node.name || `${server}:${port}`).trim();
  const hash = `#${encodeURIComponent(name)}`;
  const hostPort = formatHostPort(server, port);
  const cfg = (node.protocolConfig || {}) as any;
  const raw = (node.rawConfig && typeof node.rawConfig === 'object' ? node.rawConfig : {}) as Record<string, any>;

  switch (node.type) {
    case 'vless': {
      const vless = cfg as VlessConfig;
      const uuid = resolveStr(vless.uuid, raw.uuid);
      if (!uuid) throw new Error(`VLESS 节点 "${name}" 缺少 uuid`);
      const network = vless.network || 'tcp';
      const security = vless.security || 'none';

      const queryEntries: Array<[string, string | number | boolean | undefined]> = [
        ['type', network],
        ['encryption', vless.encryption || 'none'],
        ['security', security],
        ['flow', vless.flow],
        ['sni', vless.sni],
        ['fp', vless.fingerprint],
        ['alpn', vless.alpn?.length ? vless.alpn.join(',') : undefined],
        ['allowInsecure', vless.skipCertVerify ? '1' : undefined],
      ];

      if (security === 'reality' && vless.reality?.publicKey) {
        queryEntries.push(['pbk', vless.reality.publicKey]);
        if (vless.reality.shortId !== undefined) queryEntries.push(['sid', vless.reality.shortId]);
        if (vless.reality.spiderX) queryEntries.push(['spx', vless.reality.spiderX]);
      }

      if (network === 'ws') {
        queryEntries.push(['path', vless.ws?.path || '/']);
        const wsHost = vless.ws?.headers?.Host || vless.ws?.headers?.host;
        if (wsHost) queryEntries.push(['host', wsHost]);
      } else if (network === 'grpc' && vless.grpc?.serviceName) {
        queryEntries.push(['serviceName', vless.grpc.serviceName]);
      } else if (network === 'h2') {
        queryEntries.push(['path', vless.h2?.path || '/']);
        if (vless.h2?.host?.length) queryEntries.push(['host', vless.h2.host.join(',')]);
      } else if (network === 'xhttp' || network === 'splithttp') {
        queryEntries.push(['path', vless.xhttp?.path || '/']);
        if (vless.xhttp?.host) queryEntries.push(['host', vless.xhttp.host]);
        if (vless.xhttp?.mode) queryEntries.push(['mode', vless.xhttp.mode]);
      }

      const qs = buildQuery(queryEntries);
      return `vless://${encodeURIComponent(uuid)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'vmess': {
      const vmess = cfg as VmessConfig;
      const uuid = resolveStr(vmess.uuid, raw.uuid);
      if (!uuid) throw new Error(`VMess 节点 "${name}" 缺少 uuid`);
      const network = vmess.network || 'tcp';
      const payload: Record<string, any> = {
        v: '2',
        ps: name,
        add: server,
        port: String(port),
        id: uuid,
        aid: String(vmess.alterId ?? 0),
        scy: vmess.cipher || 'auto',
        net: network,
        type: 'none',
        tls: vmess.security === 'tls' ? 'tls' : '',
      };

      if (vmess.sni) payload.sni = vmess.sni;
      if (vmess.alpn?.length) payload.alpn = vmess.alpn.join(',');
      if (vmess.fingerprint) payload.fp = vmess.fingerprint;
      if (vmess.skipCertVerify) payload.allowInsecure = '1';

      if (network === 'ws') {
        payload.path = vmess.ws?.path || '/';
        const wsHost = vmess.ws?.headers?.Host || vmess.ws?.headers?.host;
        if (wsHost) payload.host = wsHost;
      } else if (network === 'grpc') {
        if (vmess.grpc?.serviceName) payload.path = vmess.grpc.serviceName;
      } else if (network === 'h2') {
        payload.path = vmess.h2?.path || '/';
        if (vmess.h2?.host?.length) payload.host = vmess.h2.host.join(',');
      } else if (network === 'xhttp' || network === 'splithttp') {
        payload.path = vmess.xhttp?.path || '/xhttp';
        if (vmess.xhttp?.host) payload.host = vmess.xhttp.host;
        if (vmess.xhttp?.mode) payload.mode = vmess.xhttp.mode;
      }

      return `vmess://${safeBase64Encode(JSON.stringify(payload))}`;
    }

    case 'ss': {
      const ss = cfg as ShadowsocksConfig;
      const cipher = resolveStr(ss.cipher, raw.cipher) || 'aes-256-gcm';
      const password = resolveStr(ss.password, raw.password);
      if (!password && cipher !== 'none' && cipher !== 'plain') {
        throw new Error(`Shadowsocks 节点 "${name}" 缺少 password`);
      }
      const userInfo = toUrlSafeBase64NoPad(`${cipher}:${password}`);
      const pluginValue = ss.plugin ? formatSsPluginQuery(ss.plugin, ss.pluginOpts) : undefined;
      const qs = buildQuery([['plugin', pluginValue]]);
      return `ss://${userInfo}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'ssr': {
      const ssr = cfg as ShadowsocksRConfig;
      const cipher = resolveStr(ssr.cipher, raw.cipher) || 'aes-256-cfb';
      const password = resolveStr(ssr.password, raw.password);
      const protocol = resolveStr(ssr.protocol, raw.protocol) || 'origin';
      const obfs = resolveStr(ssr.obfs, raw.obfs) || 'plain';
      if (!password) throw new Error(`ShadowsocksR 节点 "${name}" 缺少 password`);

      const formattedServer = server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
      const mainPart = `${formattedServer}:${port}:${protocol}:${cipher}:${obfs}:${toUrlSafeBase64NoPad(password)}`;
      const ssrQueryPairs: string[] = [];
      if (ssr.obfsParam) ssrQueryPairs.push(`obfsparam=${toUrlSafeBase64NoPad(ssr.obfsParam)}`);
      if (ssr.protocolParam) ssrQueryPairs.push(`protoparam=${toUrlSafeBase64NoPad(ssr.protocolParam)}`);
      ssrQueryPairs.push(`remarks=${toUrlSafeBase64NoPad(name)}`);
      if (node.group) ssrQueryPairs.push(`group=${toUrlSafeBase64NoPad(node.group)}`);

      return `ssr://${toUrlSafeBase64NoPad(`${mainPart}/?${ssrQueryPairs.join('&')}`)}`;
    }

    case 'trojan': {
      const trojan = cfg as TrojanConfig;
      const password = resolveStr(trojan.password, raw.password);
      if (!password) throw new Error(`Trojan 节点 "${name}" 缺少 password`);
      const network = trojan.network || 'tcp';
      const queryEntries: Array<[string, string | number | boolean | undefined]> = [
        ['sni', trojan.sni],
        ['alpn', trojan.alpn?.length ? trojan.alpn.join(',') : undefined],
        ['fp', trojan.fingerprint],
        ['allowInsecure', trojan.skipCertVerify ? '1' : undefined],
        ['type', network],
      ];
      if (network === 'ws') {
        queryEntries.push(['path', trojan.ws?.path || '/']);
        const wsHost = trojan.ws?.headers?.Host || trojan.ws?.headers?.host;
        if (wsHost) queryEntries.push(['host', wsHost]);
      } else if (network === 'grpc' && trojan.grpc?.serviceName) {
        queryEntries.push(['serviceName', trojan.grpc.serviceName]);
      }
      const qs = buildQuery(queryEntries);
      return `trojan://${encodeURIComponent(password)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'hysteria': {
      const hy1 = cfg as HysteriaConfig;
      const qs = buildQuery([
        ['protocol', hy1.protocol || 'udp'],
        ['auth', resolveStr(hy1.auth, raw['auth-str'], raw.auth, raw.password) || undefined],
        ['upmbps', hy1.up !== undefined ? String(hy1.up) : undefined],
        ['downmbps', hy1.down !== undefined ? String(hy1.down) : undefined],
        ['obfs', hy1.obfs],
        ['peer', hy1.sni],
        ['alpn', hy1.alpn?.length ? hy1.alpn.join(',') : undefined],
        ['insecure', hy1.skipCertVerify ? '1' : undefined],
        ['mport', hy1.ports],
        ['fast-open', hy1.fastOpen ? '1' : undefined],
      ]);
      return `hysteria://${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'hysteria2': {
      const hy2 = cfg as Hysteria2Config;
      const auth = resolveStr(hy2.auth, (hy2 as any).password, raw.password);
      if (!auth) throw new Error(`Hysteria2 节点 "${name}" 缺少 auth/password`);
      const qs = buildQuery([
        ['sni', hy2.sni],
        ['alpn', hy2.alpn?.length ? hy2.alpn.join(',') : undefined],
        ['fp', hy2.fingerprint],
        ['insecure', hy2.skipCertVerify ? '1' : undefined],
        ['obfs', hy2.obfs],
        ['obfs-password', hy2.obfsPassword],
        ['up', hy2.up !== undefined ? String(hy2.up) : undefined],
        ['down', hy2.down !== undefined ? String(hy2.down) : undefined],
        ['mport', hy2.ports],
      ]);
      return `hysteria2://${encodeURIComponent(auth)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'tuic': {
      const tuic = cfg as TuicConfig;
      const uuid = resolveStr(tuic.uuid, raw.uuid);
      if (!uuid) throw new Error(`TUIC 节点 "${name}" 缺少 uuid`);
      const password = resolveStr(tuic.password, raw.password);
      const userInfo = password
        ? `${encodeURIComponent(uuid)}:${encodeURIComponent(password)}`
        : encodeURIComponent(uuid);
      const qs = buildQuery([
        ['congestion_control', tuic.congestionController || 'bbr'],
        ['udp_relay_mode', tuic.udpRelayMode || 'native'],
        ['sni', tuic.sni],
        ['alpn', tuic.alpn?.length ? tuic.alpn.join(',') : 'h3'],
        ['allow_insecure', tuic.skipCertVerify ? '1' : undefined],
        ['disable_sni', tuic.disableSni ? '1' : undefined],
        ['reduce_rtt', tuic.reduceRtt ? '1' : undefined],
        ['heartbeat_interval', tuic.heartbeatInterval],
      ]);
      return `tuic://${userInfo}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'wireguard': {
      const wg = cfg as WireGuardConfig;
      const privateKey = resolveStr(wg.privateKey, raw['private-key']);
      if (!privateKey) throw new Error(`WireGuard 节点 "${name}" 缺少 privateKey`);
      const addresses = [wg.ip, wg.ipv6].filter((v): v is string => Boolean(v && v.trim()));
      const publicKey = wg.publicKey || wg.peers?.[0]?.publicKey;
      const qs = buildQuery([
        ['publickey', publicKey],
        ['ip', addresses.length > 0 ? addresses.join(',') : '10.0.0.2/32'],
        ['presharedkey', wg.presharedKey],
        ['reserved', Array.isArray(wg.reserved) && wg.reserved.length === 3 ? wg.reserved.join(',') : undefined],
        ['mtu', wg.mtu],
      ]);
      return `wireguard://${encodeURIComponent(privateKey)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'anytls': {
      const anytls = cfg as AnyTlsConfig;
      const password = resolveStr(anytls.password, raw.password);
      if (!password) throw new Error(`AnyTLS 节点 "${name}" 缺少 password`);
      const qs = buildQuery([
        ['sni', anytls.sni],
        ['alpn', anytls.alpn?.length ? anytls.alpn.join(',') : undefined],
        ['fp', anytls.fingerprint],
        ['insecure', anytls.skipCertVerify ? '1' : undefined],
        ['idle_session_check_interval', anytls.idleSessionCheckInterval],
        ['idle_session_timeout', anytls.idleSessionTimeout],
        ['min_idle_session', anytls.minIdleSession],
      ]);
      return `anytls://${encodeURIComponent(password)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'snell': {
      const snell = cfg as SnellConfig;
      const psk = resolveStr(snell.psk, raw.psk);
      if (!psk) throw new Error(`Snell 节点 "${name}" 缺少 psk`);
      const qs = buildQuery([
        ['version', snell.version || 4],
        ['obfs', snell.obfs],
        ['obfs-host', snell.obfsHost],
      ]);
      return `snell://${encodeURIComponent(psk)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'ssh': {
      const ssh = cfg as SshConfig;
      const username = resolveStr(ssh.username, raw.username);
      if (!username) throw new Error(`SSH 节点 "${name}" 缺少 username`);
      const password = resolveStr(ssh.password, raw.password);
      const userInfo = password
        ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}`
        : encodeURIComponent(username);
      const qs = buildQuery([
        ['private-key', ssh.privateKey],
        ['private-key-passphrase', ssh.privateKeyPassphrase],
        ['host-key', ssh.hostKey?.length ? ssh.hostKey.join(',') : undefined],
      ]);
      return `ssh://${userInfo}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'mieru': {
      const mieru = cfg as MieruConfig;
      const username = resolveStr(mieru.username, raw.username);
      const password = resolveStr(mieru.password, raw.password);
      if (!username || !password) throw new Error(`Mieru 节点 "${name}" 缺少 username 或 password`);
      const qs = buildQuery([
        ['transport', mieru.transport || 'TCP'],
        ['multiplexing', mieru.multiplexing || 'MULTIPLEXING_LOW'],
        ['port-range', mieru.portRange],
      ]);
      return `mieru://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'socks5': {
      const socks = cfg as Socks5ProxyConfig;
      const username = resolveStr(socks.username, raw.username);
      const password = resolveStr(socks.password, raw.password);
      const scheme = socks.tls ? 'socks5+tls' : 'socks5';
      const userInfo = username
        ? password
          ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
          : `${encodeURIComponent(username)}@`
        : '';
      const qs = buildQuery([['insecure', socks.skipCertVerify ? '1' : undefined]]);
      return `${scheme}://${userInfo}${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    case 'http': {
      const http = cfg as HttpProxyConfig;
      const username = resolveStr(http.username, raw.username);
      const password = resolveStr(http.password, raw.password);
      const scheme = http.tls ? 'https' : 'http';
      const userInfo = username
        ? password
          ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
          : `${encodeURIComponent(username)}@`
        : '';
      const qs = buildQuery([
        ['sni', http.sni],
        ['insecure', http.skipCertVerify ? '1' : undefined],
      ]);
      return `${scheme}://${userInfo}${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    default:
      throw new Error(`不支持导出分享链接的协议类型: ${String(node.type)}`);
  }
}

/**
 * 批量导出多条分享链接（每行一条，跳过无法序列化的节点）
 */
export function nodesToShareUris(nodes: ProxyNode[], options?: NodeShareUriOptions): string {
  const lines: string[] = [];
  for (const node of nodes) {
    try {
      lines.push(nodeToShareUri(node, options));
    } catch {
      // 跳过字段缺失的无效节点
    }
  }
  return lines.join('\n');
}

function formatYamlKey(key: string): string {
  return /^[a-zA-Z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const str = String(value);
  if (
    str === '' ||
    /^\s|\s$/.test(str) ||
    /^(true|false|yes|no|on|off|null|~)$/i.test(str) ||
    /^-?\d+(\.\d+)?$/.test(str) ||
    /[:#{}[\],&*!|>'"%@`\r\n]/.test(str) ||
    str.startsWith('- ') ||
    str.startsWith('? ')
  ) {
    return JSON.stringify(str);
  }
  return str;
}

function serializeYamlLines(value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
          continue;
        }
        const [firstKey, firstVal] = entries[0];
        if (firstVal !== null && typeof firstVal === 'object') {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}:`);
          lines.push(...serializeYamlLines(firstVal, indent + 4));
        } else {
          lines.push(`${pad}- ${formatYamlKey(firstKey)}: ${formatYamlScalar(firstVal)}`);
        }
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i];
          if (v !== null && typeof v === 'object') {
            lines.push(`${pad}  ${formatYamlKey(k)}:`);
            lines.push(...serializeYamlLines(v, indent + 4));
          } else {
            lines.push(`${pad}  ${formatYamlKey(k)}: ${formatYamlScalar(v)}`);
          }
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return [`${pad}{}`];
    const lines: string[] = [];
    for (const [k, v] of entries) {
      if (v !== null && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) {
          lines.push(`${pad}${formatYamlKey(k)}: []`);
        } else if (!Array.isArray(v) && Object.keys(v).length === 0) {
          lines.push(`${pad}${formatYamlKey(k)}: {}`);
        } else {
          lines.push(`${pad}${formatYamlKey(k)}:`);
          lines.push(...serializeYamlLines(v, indent + 2));
        }
      } else {
        lines.push(`${pad}${formatYamlKey(k)}: ${formatYamlScalar(v)}`);
      }
    }
    return lines;
  }

  return [`${pad}${formatYamlScalar(value)}`];
}

/**
 * 将单个 ProxyNode 序列化为可直接导入 Mihomo/Clash 的 YAML 片段
 */
export function nodeToMihomoYaml(node: ProxyNode): string {
  const mihomoProxy = proxyNodeToMihomo(node);
  return `proxies:\n${serializeYamlLines([mihomoProxy], 2).join('\n')}`;
}

/**
 * 将多个 ProxyNode 批量序列化为 Mihomo/Clash YAML
 */
export function nodesToMihomoYaml(nodes: ProxyNode[]): string {
  const proxies: Record<string, any>[] = [];
  for (const node of nodes) {
    try {
      proxies.push(proxyNodeToMihomo(node));
    } catch {
      // 跳过缺少必要凭证的无效节点
    }
  }
  if (proxies.length === 0) {
    return 'proxies: []';
  }
  return `proxies:\n${serializeYamlLines(proxies, 2).join('\n')}`;
}
