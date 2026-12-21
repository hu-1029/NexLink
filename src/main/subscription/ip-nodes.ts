import net from 'node:net';
import tls from 'node:tls';
import { createIpCountryLookup } from './ip-geo';
import type { IpImport, ProxyNode } from '../../shared/types';
import { readIpList, type Endpoint, type ProxyProtocol } from '../../services/importer/ip-port';
import { deduplicateNodes, getNodeFingerprint } from '../../services/node/dedup';
import { generateDeterministicNodeId } from '../../services/node/node-utils';
import { proxyNodeToMihomo } from '../../services/converter/mihomo-generator';

// 用户确认导入后才协商代理协议。只使用给定地址，不发送账号密码或业务数据。
function negotiate({ server, port }: Endpoint, protocol: ProxyProtocol, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const socket = protocol === 'https'
      ? tls.connect({ host: server, port, ALPNProtocols: ['http/1.1'] })
      : net.createConnection({ host: server, port });
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      resolve(ok);
    };
    const abort = () => finish(false);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => finish(false), 2200);
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.once(protocol === 'https' ? 'secureConnect' : 'connect', () => {
      socket.write(protocol === 'socks5'
        ? Buffer.from([5, 2, 0, 2])
        : 'CONNECT cp.cloudflare.com:443 HTTP/1.1\r\nHost: cp.cloudflare.com:443\r\n\r\n');
    });
    let response = Buffer.alloc(0);
    socket.on('data', chunk => {
      response = Buffer.concat([response, chunk], Math.min(256, response.length + chunk.length));
      if (protocol === 'socks5') {
        if (response.length >= 2) finish(response[0] === 5 && [0, 2].includes(response[1]));
      } else if (response.includes(10) || response.length >= 256) {
        finish(/^HTTP\/1\.[01] (200|407)\b/.test(response.toString('latin1')));
      }
    });
  });
}

export async function detectProxyProtocol(endpoint: Endpoint, signal?: AbortSignal): Promise<ProxyProtocol | undefined> {
  const order: ProxyProtocol[] = endpoint.port === 443 ? ['https', 'http', 'socks5']
    : endpoint.port === 1080 ? ['socks5', 'http', 'https'] : ['http', 'socks5', 'https'];
  for (const protocol of order) {
    signal?.throwIfAborted();
    if (await negotiate(endpoint, protocol, signal)) return protocol;
  }
}

function cloneTemplate(template: ProxyNode, entry: Endpoint): ProxyNode {
  const node = structuredClone(template);
  const cfg = node.protocolConfig;
  // 原先依赖域名隐式设置 SNI / WebSocket Host 的节点换 IP 后仍应访问原站。
  if (cfg && !net.isIP(template.server)) {
    if (('security' in cfg && cfg.security === 'tls') || template.type === 'trojan') {
      Object.assign(cfg, { sni: ('sni' in cfg && cfg.sni) || template.server });
    }
    if ('network' in cfg && cfg.network === 'ws') {
      const headers = (cfg.ws ??= { path: '/' }).headers ??= {};
      if (!Object.keys(headers).some(key => key.toLowerCase() === 'host')) headers.Host = template.server;
    }
  }
  delete node.rawUri;
  delete node.delay;
  delete node.delayMethod;
  delete node.downloadSpeed;
  delete node.isAlive;
  if (node.rawConfig) Object.assign(node.rawConfig, { server: entry.server, port: entry.port });
  return node;
}

export async function importIpNodes(
  text: string,
  subscriptionId: string,
  options: IpImport,
  context: ImportProgress & {
    template?: ProxyNode;
    baseDir?: string;
    detect?: typeof detectProxyProtocol;
  } = {}
) {
  const template = options.mode === 'template' ? context.template : undefined;
  if (options.mode === 'template') {
    if (!template || template.id !== options.templateId || template.subscriptionId === subscriptionId) {
      throw new Error('母节点不存在或已停用，请检查原订阅。');
    }
    proxyNodeToMihomo(template);
  }
  const { rows } = readIpList(text, options, template?.port);
  if (!rows.length) throw new Error('没有有效的 IP 和端口，请检查地址及端口范围（1–65535）。');
  const lookup = createIpCountryLookup(context.baseDir);
  const nodes: ProxyNode[] = [];
  const pending = new Map<string, Promise<ProxyProtocol | undefined>>();
  let cursor = 0;
  let completed = 0;
  context.onProgress?.(0, rows.length);
  const worker = async () => {
    while (cursor < rows.length) {
      context.signal?.throwIfAborted();
      const index = cursor++;
      const entry = rows[index];
      const { server, port, username, password } = entry;
      const address = (server.includes(':') ? '[' + server + ']' : server) + ':' + port;
      let node: ProxyNode;
      if (template) {
        node = cloneTemplate(template, entry);
      } else {
        let protocol = entry.protocol;
        if (!protocol) {
          let task = pending.get(address);
          if (!task) {
            task = (context.detect ?? detectProxyProtocol)({ server, port }, context.signal);
            pending.set(address, task);
          }
          protocol = await task;
          if (!protocol) {
            context.onProgress?.(++completed, rows.length);
            continue;
          }
        }
        node = {
          id: '', name: '', server, port, type: protocol === 'socks5' ? 'socks5' : 'http',
          protocolConfig: { ...(username ? { username, password } : {}), ...(protocol === 'https' && { tls: true }) },
        };
      }
      const name = entry.label || (template ? template.name + ' · ' + address : address);
      const geo = lookup(server);
      Object.assign(node, { server, port, name, subscriptionId, country: geo?.country, countryCode: geo?.countryCode });
      node.id = generateDeterministicNodeId(node.type, server, port, getNodeFingerprint(node), name, subscriptionId);
      nodes[index] = node;
      context.onProgress?.(++completed, rows.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker));
  context.signal?.throwIfAborted();
  const valid = nodes.filter(Boolean);
  if (!valid.length) throw new Error('未能识别代理协议，请指定 HTTP、HTTPS 或 SOCKS5，或选择优选 IP 模板。');
  return { nodes: deduplicateNodes(valid), skippedEndpoints: rows.length - valid.length };
}

export interface ImportProgress {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}
