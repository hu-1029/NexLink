import childProcess, { type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import YAML from 'yaml';
import { DOWNLOAD_MODES } from '../../shared/constants';
import type { DownloadEnd, DownloadMode, DownloadResult, ProxyNode, SpeedTestProgress } from '../../shared/types';
import { MihomoApiClient } from '../core/api-client';
import { isPortAvailable } from '../core/mihomo-process';
import { proxyNodeToMihomo } from '../../services/converter/mihomo-generator';
import { createNodeNameAllocator } from '../../services/node/dedup';
import { isValidPort, isValidServer } from '../../services/node/node-utils';
import { getPreferredPhysicalIPv4 } from '../network/interface-utils';

export interface SpeedTestTarget {
  host: string;
  port: number;
  path: string;
}

const SPEED_TEST_TARGETS: SpeedTestTarget[] = [
  { host: 'speed.cloudflare.com', port: 443, path: '/__down?bytes=' + DOWNLOAD_MODES.standard.bytes },
  { host: 'ash-speed.hetzner.com', port: 443, path: '/100MB.bin' },
  { host: 'proof.ovh.net', port: 443, path: '/files/10Mb.dat' },
];
const SPEED_CONNECT_TIMEOUT_MS = 4500;
const SPEED_START_BUDGET_MS = 8500;
const MIN_SAMPLE_BYTES = 64 * 1024;
const SPEED_TEST_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 查找物理网卡名称，使测速子进程直连物理网卡出站，避免被活跃的 TUN 虚拟网卡回环劫持
 */
export function getPhysicalInterfaceName(): string | undefined {
  return getPreferredPhysicalIPv4()?.name;
}

/**
 * 计算有效吞吐速度 (字节/秒)
 */
export function computeDownloadSpeedBps(bytesReceived: number, elapsedMs: number): number {
  if (!Number.isFinite(bytesReceived) || bytesReceived <= 0) return -1;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return -1;
  const effectiveSec = Math.max(elapsedMs / 1000, 0.05);
  return Math.round(bytesReceived / effectiveSec);
}

async function allocateFreePort(startPort: number): Promise<number> {
  for (let offset = 0; offset < 40; offset++) {
    const candidate = startPort + offset;
    if (candidate <= 65535 && (await isPortAvailable(candidate))) {
      return candidate;
    }
  }
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('无法分配测速端口'))));
    });
  });
}

export function buildSpeedTestMihomoConfig(
  nodes: ProxyNode[],
  mixedPort: number,
  apiPort: number,
  apiSecret: string,
  physicalIface?: string
): { yamlText: string; idToName: Map<string, string> } {
  const proxies: Record<string, any>[] = [];
  const allocateName = createNodeNameAllocator(new Set(['DIRECT', 'REJECT', 'GLOBAL', 'SPEEDTEST']));
  const idToName = new Map<string, string>();

  for (const node of nodes) {
    if (!node.server || !node.port || !isValidServer(node.server) || !isValidPort(node.port)) {
      continue;
    }
    try {
      const mihomoProxy = proxyNodeToMihomo(node);
      const uniqueName = allocateName((mihomoProxy.name || node.name || node.id).trim());
      mihomoProxy.name = uniqueName;
      proxies.push(mihomoProxy);
      idToName.set(node.id, uniqueName);
    } catch {
      // skip invalid node
    }
  }

  const proxyNames = Array.from(idToName.values());
  const configObj: Record<string, any> = {
    'mixed-port': mixedPort,
    'bind-address': '127.0.0.1',
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'silent',
    ipv6: false,
    ...(physicalIface ? { 'interface-name': physicalIface } : {}),
    'external-controller': `127.0.0.1:${apiPort}`,
    secret: apiSecret,
    dns: {
      enable: true,
      ipv6: false,
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      nameserver: ['223.5.5.5', '119.29.29.29', '8.8.8.8'],
    },
    proxies,
    'proxy-groups': [
      {
        name: 'SPEEDTEST',
        type: 'select',
        proxies: proxyNames.length > 0 ? proxyNames : ['DIRECT'],
      },
    ],
    rules: ['MATCH,SPEEDTEST'],
  };

  return { yamlText: YAML.stringify(configObj), idToName };
}

export function downloadFailure(end: DownloadEnd, mode: DownloadMode): DownloadResult {
  return {
    downloadSpeed: -1,
    downloadTest: { end, mode, testedAt: Date.now(), attempts: 0, sampleBytes: 0, sampleMs: 0 },
  };
}

