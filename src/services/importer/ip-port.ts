import type { IpImport, IpListSummary, IpProtocol } from '../../shared/types';
import { safeBase64Decode } from '../parser/base64';
import { isValidPort } from '../node/node-utils';

export type ImportFormat = 'auto' | 'standard' | 'ip-port';
export const IP_PREVIEW_EXPIRED = '预览已失效，请重新读取并确认。';
export type ProxyProtocol = Exclude<IpProtocol, 'auto'>;
export interface Endpoint {
  server: string;
  port: number;
  protocol?: ProxyProtocol;
  username?: string;
  password?: string;
  label?: string;
}

export function validateIpImport(value: unknown): IpImport {
  if (!value || typeof value !== 'object') throw new Error('缺少 IP 导入配置');
  const v = value as Record<string, unknown>;
  if (v.mode === 'template') {
    if (typeof v.templateId !== 'string' || !v.templateId || v.templateId.length > 512 ||
        typeof v.useListPort !== 'boolean') throw new Error('请选择有效的母节点');
    return { mode: 'template', templateId: v.templateId, useListPort: v.useListPort };
  }
  const { protocol, auth } = v;
  if (v.mode !== 'proxy' ||
      (protocol !== 'auto' && protocol !== 'http' && protocol !== 'https' && protocol !== 'socks5') ||
      (auth !== 'none' && auth !== 'inline' && auth !== 'shared')) throw new Error('无效的代理协议或认证方式');
  if (auth !== 'shared') return { mode: 'proxy', protocol, auth };
  if (!credential(v.username) || !credential(v.password)) throw new Error('请输入有效的统一账号和密码');
  return { mode: 'proxy', protocol, auth, username: v.username, password: v.password };
}

function credential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\0\r\n]/.test(value);
}

function normalizeIp(host: string): string | undefined {
  if (host.startsWith('[')) {
    if (!/^\[[\da-f:.]+\]$/i.test(host)) return;
    try { return new URL('http://' + host).hostname.slice(1, -1); } catch { return; }
  }
  const parts = host.split('.');
  if (parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return host;
}

function parseLine(line: string): Endpoint | undefined {
  if (line.length > 4096) return;
  // 尾部密码可能包含 #，此时只把空白后的 # 当作备注，避免密码片段进入节点名称。
  const hash = /^(?:(?:https?|socks5):\/\/)?(?:\[[^\]]+\]|[\d.]+):\d{1,5}:/i.test(line)
    ? line.search(/(?<=\s)#/) : line.indexOf('#');
  const label = hash < 0 ? undefined : line.slice(hash + 1).trim().slice(0, 100);
  let input = (hash < 0 ? line : line.slice(0, hash)).trim();
  const scheme = /^(https?|socks5):\/\//i.exec(input);
  // 其他协议的分享链接可能同样以 @IP:端口 结尾，不能将协议名误作用户名。
  if (!scheme && /^[a-z][\w+.-]*:\/\//i.test(input)) return;
  const protocol = scheme?.[1].toLowerCase() as ProxyProtocol | undefined;
  if (scheme) input = input.slice(scheme[0].length).replace(/\/$/, '');
  const prefix = /^(\[[^\]]+\]|[\d.]+):(\d{1,5}):([^:]+):(.+)$/.exec(input);
  let username: string | undefined;
  let password: string | undefined;
  if (prefix) {
    input = prefix[1] + ':' + prefix[2];
    username = prefix[3];
    password = prefix[4];
  } else if (input.includes('@')) {
    const at = input.lastIndexOf('@');
    const colon = input.indexOf(':');
    if (colon < 1 || colon >= at) return;
    try {
      username = decodeURIComponent(input.slice(0, colon));
      password = decodeURIComponent(input.slice(colon + 1, at));
    } catch { return; }
    input = input.slice(at + 1);
  }
  if (username !== undefined && (!credential(username) || !credential(password))) return;
  const match = /^(\[[^\]]+\]|[\d.]+):(\d{1,5})$/.exec(input);
  if (!match || !isValidPort(match[2])) return;
  const server = normalizeIp(match[1]);
  if (!server) return;
  return { server, port: Number(match[2]), protocol, username, password, label };
}

export interface ParsedIpList {
  rows: Endpoint[];
  summary: IpListSummary;
  detected: boolean;
}

