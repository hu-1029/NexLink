/**
 * 多协议 URI 真实解析引擎
 * 完整支持：VMess、VLESS (Reality/Vision/WebSocket/gRPC/H2/XHTTP)、Shadowsocks (SIP002/2022/Plugins)、
 * ShadowsocksR (SSR)、Trojan、Hysteria (v1)、Hysteria2 (Hy2)、TUIC (v5)、WireGuard (WARP)、
 * AnyTLS、Snell、SSH、Mieru、SOCKS5 (含 TLS)、HTTP / HTTPS 代理
 * 针对 Cloudflare Workers / EdgeTunnel / v2rayN / Shadowrocket 产生的多种异构 Authority (Base64/none:uuid) 及别名参数深度优化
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
import { safeBase64Decode } from './base64';
import { detectCountry } from './country';
import { generateDeterministicNodeId, isValidPort, isValidServer } from '../node/node-utils';

/**
 * 安全解码 URI 编码字符串（中文、特殊符号等）
 */
function safeDecode(str: string): string {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

interface ParsedUriParts {
  userInfo: string;
  server: string;
  port: number;
  hash: string;
  params: URLSearchParams;
}

function parseHostAndPort(
  rawHostPort: string,
  defaultPort?: number
): { server: string; port: number } {
  const hostPort = rawHostPort.trim();
  let server = '';
  let port = defaultPort ?? 0;

  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    if (closeBracket === -1) {
      throw new Error(`IPv6 地址缺少闭合括号 ]: "${hostPort}"`);
    }
    server = hostPort.slice(1, closeBracket).trim();
    const rest = hostPort.slice(closeBracket + 1).trim();
    if (!rest) {
      if (defaultPort === undefined) {
        throw new Error(`链接缺少端口号: "${hostPort}"`);
      }
      port = defaultPort;
    } else if (rest.startsWith(':')) {
      const portStr = rest.slice(1).trim();
      if (!/^\d+$/.test(portStr)) {
        throw new Error(`端口号非法: ${portStr}`);
      }
      port = Number(portStr);
    } else {
      throw new Error(`主机端口格式非法: "${hostPort}"`);
    }
  } else {
    const colonCount = (hostPort.match(/:/g) || []).length;
    if (colonCount > 1) {
      throw new Error(`IPv6 主机地址必须使用方括号包裹，例如 [::1]:port: "${hostPort}"`);
    }
    if (colonCount === 1) {
      const colonIdx = hostPort.indexOf(':');
      server = hostPort.slice(0, colonIdx).trim();
      const portStr = hostPort.slice(colonIdx + 1).trim();
      if (!/^\d+$/.test(portStr)) {
        throw new Error(`端口号非法: ${portStr}`);
      }
      port = Number(portStr);
    } else {
      server = hostPort;
      if (defaultPort === undefined) {
        throw new Error(`链接缺少端口号: "${hostPort}"`);
      }
      port = defaultPort;
    }
  }

  return { server, port };
}

/**
 * 弹性 URI 拆解器
 * 兼容标准 URL、未转义字符、纯 Base64 Authority、复合 Base64 全链接
 */
function parseFlexibleUri(
  rawUri: string,
  scheme: string,
  defaultPort: number = 443
): ParsedUriParts {
  let uri = rawUri.trim();
  const prefix = `${scheme}://`;
  if (uri.toLowerCase().startsWith(prefix)) {
    uri = uri.slice(prefix.length).trim();
  }

  // 1. 若整体为无 ? # @ 的 Base64 编码，先尝试整体解密
  if (!uri.includes('?') && !uri.includes('#') && !uri.includes('@')) {
    try {
      const decoded = safeBase64Decode(uri);
      if (decoded.includes('@')) {
        uri = decoded.toLowerCase().startsWith(prefix)
          ? decoded.slice(prefix.length).trim()
          : decoded.trim();
      }
    } catch {
      // 保持原始
    }
  }

  // 2. 剥离 #hash (Node Name 碎片)
  let hash = '';
  const hashIdx = uri.indexOf('#');
  if (hashIdx !== -1) {
    hash = uri.slice(hashIdx + 1);
    uri = uri.slice(0, hashIdx);
  }

  // 3. 剥离 ?query (URL 参数)
  let query = '';
  const qIdx = uri.indexOf('?');
  if (qIdx !== -1) {
    query = uri.slice(qIdx + 1);
    uri = uri.slice(0, qIdx);
  }

  // 4. 解析 authority (用户凭证 @ 目标地址)
  let authority = uri;
  if (!authority.includes('@')) {
    // 针对 authority 整体 Base64 编码的情况 (如 vless://base64(none:uuid@ip:port)?...)
    try {
      const decodedAuth = safeBase64Decode(authority);
      if (decodedAuth.includes('@')) {
        authority = decodedAuth;
      }
    } catch {
      // 无法解码
    }
  }

  if (!authority.includes('@')) {
    throw new Error(`${scheme.toUpperCase()} 链接缺少 @ 用户凭证与地址分隔符`);
  }

  const atIdx = authority.lastIndexOf('@');
  const userInfo = authority.slice(0, atIdx).trim();
  const rawHostPort = authority.slice(atIdx + 1).trim();
  const pathSlashIdx = rawHostPort.indexOf('/');
  const hostPort = pathSlashIdx !== -1 ? rawHostPort.slice(0, pathSlashIdx).trim() : rawHostPort;

  // 5. 提取 server 与 port (支持 IPv6 [::1]:port)
  const { server, port } = parseHostAndPort(hostPort, defaultPort);

  if (!isValidPort(port)) {
    throw new Error(`端口号非法 (必须为 1-65535 的有效整数): ${port}`);
  }
  if (!isValidServer(server)) {
    throw new Error(`服务器地址非法: "${server}"`);
  }

  const params = new URLSearchParams(query);
  return { userInfo, server, port, hash, params };
}

function parseBooleanParam(val: string | null | undefined): boolean {
  if (!val) return false;
  const lower = val.trim().toLowerCase();
  return lower === '1' || lower === 'true' || lower === 'yes';
}

function parseBandwidthParam(val: string | null | undefined): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return `${trimmed} Mbps`;
  }
  return trimmed;
}

/**
 * 弹性 URI 拆解器（允许省略 userInfo@，适用于 hysteria / socks5 / http 等可选认证协议）
 */