/** 只计入通过响应检查的正文，握手时间和前一次尝试不参与吞吐计算。 */
export async function measureTargetThroughProxy(
  proxyPort: number,
  target: SpeedTestTarget,
  abortSignal: AbortSignal,
  startTimeoutMs = SPEED_CONNECT_TIMEOUT_MS,
  mode: DownloadMode = 'standard'
): Promise<DownloadResult> {
  const limits = DOWNLOAD_MODES[mode];
  return new Promise<DownloadResult>((resolve) => {
    if (abortSignal.aborted) return resolve(downloadFailure('cancelled', mode));
    const tunnel = http.request({
      host: '127.0.0.1', port: proxyPort, method: 'CONNECT',
      path: `${target.host}:${target.port}`, agent: false,
    });
    let settled = false;
    let socket: net.Socket | undefined;
    let download: http.ClientRequest | undefined;
    let bytes = 0;
    let start = 0;
    const finish = (end: DownloadEnd, status?: number) => {
      if (settled) return;
      settled = true;
      const elapsed = bytes ? performance.now() - start : 0;
      let downloadSpeed = -1;
      if (end === 'limit' || end === 'window' || end === 'complete') {
        if (bytes < MIN_SAMPLE_BYTES || elapsed <= 0) end = 'insufficient';
        else downloadSpeed = computeDownloadSpeedBps(bytes, elapsed);
      }
      clearTimeout(timer);
      abortSignal.removeEventListener('abort', cancel);
      download?.destroy();
      socket?.destroy();
      tunnel.destroy();
      resolve({
        downloadSpeed,
        downloadTest: { end, mode, testedAt: Date.now(), attempts: 1, source: target.host,
          status, sampleBytes: bytes, sampleMs: Math.round(elapsed) },
      });
    };
    const cancel = () => finish('cancelled');
    const transferFailed = () => finish('transfer');
    let timer = setTimeout(() => finish('timeout'), startTimeoutMs);
    abortSignal.addEventListener('abort', cancel, { once: true });
    tunnel.once('error', () => finish('tunnel'));
    tunnel.once('connect', (response, connection) => {
      if (settled || response.statusCode !== 200) {
        connection.destroy();
        return finish('tunnel', response.statusCode);
      }
      socket = connection;
      connection.once('error', transferFailed);
      download = http.request({
        host: target.host,
        path: target.path,
        headers: {
          'User-Agent': SPEED_TEST_UA,
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
        createConnection: () => tls.connect({
          socket: connection, servername: target.host, ALPNProtocols: ['http/1.1'],
        }),
      });
      download.once('error', transferFailed);
      download.once('response', (res) => {
        res.once('error', transferFailed);
        if (settled) return;
        const rejected = responseFailure(res.statusCode, res.headers);
        if (rejected) return finish(rejected, res.statusCode);
        res.on('data', (chunk: Buffer) => {
          if (settled || !chunk.length) return;
          if (!bytes) {
            start = performance.now();
            clearTimeout(timer);
            timer = setTimeout(() => finish('window'), limits.windowMs);
          }
          bytes = Math.min(bytes + chunk.length, limits.bytes);
          if (bytes >= limits.bytes) finish('limit');
        });
        res.once('end', () => finish(res.complete ? 'complete' : 'transfer'));
        res.once('aborted', transferFailed);
      });
      download.end();
    });
    tunnel.end();
  });
}

function responseFailure(status: number | undefined, headers: http.IncomingHttpHeaders): DownloadEnd | undefined {
  if (status !== 200 && status !== 206) return 'response';
  if (/^(text\/|application\/(json|xml|xhtml))/i.test(headers['content-type'] || '')) return 'content';
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return 'encoding';
  if (headers['content-length'] !== undefined && !(Number(headers['content-length']) >= MIN_SAMPLE_BYTES)) {
    return 'insufficient';
  }
}

export function isDownloadResponse(status: number | undefined, headers: http.IncomingHttpHeaders) {
  return !responseFailure(status, headers);
}

export async function measureHttpDownloadThroughProxy(
  proxyPort: number,
  abortSignal: AbortSignal,
  mode: DownloadMode
): Promise<DownloadResult> {
  const deadline = performance.now() + SPEED_START_BUDGET_MS;
  const targets = mode === 'light'
    ? [{ ...SPEED_TEST_TARGETS[0], path: '/__down?bytes=' + DOWNLOAD_MODES.light.bytes }]
    : SPEED_TEST_TARGETS;
  let last = downloadFailure('timeout', mode);
  for (const [index, target] of targets.entries()) {
    const remaining = deadline - performance.now();
    if (abortSignal.aborted || remaining <= 0) break;
    last = await measureTargetThroughProxy(
      proxyPort, target, abortSignal, Math.min(remaining, SPEED_CONNECT_TIMEOUT_MS), mode
    );
    last.downloadTest.attempts = index + 1;
    if (last.downloadSpeed > 0) break;
  }
  return last;
}

/**
 * 隔离式节点真实下载速度测试器：
 * 通过临时无 TUN 独立端口（绑定物理网卡）的 Mihomo 子进程串行切换测试节点真实下载速率，
 * 完全不打扰用户当前正在使用的系统代理、TUN 虚拟网卡与活动连接。
 */
export class NodeSpeedTester {
  private activeAbortController: AbortController | null = null;
  private activeProc: ChildProcess | null = null;

  public cancel(): void {
    try {
      this.activeAbortController?.abort();
    } catch {
      // ignore
    }
    try {
      this.activeProc?.kill();
    } catch {
      // ignore
    }
  }

  public async testNodes(
    nodes: ProxyNode[],
    mihomoExePath: string,
    onProgress?: (item: SpeedTestProgress) => void,
    requestedMode: DownloadMode = 'standard'
  ): Promise<Record<string, DownloadResult>> {
    this.cancel();
    const mode = requestedMode === 'light' ? 'light' : 'standard';
    const results: Record<string, DownloadResult> = Object.create(null);
    if (!nodes.length) return results;
    const controller = new AbortController();
    this.activeAbortController = controller;
    const { signal } = controller;
    const publish = (nodeId: string, result: DownloadResult) => {
      if (signal.aborted) return;
      results[nodeId] = result;
      onProgress?.({ nodeId, ...result });
    };
    const failPending = () => {
      for (const { id } of nodes) {
        if (!results[id] && !signal.aborted) publish(id, downloadFailure('core', mode));
      }
      return results;
    };

    let proc: ChildProcess | undefined;
    let tempDir: string | undefined;
    try {
      if (!fs.existsSync(mihomoExePath)) return failPending();
      const mixedPort = await allocateFreePort(19200);
      const apiPort = await allocateFreePort(mixedPort + 1);
      if (signal.aborted) return results;
      const apiSecret = crypto.randomBytes(12).toString('hex');
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-speedtest-'));
      const configPath = path.join(tempDir, 'config.yaml');
      const { yamlText, idToName } = buildSpeedTestMihomoConfig(
        nodes, mixedPort, apiPort, apiSecret, getPhysicalInterfaceName()
      );
      fs.writeFileSync(configPath, yamlText, 'utf8');
      proc = childProcess.spawn(mihomoExePath, ['-d', tempDir, '-f', configPath], {
        stdio: 'ignore', windowsHide: true,
      });
      this.activeProc = proc;
      let exited = false;
      proc.once('error', () => { exited = true; });
      proc.once('exit', () => { exited = true; });

      const apiClient = new MihomoApiClient(apiPort, apiSecret);
      let ready = false;
      for (let i = 0; i < 40 && !signal.aborted && !exited; i++) {
        try {
          await apiClient.getVersion();
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      if (!ready) return failPending();

      for (const { id } of nodes) {
        if (signal.aborted) break;
        const name = idToName.get(id);
        if (!name || exited) {
          publish(id, downloadFailure(exited ? 'core' : 'invalid', mode));
          continue;
        }
        const selected = await apiClient.selectProxy('SPEEDTEST', name).catch(() => false);
        if (signal.aborted) break;
        if (!selected || exited) {
          publish(id, downloadFailure(exited ? 'core' : 'selection', mode));
          continue;
        }
        const result = await measureHttpDownloadThroughProxy(mixedPort, signal, mode)
          .catch(() => downloadFailure('transfer', mode));
        publish(id, exited && result.downloadSpeed < 0 ? downloadFailure('core', mode) : result);
      }
      return results;
    } catch {
      return failPending();
    } finally {
      if (this.activeProc === proc) this.activeProc = null;
      if (this.activeAbortController === controller) this.activeAbortController = null;
      try {
        proc?.kill();
      } catch {
        // 已退出
      }
      if (tempDir) {
        void fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      }
    }
  }
}

export const nodeSpeedTester = new NodeSpeedTester();