// 解析后的地址可重复用于不同选项。不要将统一凭据或母节点端口写回原始行。
function projectEndpoint(entry: Endpoint, options: IpImport, templatePort?: number): Endpoint {
  if (options.mode === 'template') {
    const port = !options.useListPort && templatePort ? templatePort : entry.port;
    return { ...entry, port, protocol: undefined, username: undefined, password: undefined };
  }
  const protocol = entry.protocol ?? (options.protocol === 'auto' ? undefined : options.protocol);
  if (options.auth === 'inline') return protocol === entry.protocol ? entry : { ...entry, protocol };
  const username = options.auth === 'shared' ? options.username : undefined;
  const password = options.auth === 'shared' ? options.password : undefined;
  return { ...entry, protocol, username, password };
}

function endpointKey({ server, port, protocol, username, password }: Endpoint) {
  return JSON.stringify([server, port, protocol, username, password]);
}

function* scanIpList(text: string, options?: IpImport, templatePort?: number): Generator<void, ParsedIpList> {
  let content = text.trim();
  if (content.length >= 12 && /^[\w+/=\s-]+$/.test(content)) {
    try {
      const decoded = safeBase64Decode(content);
      if (decoded.includes(':') && !decoded.includes('\uFFFD')) content = decoded.trim();
    } catch { /* 普通未编码文本 */ }
  }
  const rows: Endpoint[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  let duplicates = 0;
  let hasCredentials = false;
  let otherFormat = /^(?:proxies|Proxy|mixed-port|outbounds)\s*:|^\s*\{/m.test(content);
  let looksLikeList = false;
  let processed = 0;
  for (const raw of content.split(/[\r\n]+/)) {
    if (processed && processed % 4096 === 0) yield;
    processed++;
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith(';')) continue;
    const entry = parseLine(line);
    if (!entry) {
      invalid++;
      if (/^[a-z][\w+.-]*:\/\//i.test(line)) otherFormat = true;
      if (/^(?:[\d.]+|\[[\da-f:.]+\]):/i.test(line)) looksLikeList = true;
      continue;
    }
    hasCredentials ||= entry.username !== undefined;
    const row = options ? projectEndpoint(entry, options, templatePort) : entry;
    const key = endpointKey(row);
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    rows.push(row);
  }
  const summary: IpListSummary = { count: rows.length, duplicates, invalid, hasCredentials };
  return { rows, summary, detected: !otherFormat && (rows.length > 0 || looksLikeList) };
}

export function readIpList(text: string, options?: IpImport, templatePort?: number): ParsedIpList {
  const scan = scanIpList(text, options, templatePort);
  let result = scan.next();
  while (!result.done) result = scan.next();
  return result.value;
}

// 大文本分批扫描，批次之间允许界面处理输入。取消后不发布部分结果。
export async function readIpListAsync(text: string, signal?: AbortSignal): Promise<ParsedIpList | undefined> {
  const scan = scanIpList(text);
  while (!signal?.aborted) {
    const result = scan.next();
    if (result.done) return result.value;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
}

// 原始字段完全相同的行在任何设置下都不会再分开。只需处理首次去重后的行。
function projectIpList(list: ParsedIpList, options: IpImport, templatePort?: number, output?: Endpoint[]) {
  const seen = new Set<string>();
  for (const entry of list.rows) {
    const row = projectEndpoint(entry, options, templatePort);
    const key = endpointKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    output?.push(row);
  }
  return seen.size;
}

export function importIpRows(source: string | ParsedIpList, options: IpImport, templatePort?: number) {
  if (typeof source === 'string') return readIpList(source, options, templatePort).rows;
  const rows: Endpoint[] = [];
  projectIpList(source, options, templatePort, rows);
  return rows;
}

// 只在选项可能合并不同地址时重新计数。统一认证的具体账号密码不影响去重结果。
export function summarizeIpList(list: ParsedIpList, options: IpImport, templatePort?: number): IpListSummary {
  const { rows, summary } = list;
  if (options.mode === 'proxy' &&
      (options.auth === 'inline' || !summary.hasCredentials) &&
      (options.protocol === 'auto' || !rows.some(row => row.protocol === options.protocol))) {
    return summary;
  }
  const count = projectIpList(list, options, templatePort);
  return { ...summary, count, duplicates: summary.duplicates + rows.length - count };
}

export function inputKind(source: string, format: ImportFormat): 'remote' | 'file' | 'text' {
  if (/[\r\n]/.test(source)) return 'text';
  if (/^[a-z]:\\|^\\\\/i.test(source)) return 'file';
  if (!/^https?:\/\//i.test(source)) return 'text';
  // 带订阅路径的 URL 始终远程读取。裸 IP 代理可用「常规订阅」强制作为 URL 处理。
  if (format !== 'standard' && parseLine(source)) return 'text';
  try {
    const url = new URL(source);
    if ((url.username || url.password) && url.pathname === '/' && !url.search) return 'text';
  } catch { return 'text'; }
  return 'remote';
}