function parseFlexibleUriOptionalAuth(
  rawUri: string,
  scheme: string,
  defaultPort: number
): ParsedUriParts {
  let uri = rawUri.trim();
  const prefix = `${scheme}://`;
  if (uri.toLowerCase().startsWith(prefix.toLowerCase())) {
    uri = uri.slice(prefix.length).trim();
  }

  // 1. 剥离 #hash
  let hash = '';
  const hashIdx = uri.indexOf('#');
  if (hashIdx !== -1) {
    hash = uri.slice(hashIdx + 1);
    uri = uri.slice(0, hashIdx);
  }

  // 2. 剥离 ?query
  let query = '';
  const qIdx = uri.indexOf('?');
  if (qIdx !== -1) {
    query = uri.slice(qIdx + 1);
    uri = uri.slice(0, qIdx);
  }

  // 3. 若整体不含 @ 与 : 且不含 /，尝试整体 Base64 解码 (例如 Shadowrocket socks://base64(user:pass@host:port)#name)
  let authority = uri;
  if (!authority.includes('@') && !authority.includes(':') && !authority.includes('/')) {
    try {
      const decoded = safeBase64Decode(authority);
      if (decoded.includes('@') || decoded.includes(':')) {
        authority = decoded.toLowerCase().startsWith(prefix.toLowerCase())
          ? decoded.slice(prefix.length).trim()
          : decoded.trim();
      }
    } catch {
      // 保持原始
    }
  }

  let userInfo = '';
  let rawHostPort = authority;
  if (authority.includes('@')) {
    const atIdx = authority.lastIndexOf('@');
    userInfo = authority.slice(0, atIdx).trim();
    rawHostPort = authority.slice(atIdx + 1).trim();
  }

  const pathSlashIdx = rawHostPort.indexOf('/');
  const hostPort = pathSlashIdx !== -1 ? rawHostPort.slice(0, pathSlashIdx).trim() : rawHostPort;

  const { server, port } = parseHostAndPort(hostPort, defaultPort);
  if (!isValidPort(port)) {
    throw new Error(`端口号非法 (必须为 1-65535 的有效整数): ${port}`);
  }
  if (!isValidServer(server)) {
    throw new Error(`服务器地址非法: "${server}"`);
  }

  const params = new URLSearchParams(query);
  return { userInfo, server, port, hash, params };
}

/**
 * 解析 userInfo 中的 username:password（兼容明文、URL编码、以及 Base64 编码的 user:pass）
 */
function parseUserPass(rawUserInfo: string): { username?: string; password?: string } {
  const trimmed = rawUserInfo.trim();
  if (!trimmed) return {};

  let decoded = safeDecode(trimmed);
  if (!decoded.includes(':')) {
    try {
      const b64 = safeBase64Decode(trimmed);
      if (b64 && b64.includes(':') && !b64.includes('\uFFFD')) {
        decoded = b64;
      }
    } catch {
      // 保持原始
    }
  }

  const colonIdx = decoded.indexOf(':');
  if (colonIdx !== -1) {
    const username = decoded.slice(0, colonIdx);
    const password = decoded.slice(colonIdx + 1);
    return {
      username: username || undefined,
      password: password || undefined,
    };
  }

  return { username: decoded || undefined };
}

/**
 * 提取节点展示名称 (优先级: Hash > remarks > name > ps > description > server:port)
 */
function extractNodeName(
  hash: string,
  params: URLSearchParams,
  server: string,
  port: number
): string {
  if (hash) {
    return safeDecode(hash);
  }
  const queryName =
    params.get('remarks') ||
    params.get('name') ||
    params.get('ps') ||
    params.get('description');
  if (queryName) {
    return safeDecode(queryName);
  }
  return `${server}:${port}`;
}

/**
 * 解析 VMess 节点链接
 * 支持官方标准 v2rayN JSON Base64 格式及 Query String 格式
 */
