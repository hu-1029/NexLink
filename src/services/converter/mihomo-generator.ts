/**
 * Mihomo (Clash Meta) 节点配置标准生成器
 * 将标准 ProxyNode 转换为 Mihomo 运行时所需的原生 Proxy 字典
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

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_RAW_PROXY_KEYS = new Set([
  'udp',
  'tls',
  'sni',
  'servername',
  'alpn',
  'skip-cert-verify',
  'client-fingerprint',
  'fingerprint',
  'network',
  'flow',
  'encryption',
  'packet-encoding',
  'uuid',
  'password',
  'cipher',
  'alterId',
  'plugin',
  'plugin-opts',
  'protocol',
  'protocol-param',
  'obfs',
  'obfs-param',
  'obfs-password',
  'obfs-opts',
  'ws-opts',
  'grpc-opts',
  'h2-opts',
  'http-opts',
  'reality-opts',
  'xhttp-opts',
  'auth',
  'auth-str',
  'ports',
  'port-range',
  'hop-interval',
  'up',
  'down',
  'recv-window-conn',
  'recv-window',
  'disable-mtu-discovery',
  'ca',
  'ca-str',
  'congestion-controller',
  'udp-relay-mode',
  'disable-sni',
  'reduce-rtt',
  'heartbeat-interval',
  'ip',
  'ipv6',
  'public-key',
  'private-key',
  'private-key-passphrase',
  'preshared-key',
  'host-key',
  'host-key-algorithms',
  'mtu',
  'peers',
  'reserved',
  'psk',
  'token',
  'version',
  'username',
  'headers',
  'transport',
  'multiplexing',
  'idle-session-check-interval',
  'idle-session-timeout',
  'min-idle-session',
  'dialer-proxy',
  'interface-name',
  'routing-mark',
  'smux',
  'tfo',
  'mptcp',
  'fast-open',
]);

function resolveCredential(...candidates: unknown[]): string {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

function sanitizePlainValue(value: unknown, depth: number = 0): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth > 8) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePlainValue(item, depth + 1));
  }

  const sanitized: Record<string, any> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const cleanVal = sanitizePlainValue(val, depth + 1);
    if (cleanVal !== undefined) {
      Object.defineProperty(sanitized, key, {
        value: cleanVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return sanitized;
}

function applyCommonTransportOpts(
  base: Record<string, any>,
  transportCfg: {
    network?: string;
    sni?: string;
    ws?: { path?: string; headers?: Record<string, string> };
    grpc?: { serviceName?: string };
    h2?: { path?: string; host?: string[] };
    xhttp?: { path?: string; host?: string; mode?: string };
    obfs?: string;
  },
  rawCfg?: Record<string, any>
): void {
  const network = transportCfg.network;
  if (network === 'ws' && transportCfg.ws) {
    base['ws-opts'] = {
      path: transportCfg.ws.path || '/',
      headers: sanitizePlainValue(transportCfg.ws.headers || {}) as Record<string, string>,
    };
  } else if (network === 'grpc' && transportCfg.grpc) {
    base['grpc-opts'] = {
      'grpc-service-name': transportCfg.grpc.serviceName || '',
    };
  } else if (network === 'h2') {
    const h2Host =
      transportCfg.h2?.host && transportCfg.h2.host.length > 0
        ? transportCfg.h2.host
        : transportCfg.sni
          ? [transportCfg.sni]
          : undefined;
    base['h2-opts'] = {
      ...(h2Host ? { host: h2Host } : {}),
      path: transportCfg.h2?.path || '/',
    };
  } else if (
    network === 'xhttp' ||
    network === 'splithttp' ||
    Boolean(rawCfg && (rawCfg.xhttp || rawCfg.obfs === 'xhttp'))
  ) {
    const xhttpOpts = transportCfg.xhttp || rawCfg?.xhttp;
    const xhttpHost = xhttpOpts?.host || transportCfg.ws?.headers?.Host || transportCfg.ws?.headers?.host;
    base.network = 'xhttp';
    base['xhttp-opts'] = {
      mode: xhttpOpts?.mode || 'auto',
      path: xhttpOpts?.path || transportCfg.ws?.path || '/xhttp',
      ...(xhttpHost ? { host: xhttpHost } : {}),
    };
  }
}

function parseWireGuardPeerEndpoint(
  endpoint: string,
  fallbackPort: number
): { server: string; port: number } | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return null;
    const server = trimmed.slice(1, closeIdx).trim();
    const rest = trimmed.slice(closeIdx + 1).trim();
    if (!server) return null;
    if (rest.startsWith(':')) {
      const port = Number(rest.slice(1));
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { server, port };
      }
    }
    return { server, port: fallbackPort };
  }

  const lastColon = trimmed.lastIndexOf(':');
  const firstColon = trimmed.indexOf(':');
  if (lastColon > 0 && lastColon === firstColon) {
    const server = trimmed.slice(0, lastColon).trim();
    const port = Number(trimmed.slice(lastColon + 1));
    if (server && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { server, port };
    }
  }

  return { server: trimmed, port: fallbackPort };
}

export function proxyNodeToMihomo(node: ProxyNode): Record<string, any> {
  const base: Record<string, any> = {
    name: node.name,
    type: node.type,
    server: node.server,
    port: node.port,
    udp: true,
  };

  const cfg = node.protocolConfig as any;
  const raw = (node.rawConfig && typeof node.rawConfig === 'object' ? node.rawConfig : {}) as Record<string, any>;
  const rootAny = node as Record<string, any>;

  switch (node.type) {
    case 'vless': {
      const vless = (cfg || {}) as VlessConfig;
      const uuid = resolveCredential(vless.uuid, rootAny.uuid, raw.uuid);
      if (!uuid) {
        throw new Error(`VLESS 节点 "${node.name}" 缺少必需的 uuid`);
      }
      base.uuid = uuid;
      if (vless.flow) base.flow = vless.flow;
      if (vless.encryption && vless.encryption !== 'none') base.encryption = vless.encryption;
      base.network = vless.network || 'tcp';

      if (vless.security === 'reality') {
        const realityPubKey = resolveCredential(
          vless.reality?.publicKey,
          raw['reality-opts']?.['public-key'],
          raw['reality-opts']?.public_key
        );
        if (!realityPubKey) {
          throw new Error(`VLESS Reality 节点 "${node.name}" 缺少必需的 publicKey`);
        }
        base.tls = true;
        base['reality-opts'] = {
          'public-key': realityPubKey,
          'short-id': vless.reality?.shortId || '',
          ...(vless.reality?.spiderX ? { 'spider-x': vless.reality.spiderX } : {}),
        };
        if (vless.fingerprint) base['client-fingerprint'] = vless.fingerprint;
      } else if (vless.security === 'tls') {
        base.tls = true;
        if (vless.fingerprint) base['client-fingerprint'] = vless.fingerprint;
      }

      if (vless.sni && vless.security !== 'none') base.servername = vless.sni;
      if (vless.alpn && vless.alpn.length > 0) base.alpn = vless.alpn;
      if (vless.skipCertVerify) base['skip-cert-verify'] = true;

      applyCommonTransportOpts(base, vless, cfg);
      break;
    }

    case 'vmess': {
      const vmess = (cfg || {}) as VmessConfig;
      const uuid = resolveCredential(vmess.uuid, rootAny.uuid, raw.uuid);
      if (!uuid) {
        throw new Error(`VMess 节点 "${node.name}" 缺少必需的 uuid`);
      }
      base.uuid = uuid;
      base.alterId = vmess.alterId ?? rootAny.alterId ?? 0;
      base.cipher = vmess.cipher || rootAny.cipher || 'auto';
      base.network = vmess.network || 'tcp';

      if (vmess.security === 'tls') {
        base.tls = true;
        if (vmess.sni) base.servername = vmess.sni;
        if (vmess.alpn && vmess.alpn.length > 0) base.alpn = vmess.alpn;
        if ((vmess as any).fingerprint) base['client-fingerprint'] = (vmess as any).fingerprint;
        if ((vmess as any).skipCertVerify) base['skip-cert-verify'] = true;
      }

      applyCommonTransportOpts(base, vmess, cfg);
      break;
    }

    case 'ss': {
      const ss = (cfg || {}) as ShadowsocksConfig;
      const cipher = resolveCredential(ss.cipher, rootAny.cipher, raw.cipher) || 'aes-256-gcm';
      const password = resolveCredential(ss.password, rootAny.password, raw.password);
      if (!password && cipher !== 'none' && cipher !== 'plain') {
        throw new Error(`Shadowsocks 节点 "${node.name}" 缺少必需的 password`);
      }
      base.cipher = cipher;
      if (password) {
        base.password = password;
      }
      if (ss.plugin) {
        const rawPlugin = ss.plugin.toLowerCase();
        base.plugin = rawPlugin === 'obfs-local' || rawPlugin === 'simple-obfs' ? 'obfs' : ss.plugin;
        if (ss.pluginOpts) {
          if (typeof ss.pluginOpts === 'string') {
            const optsObj: Record<string, any> = {};
            for (const pair of ss.pluginOpts.split(';')) {
              const trimmed = pair.trim();
              if (!trimmed) continue;
              const eqIdx = trimmed.indexOf('=');
              if (eqIdx === -1) {
                if (!FORBIDDEN_PROTO_KEYS.has(trimmed)) {
                  Object.defineProperty(optsObj, trimmed, {
                    value: true,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                }
              } else {
                const k = trimmed.slice(0, eqIdx).trim();
                const v = trimmed.slice(eqIdx + 1).trim();
                const mappedKey = k === 'obfs' ? 'mode' : k === 'obfs-host' ? 'host' : k;
                if (!FORBIDDEN_PROTO_KEYS.has(mappedKey)) {
                  Object.defineProperty(optsObj, mappedKey, {
                    value: v,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                }
              }
            }
            base['plugin-opts'] = optsObj;
          } else if (typeof ss.pluginOpts === 'object') {
            base['plugin-opts'] = sanitizePlainValue(ss.pluginOpts);
          }
        }
      }
      break;
    }

    case 'trojan': {
      const trojan = (cfg || {}) as TrojanConfig;
      const password = resolveCredential(trojan.password, rootAny.password, raw.password);
      if (!password) {
        throw new Error(`Trojan 节点 "${node.name}" 缺少必需的 password`);
      }
      base.password = password;
      if (trojan.sni) base.sni = trojan.sni;
      if (trojan.alpn && trojan.alpn.length > 0) base.alpn = trojan.alpn;
      if (trojan.skipCertVerify) base['skip-cert-verify'] = true;
      if ((trojan as any).fingerprint) base['client-fingerprint'] = (trojan as any).fingerprint;
      base.network = trojan.network || 'tcp';

      if (trojan.network === 'ws' && trojan.ws) {
        base['ws-opts'] = {
          path: trojan.ws.path || '/',
          headers: sanitizePlainValue(trojan.ws.headers || {}) as Record<string, string>,
        };
      } else if (trojan.network === 'grpc' && trojan.grpc) {
        base['grpc-opts'] = {
          'grpc-service-name': trojan.grpc.serviceName || '',
        };
      }
      break;
    }

    case 'ssr': {
      const ssr = (cfg || {}) as ShadowsocksRConfig;
      const cipher = resolveCredential(ssr.cipher, rootAny.cipher, raw.cipher) || 'aes-256-cfb';
      const password = resolveCredential(ssr.password, rootAny.password, raw.password);
      if (!password) {
        throw new Error(`ShadowsocksR 节点 "${node.name}" 缺少必需的 password`);
      }
      base.cipher = cipher;
      base.password = password;
      base.protocol = resolveCredential(ssr.protocol, raw.protocol) || 'origin';
      base.obfs = resolveCredential(ssr.obfs, raw.obfs) || 'plain';
      const protocolParam = resolveCredential(ssr.protocolParam, raw['protocol-param']);
      if (protocolParam) base['protocol-param'] = protocolParam;
      const obfsParam = resolveCredential(ssr.obfsParam, raw['obfs-param']);
      if (obfsParam) base['obfs-param'] = obfsParam;
      break;
    }

    case 'hysteria': {
      const hy1 = (cfg || {}) as HysteriaConfig;
      const authStr = resolveCredential(hy1.auth, raw['auth-str'], raw.auth, raw.password);
      if (authStr) base['auth-str'] = authStr;
      // Mihomo 对 hysteria (v1) 强校验 up/down 必填，缺失时提供安全默认带宽避免内核预检报错
      base.up = hy1.up !== undefined && hy1.up !== '' ? hy1.up : raw.up || '50 Mbps';
      base.down = hy1.down !== undefined && hy1.down !== '' ? hy1.down : raw.down || '100 Mbps';
      if (hy1.protocol) base.protocol = hy1.protocol;
      if (hy1.obfs) base.obfs = hy1.obfs;
      if (hy1.sni) base.sni = hy1.sni;
      if (hy1.alpn && hy1.alpn.length > 0) base.alpn = hy1.alpn;
      if (hy1.skipCertVerify) base['skip-cert-verify'] = true;
      if (hy1.ports) base.ports = hy1.ports;
      if (hy1.fastOpen) base['fast-open'] = true;
      break;
    }

    case 'hysteria2': {
      const hy2 = (cfg || {}) as Hysteria2Config;
      const password = resolveCredential(hy2.auth, (hy2 as any).password, rootAny.password, raw.password);
      if (!password) {
        throw new Error(`Hysteria2 节点 "${node.name}" 缺少必需的 password/auth`);
      }
      base.password = password;
      if (hy2.sni) base.sni = hy2.sni;
      if (hy2.alpn && hy2.alpn.length > 0) base.alpn = hy2.alpn;
      if (hy2.fingerprint) base.fingerprint = hy2.fingerprint;
      if (hy2.skipCertVerify) base['skip-cert-verify'] = true;
      if (hy2.obfs) {
        base.obfs = hy2.obfs;
        if (hy2.obfsPassword) base['obfs-password'] = hy2.obfsPassword;
      }
      if (hy2.up !== undefined && hy2.up !== '') base.up = hy2.up;
      if (hy2.down !== undefined && hy2.down !== '') base.down = hy2.down;
      if (hy2.ports) base.ports = hy2.ports;
      break;
    }

    case 'tuic': {
      const tuic = (cfg || {}) as TuicConfig;
      const uuid = resolveCredential(tuic.uuid, rootAny.uuid, raw.uuid);
      if (!uuid) {
        throw new Error(`TUIC 节点 "${node.name}" 缺少必需的 uuid`);
      }
      base.uuid = uuid;
      const password = resolveCredential(tuic.password, rootAny.password, raw.password);
      if (password) {
        base.password = password;
      }
      if (tuic.congestionController) base['congestion-controller'] = tuic.congestionController;
      if (tuic.udpRelayMode) base['udp-relay-mode'] = tuic.udpRelayMode;
      if (tuic.sni) base.sni = tuic.sni;
      if (tuic.alpn) base.alpn = tuic.alpn;
      if (tuic.skipCertVerify) base['skip-cert-verify'] = true;
      if (tuic.disableSni) base['disable-sni'] = true;
      if (tuic.reduceRtt) base['reduce-rtt'] = true;
      if (tuic.heartbeatInterval) base['heartbeat-interval'] = tuic.heartbeatInterval;
      break;
    }

    case 'wireguard': {
      const wg = (cfg || {}) as WireGuardConfig;
      const privateKey = resolveCredential(wg.privateKey, rootAny.privateKey, raw['private-key']);
      if (!privateKey) {
        throw new Error(`WireGuard 节点 "${node.name}" 缺少必需的 privateKey`);
      }
      base.ip = wg.ip || '10.0.0.2';
      if (wg.ipv6) base.ipv6 = wg.ipv6;
      base['private-key'] = privateKey;
      if (wg.publicKey) base['public-key'] = wg.publicKey;
      if (wg.presharedKey) base['preshared-key'] = wg.presharedKey;
      if (Array.isArray(wg.reserved) && wg.reserved.length === 3) base.reserved = wg.reserved;
      if (wg.mtu) base.mtu = wg.mtu;
      if (Array.isArray(wg.peers) && wg.peers.length > 0) {
        const mappedPeers = wg.peers
          .map((peer) => {
            if (!peer || typeof peer !== 'object' || !peer.publicKey) return null;
            const parsedEndpoint = parseWireGuardPeerEndpoint(String(peer.endpoint || ''), node.port);
            const peerServer = parsedEndpoint?.server || node.server;
            const peerPort = parsedEndpoint?.port || node.port;
            if (!peerServer || !peerPort) return null;
            const mihomoPeer: Record<string, any> = {
              server: peerServer,
              port: peerPort,
              'public-key': peer.publicKey,
            };
            if (Array.isArray(peer.allowedIps) && peer.allowedIps.length > 0) {
              mihomoPeer['allowed-ips'] = peer.allowedIps.filter(
                (ip): ip is string => typeof ip === 'string' && ip.trim().length > 0
              );
            }
            return mihomoPeer;
          })
          .filter((p): p is Record<string, any> => p !== null);

        if (mappedPeers.length > 0) {
          base.peers = mappedPeers;
        }
      }
      break;
    }

    case 'anytls': {
      const anytls = (cfg || {}) as AnyTlsConfig;
      const password = resolveCredential(anytls.password, rootAny.password, raw.password);
      if (!password) {
        throw new Error(`AnyTLS 节点 "${node.name}" 缺少必需的 password`);
      }
      base.password = password;
      if (anytls.sni) base.sni = anytls.sni;
      if (anytls.alpn && anytls.alpn.length > 0) base.alpn = anytls.alpn;
      if (anytls.fingerprint) base['client-fingerprint'] = anytls.fingerprint;
      if (anytls.skipCertVerify) base['skip-cert-verify'] = true;
      if (anytls.idleSessionCheckInterval !== undefined) {
        base['idle-session-check-interval'] = anytls.idleSessionCheckInterval;
      }
      if (anytls.idleSessionTimeout !== undefined) {
        base['idle-session-timeout'] = anytls.idleSessionTimeout;
      }
      if (anytls.minIdleSession !== undefined) {
        base['min-idle-session'] = anytls.minIdleSession;
      }
      break;
    }

    case 'snell': {
      const snell = (cfg || {}) as SnellConfig;
      const psk = resolveCredential(snell.psk, rootAny.psk, raw.psk);
      if (!psk) {
        throw new Error(`Snell 节点 "${node.name}" 缺少必需的 psk`);
      }
      base.psk = psk;
      base.version = snell.version || raw.version || 4;
      if (snell.obfs) {
        base['obfs-opts'] = {
          mode: snell.obfs,
          ...(snell.obfsHost ? { host: snell.obfsHost } : {}),
        };
      }
      break;
    }

    case 'ssh': {
      const ssh = (cfg || {}) as SshConfig;
      const username = resolveCredential(ssh.username, rootAny.username, raw.username);
      if (!username) {
        throw new Error(`SSH 节点 "${node.name}" 缺少必需的 username`);
      }
      delete base.udp;
      base.username = username;
      const password = resolveCredential(ssh.password, rootAny.password, raw.password);
      if (password) base.password = password;
      const privateKey = resolveCredential(ssh.privateKey, raw['private-key']);
      if (privateKey) base['private-key'] = privateKey;
      const passphrase = resolveCredential(ssh.privateKeyPassphrase, raw['private-key-passphrase']);
      if (passphrase) base['private-key-passphrase'] = passphrase;
      if (Array.isArray(ssh.hostKey) && ssh.hostKey.length > 0) base['host-key'] = ssh.hostKey;
      if (Array.isArray(ssh.hostKeyAlgorithms) && ssh.hostKeyAlgorithms.length > 0) {
        base['host-key-algorithms'] = ssh.hostKeyAlgorithms;
      }
      break;
    }

    case 'mieru': {
      const mieru = (cfg || {}) as MieruConfig;
      const username = resolveCredential(mieru.username, rootAny.username, raw.username);
      const password = resolveCredential(mieru.password, rootAny.password, raw.password);
      if (!username || !password) {
        throw new Error(`Mieru 节点 "${node.name}" 缺少必需的 username 或 password`);
      }
      base.username = username;
      base.password = password;
      base.transport = (mieru.transport || raw.transport || 'TCP').toUpperCase();
      if (mieru.multiplexing || raw.multiplexing) {
        base.multiplexing = mieru.multiplexing || raw.multiplexing;
      }
      if (mieru.portRange || raw['port-range']) {
        base['port-range'] = mieru.portRange || raw['port-range'];
      }
      break;
    }

    case 'http': {
      const httpCfg = (cfg || {}) as HttpProxyConfig;
      delete base.udp;
      const username = resolveCredential(httpCfg.username, rootAny.username, raw.username);
      const password = resolveCredential(httpCfg.password, rootAny.password, raw.password);
      if (username) base.username = username;
      if (password) base.password = password;
      if (httpCfg.tls || raw.tls) base.tls = true;
      const sni = resolveCredential(httpCfg.sni, raw.sni);
      if (sni) base.sni = sni;
      if (httpCfg.skipCertVerify || raw['skip-cert-verify']) base['skip-cert-verify'] = true;
      if (httpCfg.headers && typeof httpCfg.headers === 'object') {
        base.headers = sanitizePlainValue(httpCfg.headers) as Record<string, string>;
      }
      break;
    }

    case 'socks5': {
      const socksCfg = (cfg || {}) as Socks5ProxyConfig;
      const username = resolveCredential(socksCfg.username, rootAny.username, raw.username);
      const password = resolveCredential(socksCfg.password, rootAny.password, raw.password);
      if (username) base.username = username;
      if (password) base.password = password;
      if (socksCfg.tls || raw.tls) base.tls = true;
      if (socksCfg.skipCertVerify || raw['skip-cert-verify']) base['skip-cert-verify'] = true;
      break;
    }

    default:
      // 仅按白名单深度过滤后安全拷贝原始配置字段，严格阻断 __proto__/constructor/prototype 污染与核心字段覆盖
      if (node.rawConfig && typeof node.rawConfig === 'object') {
        for (const [key, val] of Object.entries(node.rawConfig)) {
          if (FORBIDDEN_PROTO_KEYS.has(key) || !ALLOWED_RAW_PROXY_KEYS.has(key)) {
            continue;
          }
          const cleanVal = sanitizePlainValue(val);
          if (cleanVal !== undefined) {
            Object.defineProperty(base, key, {
              value: cleanVal,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
      }
      break;
  }

  return base;
}