export function parseVmess(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const content = uri.slice('vmess://'.length).trim();

  // 1. 标准 v2rayN JSON Base64 格式
  try {
    const jsonStr = safeBase64Decode(content);
    if (jsonStr.startsWith('{') && jsonStr.endsWith('}')) {
      const data = JSON.parse(jsonStr);

      const server = String(data.add || '').trim();
      const port = Number(data.port) || 443;
      const uuid = String(data.id || '').trim();
      const name = String(data.ps || data.remarks || data.name || `${server}:${port}`).trim();

      if (!server || !uuid) {
        throw new Error('VMess JSON 缺失必须的 server(add) 或 uuid(id) 参数');
      }

      if (!isValidPort(port)) {
        throw new Error(`VMess 端口号非法: ${data.port}`);
      }
      if (!isValidServer(server)) {
        throw new Error(`VMess 服务器地址非法: ${server}`);
      }

      const net = (data.net || 'tcp').toLowerCase();
      const tls = (data.tls || 'none').toLowerCase();
      const country = detectCountry(name, server);
      const normalizedNet = ['ws', 'grpc', 'h2', 'tcp', 'xhttp', 'splithttp'].includes(net)
        ? (net === 'splithttp' ? 'xhttp' : (net as VmessConfig['network']))
        : 'tcp';

      const vmessConfig: VmessConfig = {
        uuid,
        alterId: Number(data.aid) || 0,
        cipher: data.scy || 'auto',
        network: normalizedNet,
        security: tls === 'tls' ? 'tls' : 'none',
        sni: data.sni || data.peer || data.host || undefined,
        alpn: data.alpn ? String(data.alpn).split(',').map((s: string) => s.trim()).filter(Boolean) : undefined,
        fingerprint: data.fp || data.fingerprint || undefined,
        skipCertVerify:
          parseBooleanParam(String(data['skip-cert-verify'] ?? data.allowInsecure ?? data.insecure ?? '')) || undefined,
        ws:
          normalizedNet === 'ws'
            ? {
                path: data.path || '/',
                headers: data.host ? { Host: data.host } : undefined,
              }
            : undefined,
        grpc:
          normalizedNet === 'grpc'
            ? {
                serviceName: data.path || data.serviceName || undefined,
              }
            : undefined,
        h2:
          normalizedNet === 'h2'
            ? {
                path: data.path || '/',
                host: data.host ? String(data.host).split(',').map((s: string) => s.trim()).filter(Boolean) : undefined,
              }
            : undefined,
        xhttp:
          normalizedNet === 'xhttp'
            ? {
                path: data.path || '/xhttp',
                host: data.host || undefined,
                mode: data.mode || 'auto',
              }
            : undefined,
      };

      return {
        id: generateDeterministicNodeId('vmess', server, port, uuid, name, subscriptionId),
        name,
        type: 'vmess',
        server,
        port,
        delay: undefined, // 严禁伪造测试延时
        isAlive: false,
        country: country.country,
        countryCode: country.countryCode,
        protocolConfig: vmessConfig,
        rawUri,
        subscriptionId: subscriptionId || undefined,
      };
    }
  } catch (err: any) {
    if (!err.message?.includes('VMess JSON')) {
      // 若不是 JSON 结构，继续尝试解析兼容 Query String 格式
    } else {
      throw err;
    }
  }

  // 2. 兼容 Query 形式的 VMess (vmess://uuid@server:port?remarks=... 或 Shadowrocket vmess://base64(cipher:uuid@server:port)?obfs=websocket&...)
  try {
    const { userInfo, server, port, hash, params } = parseFlexibleUri(uri, 'vmess', 443);

    // 兼容 userInfo 为 "cipher:uuid" (例如 Shadowrocket "auto:<uuid>") 或纯 uuid
    let uuid = userInfo;
    let parsedCipher = params.get('cipher') || params.get('scy') || 'auto';
    if (userInfo.includes(':')) {
      const parts = userInfo.split(':');
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const uuidPart = parts.find((p) => uuidRegex.test(p));
      if (uuidPart) {
        uuid = uuidPart;
        const idx = parts.indexOf(uuidPart);
        if (idx > 0 && parts[0]) {
          parsedCipher = parts[0];
        }
      } else if (parts[0] && parts[1]) {
        parsedCipher = parts[0];
        uuid = parts.slice(1).join(':');
      }
    }

    const name = extractNodeName(hash, params, server, port);
    const country = detectCountry(name, server);

    // 兼容 type / net / network / obfs (Shadowrocket 使用 obfs=websocket / obfsParam=...)
    const rawNet = (
      params.get('type') ||
      params.get('net') ||
      params.get('network') ||
      params.get('obfs') ||
      ''
    ).toLowerCase();
    let net: 'ws' | 'grpc' | 'h2' | 'tcp' | 'xhttp' | 'splithttp' = 'tcp';
    if (rawNet === 'websocket' || rawNet === 'ws') {
      net = 'ws';
    } else if (rawNet === 'grpc') {
      net = 'grpc';
    } else if (rawNet === 'h2' || rawNet === 'http') {
      net = 'h2';
    } else if (rawNet === 'xhttp' || rawNet === 'splithttp') {
      net = 'xhttp';
    } else if (!rawNet && params.has('path')) {
      net = 'ws';
    }

    const tlsParam = (params.get('tls') || '').toLowerCase();
    const securityParam = (params.get('security') || '').toLowerCase();
    const isTls =
      securityParam === 'tls' || tlsParam === '1' || tlsParam === 'true' || tlsParam === 'tls';

    // Shadowrocket 可能把 WS Host 放在 obfsParam (纯域名或 JSON {"Host":"..."})
    let wsHost = params.get('host') || undefined;
    const obfsParam = params.get('obfsParam');
    if (!wsHost && obfsParam) {
      const trimmed = obfsParam.trim();
      if (trimmed.startsWith('{')) {
        try {
          const parsedObfs = JSON.parse(trimmed);
          wsHost = parsedObfs.Host || parsedObfs.host || undefined;
        } catch {
          // 忽略非合法 JSON
        }
      } else {
        wsHost = trimmed;
      }
    }

    const rawWsPath = params.get('path') || '/';
    const wsPath = rawWsPath.startsWith('/') ? rawWsPath : `/${rawWsPath}`;
    const sni = params.get('sni') || params.get('peer') || wsHost || undefined;
    const alterIdRaw = params.get('alterId') || params.get('aid');
    const alterId = alterIdRaw !== null && !isNaN(Number(alterIdRaw)) ? Number(alterIdRaw) : 0;
    const fingerprint =
      params.get('fp') || params.get('fingerprint') || params.get('client-fingerprint') || undefined;
    const allowInsecure =
      params.get('allowInsecure') === '1' ||
      params.get('allowInsecure') === 'true' ||
      params.get('insecure') === '1';

    return {
      id: generateDeterministicNodeId('vmess', server, port, uuid, name, subscriptionId),
      name,
      type: 'vmess',
      server,
      port,
      delay: undefined,
      isAlive: false,
      country: country.country,
      countryCode: country.countryCode,
      protocolConfig: {
        uuid,
        alterId,
        cipher: parsedCipher,
        network: net,
        security: isTls ? 'tls' : 'none',
        sni,
        fingerprint,
        skipCertVerify: allowInsecure || undefined,
        ws:
          net === 'ws'
            ? {
                path: wsPath,
                headers: wsHost ? { Host: wsHost } : undefined,
              }
            : undefined,
        grpc:
          net === 'grpc'
            ? {
                serviceName: params.get('serviceName') || params.get('path') || undefined,
              }
            : undefined,
        h2:
          net === 'h2'
            ? {
                path: wsPath,
                host: wsHost ? wsHost.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
              }
            : undefined,
        xhttp:
          net === 'xhttp'
            ? {
                path: params.get('path') || '/xhttp',
                host: wsHost,
                mode: params.get('mode') || 'auto',
              }
            : undefined,
      },
      rawUri,
      subscriptionId: subscriptionId || undefined,
    };
  } catch {
    throw new Error(`无法识别的 VMess 格式: ${uri.substring(0, 30)}...`);
  }
}

/**
 * 解析 VLESS 节点链接
 * 支持 XTLS-Reality, Flow(Vision), WebSocket, gRPC, TLS
 * 兼容纯明文、Base64 复合 Authority (none:uuid@host:port)、别名参数 (remarks/peer/fingerprint/xtls)
 */
export function parseVless(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(
    rawUri,
    'vless',
    443
  );

  // 提取 UUID：可能为直接 uuid，或者前缀 encryption:uuid (如 none:uuid / auto:uuid)
  let uuid = userInfo;
  if (userInfo.includes(':')) {
    const parts = userInfo.split(':');
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const match = parts.find((p) => uuidRegex.test(p));
    if (match) {
      uuid = match;
    } else {
      uuid = parts[1] || parts[0];
    }
  }

  if (!uuid || !server) {
    throw new Error('VLESS 链接缺少 UUID 或服务器地址');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  // Reality 密钥
  const pbk =
    params.get('pbk') ||
    params.get('publicKey') ||
    params.get('public-key') ||
    undefined;
  const sid =
    params.get('sid') ||
    params.get('shortId') ||
    params.get('short-id') ||
    undefined;
  const spx =
    params.get('spx') ||
    params.get('spiderX') ||
    params.get('spider-x') ||
    params.get('spider') ||
    '/';

  // 安全模式判断 (pbk 优先推导为 reality)
  let security: 'none' | 'tls' | 'reality' = 'none';
  if (pbk) {
    security = 'reality';
  } else if (params.get('security')) {
    const s = params.get('security')!.toLowerCase();
    if (s === 'reality') security = 'reality';
    else if (s === 'tls') security = 'tls';
    else security = 'none';
  } else if (
    params.get('tls') === '1' ||
    params.get('tls') === 'true' ||
    params.get('tls') === 'tls'
  ) {
    security = 'tls';
  }

  // 流控 Flow (兼容 xtls=2 为 vision / xtls=1 为 direct / flow=...)
  let flow = params.get('flow') || undefined;
  if (!flow) {
    const xtls = params.get('xtls');
    if (xtls === '2') {
      flow = 'xtls-rprx-vision';
    } else if (xtls === '1') {
      flow = 'xtls-rprx-direct';
    }
  }
  if (flow === 'none' || flow === '') {
    flow = undefined;
  }

  // 传输网络类型 (type / net / network / 智能嗅探)
  let type = (
    params.get('type') ||
    params.get('net') ||
    params.get('network') ||
    ''
  ).toLowerCase() as 'tcp' | 'ws' | 'grpc' | 'h2' | 'xhttp' | 'splithttp';

  if (!type || !['tcp', 'ws', 'grpc', 'h2', 'xhttp', 'splithttp'].includes(type)) {
    if (params.has('path') || params.has('ws')) {
      type = 'ws';
    } else if (params.has('serviceName') || params.has('grpc')) {
      type = 'grpc';
    } else {
      type = 'tcp';
    }
  }

  // SNI / Peer / ServerName
  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    params.get('host') ||
    undefined;

  // 客户端指纹 Fingerprint
  const fp =
    params.get('fp') ||
    params.get('fingerprint') ||
    params.get('client-fingerprint') ||
    undefined;

  // ALPN
  const alpn = params.get('alpn')
    ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  // 传输层配置
  const path = params.get('path') || undefined;
  const host =
    params.get('host') ||
    params.get('sni') ||
    params.get('peer') ||
    undefined;
  const serviceName =
    params.get('serviceName') || params.get('path') || undefined;
  const encryption = params.get('encryption') || undefined;
  const xhttpMode = params.get('mode') || undefined;
  const skipCertVerify =
    ['1', 'true'].includes((params.get('allowInsecure') || '').toLowerCase()) ||
    ['1', 'true'].includes((params.get('insecure') || '').toLowerCase());

  const vlessConfig: VlessConfig = {
    uuid,
    flow,
    encryption: encryption && encryption !== 'none' ? encryption : undefined,
    network: type,
    security,
    sni,
    alpn,
    fingerprint: fp,
    skipCertVerify,
    reality:
      security === 'reality' && pbk
        ? {
            publicKey: pbk,
            shortId: sid,
            spiderX: spx,
          }
        : undefined,
    ws:
      type === 'ws'
        ? {
            path: path || '/',
            headers: host ? { Host: host } : undefined,
          }
        : undefined,
    grpc:
      type === 'grpc'
        ? {
            serviceName: serviceName || undefined,
          }
        : undefined,
    h2:
      type === 'h2'
        ? {
            path: path || '/',
            host: host ? host.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
          }
        : undefined,
    xhttp:
      type === 'xhttp' || type === 'splithttp'
        ? {
            path: path || '/',
            host: params.get('host') || undefined,
            mode: xhttpMode || 'auto',
          }
        : undefined,
  };

  return {
    id: generateDeterministicNodeId('vless', server, port, uuid, name, subscriptionId),
    name,
    type: 'vless',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: vlessConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Shadowsocks 节点链接
 * 支持 SIP002 (ss://base64(method:password)@server:port#tag)
 * 支持 SIP002 完整加密 (ss://base64(method:password@server:port)#tag)
 * 支持 SIP003 插件 (v2ray-plugin, obfs)
 * 支持 Shadowsocks 2022 现代密码套件
 */
export function parseShadowsocks(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  let name = '';
  let mainPart = uri.slice('ss://'.length);

  // 提取 #tag 节点名称
  const hashIdx = mainPart.indexOf('#');
  if (hashIdx !== -1) {
    name = safeDecode(mainPart.slice(hashIdx + 1));
    mainPart = mainPart.slice(0, hashIdx);
  }

  let cipher = '';
  let password = '';
  let server = '';
  let port = 0;
  let plugin = '';
  let pluginOpts = '';
  let queryParams: URLSearchParams | null = null;

  // 格式 1：SIP002 标准形式 ss://BASE64(method:password)@server:port/?plugin=...
  if (mainPart.includes('@')) {
    const atIdx = mainPart.lastIndexOf('@');
    const userinfoRaw = mainPart.slice(0, atIdx);
    const hostAndQuery = mainPart.slice(atIdx + 1);

    // 解码 userinfo: 优先识别明文/URL编码的 method:password (含 SS-2022)，再尝试 Base64 解码
    const decodedRaw = safeDecode(userinfoRaw);
    let userinfo = decodedRaw;
    if (!decodedRaw.includes(':')) {
      try {
        userinfo = safeBase64Decode(userinfoRaw);
      } catch {
        userinfo = decodedRaw;
      }
    }

    const colonIdx = userinfo.indexOf(':');
    if (colonIdx === -1) {
      throw new Error('Shadowsocks 用户信息解析失败，缺少冒号分隔');
    }
    cipher = userinfo.slice(0, colonIdx);
    password = userinfo.slice(colonIdx + 1);

    // 解析 server:port 与 query：必须先拆分 ? 查询串，再剥离主体中的 / 路径，防止 plugin=...;path=/ws 被提前截断
    const qIdx = hostAndQuery.indexOf('?');
    const beforeQuery = qIdx !== -1 ? hostAndQuery.slice(0, qIdx) : hostAndQuery;
    const queryStr = qIdx !== -1 ? hostAndQuery.slice(qIdx + 1) : '';
    const slashIdx = beforeQuery.indexOf('/');
    const hostPortStr = (slashIdx !== -1 ? beforeQuery.slice(0, slashIdx) : beforeQuery).trim();

    if (queryStr) {
      queryParams = new URLSearchParams(queryStr);
    }

    const parsedHostPort = parseHostAndPort(hostPortStr);
    server = parsedHostPort.server;
    port = parsedHostPort.port;

    // 解析 plugin 参数
    if (queryParams) {
      const pluginParam = queryParams.get('plugin');
      if (pluginParam) {
        const semiIdx = pluginParam.indexOf(';');
        if (semiIdx !== -1) {
          plugin = pluginParam.slice(0, semiIdx);
          pluginOpts = pluginParam.slice(semiIdx + 1);
        } else {
          plugin = pluginParam;
        }
      }
    }
  } else {
    // 格式 2：传统全段 Base64 形式 ss://BASE64(method:password@server:port)
    const decoded = safeBase64Decode(mainPart);
    const atIdx = decoded.lastIndexOf('@');
    if (atIdx === -1) {
      throw new Error('Shadowsocks 传统链接缺少 @ 分隔符');
    }
    const userinfo = decoded.slice(0, atIdx);
    const hostPort = decoded.slice(atIdx + 1);

    const colon1 = userinfo.indexOf(':');
    if (colon1 === -1) {
      throw new Error('Shadowsocks 传统链接用户信息缺少冒号分隔');
    }
    cipher = userinfo.slice(0, colon1);
    password = userinfo.slice(colon1 + 1);

    const parsedHostPort = parseHostAndPort(hostPort, 8388);
    server = parsedHostPort.server;
    port = parsedHostPort.port;
  }

  if (!server || !cipher || !isValidServer(server) || !isValidPort(port)) {
    throw new Error('Shadowsocks 参数不完整或非法 (server, port 或 cipher)');
  }

  if (!name && queryParams) {
    const qName =
      queryParams.get('remarks') ||
      queryParams.get('name') ||
      queryParams.get('ps');
    if (qName) name = safeDecode(qName);
  }
  name = name || `${server}:${port}`;
  const country = detectCountry(name, server);

  const ssConfig: ShadowsocksConfig = {
    cipher,
    password,
    plugin: plugin || undefined,
    pluginOpts: pluginOpts || undefined,
  };

  return {
    id: generateDeterministicNodeId('ss', server, port, ssConfig.password || '', name, subscriptionId),
    name,
    type: 'ss',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: ssConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Trojan 节点链接
 * 支持 trojan://password@server:port?security=tls&sni=...#NodeName
 * 兼容 base64 authority 与 remarks 别名
 */
export function parseTrojan(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(
    rawUri,
    'trojan',
    443
  );

  const password = safeDecode(userInfo);
  if (!password || !server) {
    throw new Error('Trojan 缺少密码或服务器地址');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    params.get('host') ||
    undefined;
  const alpn = params.get('alpn') ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

  let type = (
    params.get('type') ||
    params.get('net') ||
    params.get('network') ||
    'tcp'
  ).toLowerCase() as 'tcp' | 'ws' | 'grpc';

  if (!['tcp', 'ws', 'grpc'].includes(type)) {
    if (params.has('path') || params.has('ws')) type = 'ws';
    else if (params.has('serviceName') || params.has('grpc')) type = 'grpc';
    else type = 'tcp';
  }

  const path = params.get('path') || undefined;
  const host =
    params.get('host') ||
    params.get('sni') ||
    params.get('peer') ||
    undefined;
  const serviceName =
    params.get('serviceName') || params.get('path') || undefined;
  const skipCertVerify =
    ['1', 'true'].includes((params.get('allowInsecure') || '').toLowerCase()) ||
    ['1', 'true'].includes((params.get('insecure') || '').toLowerCase());
  const fp =
    params.get('fp') ||
    params.get('fingerprint') ||
    params.get('client-fingerprint') ||
    undefined;

  const trojanConfig: TrojanConfig = {
    password,
    sni,
    alpn,
    network: type,
    skipCertVerify,
    fingerprint: fp,
    ws:
      type === 'ws'
        ? {
            path: path || '/',
            headers: host ? { Host: host } : undefined,
          }
        : undefined,
    grpc:
      type === 'grpc'
        ? {
            serviceName: serviceName || undefined,
          }
        : undefined,
  };

  return {
    id: generateDeterministicNodeId('trojan', server, port, password, name, subscriptionId),
    name,
    type: 'trojan',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: trojanConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Hysteria 2 / Hy2 节点链接
 * 支持 hysteria2://password@server:port?insecure=1&sni=...&obfs=salamander&obfs-password=...#NodeName
 */
export function parseHysteria2(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const scheme = uri.toLowerCase().startsWith('hy2://') ? 'hy2' : 'hysteria2';
  const { userInfo, server, port, hash, params } = parseFlexibleUri(
    uri,
    scheme,
    443
  );

  const auth = safeDecode(userInfo);
  if (!server) {
    throw new Error('Hysteria 2 缺少服务器地址');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    undefined;
  const insecure =
    ['1', 'true'].includes((params.get('insecure') || '').toLowerCase()) ||
    ['1', 'true'].includes((params.get('allowInsecure') || '').toLowerCase());
  const obfs = params.get('obfs') || undefined;
  const obfsPassword = params.get('obfs-password') || undefined;
  const mport = params.get('mport') || params.get('ports') || undefined;
  const alpn = params.get('alpn')
    ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const fingerprint =
    params.get('pinSHA256') ||
    params.get('pinsha256') ||
    params.get('fingerprint') ||
    params.get('fp') ||
    undefined;
  const up = parseBandwidthParam(params.get('up') || params.get('upmbps'));
  const down = parseBandwidthParam(params.get('down') || params.get('downmbps'));

  const hy2Config: Hysteria2Config = {
    auth,
    sni,
    alpn,
    fingerprint,
    skipCertVerify: insecure,
    obfs,
    obfsPassword,
    up,
    down,
    ports: mport,
  };

  return {
    id: generateDeterministicNodeId('hysteria2', server, port, auth, name, subscriptionId),
    name,
    type: 'hysteria2',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: hy2Config,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 TUIC v5 节点链接
 * 支持 tuic://uuid:password@server:port?congestion_control=bbr&alpn=h3&sni=...#NodeName
 */
export function parseTuic(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(
    rawUri,
    'tuic',
    8443
  );

  let uuid = safeDecode(userInfo);
  let password: string | undefined = undefined;
  if (userInfo.includes(':')) {
    const colon = userInfo.indexOf(':');
    uuid = safeDecode(userInfo.slice(0, colon));
    const rawPwd = userInfo.slice(colon + 1);
    password = rawPwd ? safeDecode(rawPwd) : undefined;
  }

  if (!uuid || !server) {
    throw new Error('TUIC 缺少 UUID 或服务器地址');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    undefined;
  const alpn = params.get('alpn') ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean) : ['h3'];
  const cc = params.get('congestion_control') || 'bbr';
  const udpRelayMode = params.get('udp_relay_mode') || 'native';
  const insecure =
    ['1', 'true'].includes((params.get('allow_insecure') || '').toLowerCase()) ||
    ['1', 'true'].includes((params.get('insecure') || '').toLowerCase()) ||
    ['1', 'true'].includes((params.get('allowInsecure') || '').toLowerCase());
  const disableSni =
    parseBooleanParam(params.get('disable_sni') || params.get('disable-sni')) || undefined;
  const reduceRtt =
    parseBooleanParam(params.get('reduce_rtt') || params.get('reduce-rtt')) || undefined;
  const hbRaw = params.get('heartbeat_interval') || params.get('heartbeat-interval');
  const heartbeatInterval = hbRaw && /^\d+$/.test(hbRaw.trim()) ? Number(hbRaw.trim()) : undefined;

  const tuicConfig: TuicConfig = {
    uuid,
    password,
    congestionController: cc,
    udpRelayMode,
    sni,
    alpn,
    skipCertVerify: insecure,
    disableSni,
    reduceRtt,
    heartbeatInterval,
  };

  return {
    id: generateDeterministicNodeId('tuic', server, port, uuid, name, subscriptionId),
    name,
    type: 'tuic',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: tuicConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 WireGuard 节点链接
 * 支持 wireguard://privateKey@server:port?publickey=...&ip=...#NodeName
 */
export function parseWireGuard(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const scheme = uri.toLowerCase().startsWith('wg://') ? 'wg' : 'wireguard';
  const { userInfo, server, port, hash, params } = parseFlexibleUri(
    uri,
    scheme,
    51820
  );

  const privateKey = safeDecode(userInfo);
  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const publicKey =
    params.get('publickey') || params.get('publicKey') || params.get('public-key') || undefined;
  const rawAddress = params.get('ip') || params.get('address') || '10.0.0.2/32';
  const addrParts = rawAddress
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let ip = '10.0.0.2/32';
  let ipv6 = params.get('ipv6') || undefined;
  for (const part of addrParts) {
    if (part.includes(':')) {
      if (!ipv6) ipv6 = part;
    } else {
      ip = part;
    }
  }

  let reserved: number[] | undefined = undefined;
  const rawReserved = params.get('reserved');
  if (rawReserved) {
    const trimmedRes = rawReserved.trim();
    if (/^\d+(\s*,\s*\d+){2}$/.test(trimmedRes)) {
      reserved = trimmedRes.split(',').map((n) => Number(n.trim()));
    } else {
      try {
        let normalized = trimmedRes.replace(/-/g, '+').replace(/_/g, '/');
        normalized += '='.repeat((4 - (normalized.length % 4)) % 4);
        if (typeof Buffer !== 'undefined') {
          const buf = Buffer.from(normalized, 'base64');
          if (buf.length === 3) {
            reserved = [buf[0], buf[1], buf[2]];
          }
        } else {
          const bin = atob(normalized);
          if (bin.length === 3) {
            reserved = [bin.charCodeAt(0), bin.charCodeAt(1), bin.charCodeAt(2)];
          }
        }
      } catch {
        // 忽略非法 reserved
      }
    }
  }

  const presharedKey =
    params.get('presharedkey') || params.get('presharedKey') || params.get('preshared-key') || undefined;
  const rawMtu = params.get('mtu')?.trim();
  const parsedMtu = rawMtu && /^\d+$/.test(rawMtu) ? Number(rawMtu) : NaN;
  const mtu = Number.isInteger(parsedMtu) && parsedMtu >= 576 && parsedMtu <= 9000 ? parsedMtu : 1420;

  const wgConfig: WireGuardConfig = {
    privateKey,
    publicKey,
    ip,
    ipv6,
    presharedKey,
    reserved,
    mtu,
    peers: publicKey
      ? [
          {
            publicKey,
            endpoint: `${server}:${port}`,
            allowedIps: ['0.0.0.0/0'],
          },
        ]
      : undefined,
  };

  return {
    id: generateDeterministicNodeId('wireguard', server, port, privateKey, name, subscriptionId),
    name,
    type: 'wireguard',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: wgConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 ShadowsocksR (SSR) 节点链接
 * 支持 ssr://base64(server:port:protocol:method:obfs:base64(password)/?obfsparam=...&protoparam=...&remarks=...&group=...)
 */
export function parseShadowsocksR(rawUri: string, subscriptionId: string = ''): ProxyNode {
  let content = rawUri.trim().slice('ssr://'.length).trim();
  let hashName = '';
  const hashIdx = content.indexOf('#');
  if (hashIdx !== -1) {
    hashName = safeDecode(content.slice(hashIdx + 1));
    content = content.slice(0, hashIdx);
  }

  const decoded = safeBase64Decode(content).trim();
  const qIdx = decoded.indexOf('/?');
  const mainPart = qIdx !== -1 ? decoded.slice(0, qIdx) : decoded.split('?')[0];
  const queryPart =
    qIdx !== -1
      ? decoded.slice(qIdx + 2)
      : decoded.includes('?')
        ? decoded.slice(decoded.indexOf('?') + 1)
        : '';

  // 从右侧切分后 5 段 (port:protocol:method:obfs:password_b64)，兼容 IPv6 地址中的冒号
  const segments = mainPart.split(':');
  if (segments.length < 6) {
    throw new Error('ShadowsocksR 链接格式不完整，缺少必要字段');
  }

  const passwordB64 = segments[segments.length - 1];
  const obfs = segments[segments.length - 2];
  const cipher = segments[segments.length - 3];
  const protocol = segments[segments.length - 4];
  const portStr = segments[segments.length - 5];
  let server = segments.slice(0, segments.length - 5).join(':').trim();
  if (server.startsWith('[') && server.endsWith(']')) {
    server = server.slice(1, -1).trim();
  }

  const port = Number(portStr);
  if (!isValidServer(server) || !isValidPort(port) || !cipher || !protocol || !obfs) {
    throw new Error('ShadowsocksR 参数不完整或非法');
  }

  const password = safeBase64Decode(passwordB64);
  // 注意：SSR 查询参数值常为标准 Base64（含 '+' 与 '='），不能使用 URLSearchParams，否则 '+' 会被转为空格破坏 Base64
  const ssrQueryMap = new Map<string, string>();
  if (queryPart) {
    for (const pair of queryPart.split('&')) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) continue;
      const key = pair.slice(0, eqIdx).trim().toLowerCase();
      const val = pair.slice(eqIdx + 1).trim();
      if (key) {
        ssrQueryMap.set(key, val);
      }
    }
  }
  const decodeParamB64 = (key: string): string | undefined => {
    const val = ssrQueryMap.get(key.toLowerCase());
    if (!val) return undefined;
    try {
      const out = safeBase64Decode(safeDecode(val));
      return out || undefined;
    } catch {
      return val;
    }
  };

  const obfsParam = decodeParamB64('obfsparam');
  const protocolParam = decodeParamB64('protoparam');
  const remarks = decodeParamB64('remarks');
  const group = decodeParamB64('group');
  const name = hashName || remarks || `${server}:${port}`;
  const country = detectCountry(name, server);

  const ssrConfig: ShadowsocksRConfig = {
    cipher,
    password,
    protocol,
    protocolParam,
    obfs,
    obfsParam,
  };

  return {
    id: generateDeterministicNodeId('ssr', server, port, password, name, subscriptionId),
    name,
    type: 'ssr',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    group: group || undefined,
    protocolConfig: ssrConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Hysteria (v1) 节点链接
 * 支持 hysteria://server:port?protocol=udp&auth=xxx&peer=sni&insecure=1&upmbps=50&downmbps=100&alpn=h3&obfs=xplus#NodeName
 */
export function parseHysteria(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const scheme = uri.toLowerCase().startsWith('hy://') ? 'hy' : 'hysteria';
  const { userInfo, server, port, hash, params } = parseFlexibleUriOptionalAuth(uri, scheme, 443);

  const auth =
    params.get('auth') ||
    params.get('auth-str') ||
    params.get('password') ||
    (userInfo ? safeDecode(userInfo) : undefined) ||
    undefined;
  const protocol = (params.get('protocol') || 'udp').toLowerCase();
  const up = parseBandwidthParam(params.get('upmbps') || params.get('up')) || '50 Mbps';
  const down = parseBandwidthParam(params.get('downmbps') || params.get('down')) || '100 Mbps';
  const obfs = params.get('obfsParam') || params.get('obfs-param') || params.get('obfs') || undefined;
  const sni =
    params.get('peer') ||
    params.get('sni') ||
    params.get('serverName') ||
    params.get('servername') ||
    undefined;
  const alpn = params.get('alpn')
    ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const skipCertVerify =
    parseBooleanParam(params.get('insecure') || params.get('allowInsecure')) || undefined;
  const ports = params.get('mport') || params.get('ports') || undefined;
  const fastOpen = parseBooleanParam(params.get('fast-open') || params.get('fastOpen')) || undefined;

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const hyConfig: HysteriaConfig = {
    auth,
    up,
    down,
    protocol,
    obfs: obfs === 'none' ? undefined : obfs,
    sni,
    alpn,
    skipCertVerify,
    ports,
    fastOpen,
  };

  return {
    id: generateDeterministicNodeId('hysteria', server, port, auth || '', name, subscriptionId),
    name,
    type: 'hysteria',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: hyConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 SOCKS5 节点链接
 * 支持 socks5://user:pass@server:port#name、socks://base64(user:pass)@server:port#name、socks5+tls://...、无鉴权 socks5://server:port
 */
export function parseSocks5(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const lower = uri.toLowerCase();
  const scheme = lower.startsWith('socks5+tls://')
    ? 'socks5+tls'
    : lower.startsWith('socks5://')
      ? 'socks5'
      : 'socks';
  const { userInfo, server, port, hash, params } = parseFlexibleUriOptionalAuth(uri, scheme, 1080);

  const { username, password } = parseUserPass(userInfo);
  const tls =
    scheme === 'socks5+tls' ||
    parseBooleanParam(params.get('tls')) ||
    (params.get('security') || '').toLowerCase() === 'tls' ||
    undefined;
  const skipCertVerify =
    parseBooleanParam(params.get('insecure') || params.get('allowInsecure')) || undefined;

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const socksConfig: Socks5ProxyConfig = {
    username,
    password,
    tls,
    skipCertVerify,
  };

  return {
    id: generateDeterministicNodeId(
      'socks5',
      server,
      port,
      `${username || ''}:${password || ''}`,
      name,
      subscriptionId
    ),
    name,
    type: 'socks5',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: socksConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 HTTP / HTTPS 代理节点链接
 * 支持 http://user:pass@server:port#name、https://user:pass@server:port?sni=...#name、无鉴权 http://server:port
 */
export function parseHttpProxy(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const isHttps = uri.toLowerCase().startsWith('https://');
  const scheme = isHttps ? 'https' : 'http';
  const defaultPort = isHttps ? 443 : 80;
  const { userInfo, server, port, hash, params } = parseFlexibleUriOptionalAuth(
    uri,
    scheme,
    defaultPort
  );

  const { username, password } = parseUserPass(userInfo);
  const tls =
    isHttps ||
    parseBooleanParam(params.get('tls')) ||
    (params.get('security') || '').toLowerCase() === 'tls' ||
    undefined;
  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    undefined;
  const skipCertVerify =
    parseBooleanParam(params.get('insecure') || params.get('allowInsecure')) || undefined;

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);

  const httpConfig: HttpProxyConfig = {
    username,
    password,
    tls,
    sni,
    skipCertVerify,
  };

  return {
    id: generateDeterministicNodeId(
      'http',
      server,
      port,
      `${username || ''}:${password || ''}:${tls ? 'tls' : 'plain'}`,
      name,
      subscriptionId
    ),
    name,
    type: 'http',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: httpConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 AnyTLS 节点链接
 * 支持 anytls://password@server:port?sni=...&alpn=h2,http/1.1&fp=chrome&insecure=1#NodeName
 */
export function parseAnyTls(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(rawUri, 'anytls', 443);
  const password = safeDecode(userInfo);
  if (!password) {
    throw new Error('AnyTLS 缺少密码');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);
  const sni =
    params.get('sni') ||
    params.get('peer') ||
    params.get('serverName') ||
    params.get('servername') ||
    undefined;
  const alpn = params.get('alpn')
    ? params.get('alpn')!.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const fingerprint =
    params.get('fp') || params.get('fingerprint') || params.get('client-fingerprint') || undefined;
  const skipCertVerify =
    parseBooleanParam(params.get('insecure') || params.get('allowInsecure')) || undefined;

  const parseOptInt = (keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = params.get(k);
      if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
    }
    return undefined;
  };

  const anyTlsConfig: AnyTlsConfig = {
    password,
    sni,
    alpn,
    fingerprint,
    skipCertVerify,
    idleSessionCheckInterval: parseOptInt([
      'idle_session_check_interval',
      'idle-session-check-interval',
    ]),
    idleSessionTimeout: parseOptInt(['idle_session_timeout', 'idle-session-timeout']),
    minIdleSession: parseOptInt(['min_idle_session', 'min-idle-session']),
  };

  return {
    id: generateDeterministicNodeId('anytls', server, port, password, name, subscriptionId),
    name,
    type: 'anytls',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: anyTlsConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Snell 节点链接
 * 支持 snell://psk@server:port?version=4&obfs=http&obfs-host=bing.com#NodeName
 */
export function parseSnell(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(rawUri, 'snell', 443);
  const psk = safeDecode(userInfo);
  if (!psk) {
    throw new Error('Snell 缺少预共享密钥 (psk)');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);
  const versionRaw = params.get('version') || params.get('v');
  const version = versionRaw && /^\d+$/.test(versionRaw.trim()) ? Number(versionRaw.trim()) : 4;
  const obfs = params.get('obfs') || undefined;
  const obfsHost = params.get('obfs-host') || params.get('obfsHost') || params.get('host') || undefined;

  const snellConfig: SnellConfig = {
    psk,
    version,
    obfs,
    obfsHost,
  };

  return {
    id: generateDeterministicNodeId('snell', server, port, psk, name, subscriptionId),
    name,
    type: 'snell',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: snellConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 SSH 代理节点链接
 * 支持 ssh://username:password@server:port?host-key=...#NodeName
 */
export function parseSsh(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const { userInfo, server, port, hash, params } = parseFlexibleUri(rawUri, 'ssh', 22);
  const { username, password } = parseUserPass(userInfo);
  if (!username) {
    throw new Error('SSH 节点缺少用户名');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);
  const privateKey = params.get('private-key') || params.get('privateKey') || undefined;
  const privateKeyPassphrase =
    params.get('private-key-passphrase') || params.get('passphrase') || undefined;
  const hostKeyRaw = params.get('host-key') || params.get('hostKey');
  const hostKey = hostKeyRaw
    ? hostKeyRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;

  const sshConfig: SshConfig = {
    username,
    password: password || params.get('password') || undefined,
    privateKey,
    privateKeyPassphrase,
    hostKey,
  };

  return {
    id: generateDeterministicNodeId(
      'ssh',
      server,
      port,
      `${username}:${sshConfig.password || ''}`,
      name,
      subscriptionId
    ),
    name,
    type: 'ssh',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: sshConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 解析 Mieru 节点链接
 * 支持 mieru://username:password@server:port?transport=TCP&multiplexing=MULTIPLEXING_LOW#NodeName
 */
export function parseMieru(rawUri: string, subscriptionId: string = ''): ProxyNode {
  const uri = rawUri.trim();
  const scheme = uri.toLowerCase().startsWith('mierus://') ? 'mierus' : 'mieru';
  const { userInfo, server, port, hash, params } = parseFlexibleUri(uri, scheme, 443);
  const { username, password } = parseUserPass(userInfo);
  if (!username || !password) {
    throw new Error('Mieru 节点缺少用户名或密码');
  }

  const name = extractNodeName(hash, params, server, port);
  const country = detectCountry(name, server);
  const transport = (params.get('transport') || params.get('protocol') || 'TCP').toUpperCase();
  const multiplexing = params.get('multiplexing') || 'MULTIPLEXING_LOW';
  const portRange = params.get('port-range') || params.get('portRange') || undefined;

  const mieruConfig: MieruConfig = {
    username,
    password,
    transport,
    multiplexing,
    portRange,
  };

  return {
    id: generateDeterministicNodeId('mieru', server, port, `${username}:${password}`, name, subscriptionId),
    name,
    type: 'mieru',
    server,
    port,
    delay: undefined,
    isAlive: false,
    country: country.country,
    countryCode: country.countryCode,
    protocolConfig: mieruConfig,
    rawUri,
    subscriptionId: subscriptionId || undefined,
  };
}

/**
 * 统一调度单条节点 URI 解析
 */
export function parseSingleUri(line: string, subscriptionId: string = ''): ProxyNode {
  const trimmed = line.trim();
  const lower = trimmed.toLowerCase();
  let node: ProxyNode;
  if (lower.startsWith('vmess://')) {
    node = parseVmess(trimmed, subscriptionId);
  } else if (lower.startsWith('vless://')) {
    node = parseVless(trimmed, subscriptionId);
  } else if (lower.startsWith('ss://')) {
    node = parseShadowsocks(trimmed, subscriptionId);
  } else if (lower.startsWith('ssr://')) {
    node = parseShadowsocksR(trimmed, subscriptionId);
  } else if (lower.startsWith('trojan://')) {
    node = parseTrojan(trimmed, subscriptionId);
  } else if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) {
    node = parseHysteria2(trimmed, subscriptionId);
  } else if (lower.startsWith('hysteria://') || lower.startsWith('hy://')) {
    node = parseHysteria(trimmed, subscriptionId);
  } else if (lower.startsWith('tuic://')) {
    node = parseTuic(trimmed, subscriptionId);
  } else if (lower.startsWith('wireguard://') || lower.startsWith('wg://')) {
    node = parseWireGuard(trimmed, subscriptionId);
  } else if (lower.startsWith('anytls://')) {
    node = parseAnyTls(trimmed, subscriptionId);
  } else if (lower.startsWith('snell://')) {
    node = parseSnell(trimmed, subscriptionId);
  } else if (lower.startsWith('ssh://')) {
    node = parseSsh(trimmed, subscriptionId);
  } else if (lower.startsWith('mieru://') || lower.startsWith('mierus://')) {
    node = parseMieru(trimmed, subscriptionId);
  } else if (
    lower.startsWith('socks5://') ||
    lower.startsWith('socks://') ||
    lower.startsWith('socks5+tls://')
  ) {
    node = parseSocks5(trimmed, subscriptionId);
  } else if (lower.startsWith('http://') || lower.startsWith('https://')) {
    node = parseHttpProxy(trimmed, subscriptionId);
  } else {
    throw new Error(`未受支持的节点协议前缀: ${trimmed.split('://')[0]}://`);
  }
  if (subscriptionId) {
    node.subscriptionId = subscriptionId;
  }
  return node;
}
