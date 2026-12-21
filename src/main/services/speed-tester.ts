import { ChildProcess, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import YAML from 'yaml';
import type { ProxyNode } from '../../shared/types';
import { MihomoApiClient } from '../core/api-client';
import { isPortAvailable } from '../core/mihomo-process';
import { proxyNodeToMihomo } from '../../services/converter/mihomo-generator';
import { isValidPort, isValidServer } from '../../services/node/node-utils';
import { getPreferredPhysicalIPv4 } from '../network/interface-utils';

export interface SpeedTestTarget {
  host: string;
  port: number;
  path: string;
}

const SPEED_TEST_TARGETS: SpeedTestTarget[] = [
  { host: 'speed.cloudflare.com', port: 443, path: '/__down?bytes=15728640' },
  { host: 'ash-speed.hetzner.com', port: 443, path: '/100MB.bin' },
  { host: 'proof.ovh.net', port: 443, path: '/files/10Mb.dat' },
];
const SPEED_MEASURE_WINDOW_MS = 4000;
const SPEED_CONNECT_TIMEOUT_MS = 4500;
const SPEED_START_BUDGET_MS = 8500;
const MAX_SAMPLE_BYTES = 15 * 1024 * 1024;
const MIN_SAMPLE_BYTES = 64 * 1024;
const SPEED_TEST_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface SpeedTestProgressItem {
  nodeId: string;
  downloadSpeed: number; // bytes/s (-1 on failure)
}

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

function buildSpeedTestMihomoConfig(
  nodes: ProxyNode[],
  mixedPort: number,
  apiPort: number,
  apiSecret: string,
  physicalIface?: string
): { yamlText: string; idToName: Map<string, string> } {
  const proxies: Record<string, any>[] = [];
  const usedNames = new Set<string>(['DIRECT', 'REJECT', 'GLOBAL', 'SPEEDTEST']);
  const idToName = new Map<string, string>();

  for (const node of nodes) {
    if (!node.server || !node.port || !isValidServer(node.server) || !isValidPort(node.port)) {
      continue;
    }
    try {
      const mihomoProxy = proxyNodeToMihomo(node);
      let uniqueName = (mihomoProxy.name || node.name || node.id).trim();
      if (usedNames.has(uniqueName)) {
        let suffix = 2;
        while (usedNames.has(`${uniqueName} (${suffix})`)) suffix++;
        uniqueName = `${uniqueName} (${suffix})`;
      }
      usedNames.add(uniqueName);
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

/**
 * 经本地临时 Mihomo HTTP CONNECT 隧道测量单个目标 URL 的下载吞吐速度 (bytes/s)
 */
export async function measureTargetThroughProxy(
  proxyPort: number,
  target: SpeedTestTarget,
  abortSignal: AbortSignal,
  startTimeoutMs = SPEED_CONNECT_TIMEOUT_MS
): Promise<number> {
  return new Promise<number>((resolve) => {
    if (abortSignal.aborted) return resolve(-1);

    const tunnel = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.host}:${target.port}`,
      agent: false,
    });
    let settled = false;
    let socket: net.Socket | undefined;
    let download: http.ClientRequest | undefined;
    let bytes = 0;
    let start = 0;
    const finish = (speed: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal.removeEventListener('abort', fail);
      download?.destroy();
      socket?.destroy();
      tunnel.destroy();
      resolve(speed);
    };
    const fail = () => finish(-1);
    const measure = () => {
      if (bytes < MIN_SAMPLE_BYTES) return fail();
      finish(computeDownloadSpeedBps(bytes, performance.now() - start));
    };
    let timer = setTimeout(fail, startTimeoutMs);
    abortSignal.addEventListener('abort', fail, { once: true });
    tunnel.once('error', fail);
    tunnel.once('connect', (response, connection) => {
      if (settled || response.statusCode !== 200) {
        connection.destroy();
        return fail();
      }
      socket = connection;
      connection.once('error', fail);
      // 交给 Node 解析 HTTP 分块和完成状态，只计入经 TLS 验证后的响应体。
      download = http.request({
        host: target.host,
        path: target.path,
        headers: {
          'User-Agent': SPEED_TEST_UA,
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
        createConnection: () => tls.connect({
          socket: connection,
          servername: target.host,
          ALPNProtocols: ['http/1.1'],
        }),
      });
      download.once('error', fail);
      download.once('response', (res) => {
        res.once('error', fail);
        if (settled || !isDownloadResponse(res.statusCode, res.headers)) return fail();
        res.on('data', (chunk: Buffer) => {
          if (settled || !chunk.length) return;
          if (!bytes) {
            start = performance.now();
            clearTimeout(timer);
            timer = setTimeout(measure, SPEED_MEASURE_WINDOW_MS);
          }
          bytes += chunk.length;
          if (bytes >= MAX_SAMPLE_BYTES) measure();
        });
        res.once('end', () => res.complete ? measure() : fail());
        res.once('aborted', fail);
      });
      download.end();
    });
    tunnel.end();
  });
}

export function isDownloadResponse(status: number | undefined, headers: http.IncomingHttpHeaders) {
  if (status !== 200 && status !== 206) return false;
  if (/^(text\/|application\/(json|xml|xhtml))/i.test(headers['content-type'] || '')) return false;
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return false;
  return headers['content-length'] === undefined || Number(headers['content-length']) >= MIN_SAMPLE_BYTES;
}

async function measureHttpDownloadThroughProxy(
  proxyPort: number,
  abortSignal: AbortSignal
): Promise<number> {
  const deadline = performance.now() + SPEED_START_BUDGET_MS;
  for (const target of SPEED_TEST_TARGETS) {
    const remaining = deadline - performance.now();
    if (abortSignal.aborted || remaining <= 0) break;
    const speed = await measureTargetThroughProxy(
      proxyPort, target, abortSignal, Math.min(remaining, SPEED_CONNECT_TIMEOUT_MS)
    );
    if (speed > 0) return speed;
  }
  return -1;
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
    onProgress?: (item: SpeedTestProgressItem) => void
  ): Promise<Record<string, number>> {
    this.cancel();

    const results: Record<string, number> = {};
    if (!Array.isArray(nodes) || nodes.length === 0 || !fs.existsSync(mihomoExePath)) {
      for (const n of nodes || []) results[n.id] = -1;
      return results;
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const mixedPort = await allocateFreePort(19200);
    const apiPort = await allocateFreePort(mixedPort + 1);
    if (abortController.signal.aborted) return results;
    const apiSecret = crypto.randomBytes(12).toString('hex');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-speedtest-'));
    const configPath = path.join(tempDir, 'config.yaml');
    const physicalIface = getPhysicalInterfaceName();

    const { yamlText, idToName } = buildSpeedTestMihomoConfig(
      nodes,
      mixedPort,
      apiPort,
      apiSecret,
      physicalIface
    );
    fs.writeFileSync(configPath, yamlText, 'utf8');

    const proc = spawn(mihomoExePath, ['-d', tempDir, '-f', configPath], {
      stdio: 'ignore',
      windowsHide: true,
    });
    this.activeProc = proc;
    let exited = false;
    proc.once('error', () => { exited = true; });
    proc.once('exit', () => { exited = true; });

    try {
      const apiClient = new MihomoApiClient(apiPort, apiSecret);
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (abortController.signal.aborted || exited) break;
        try {
          await apiClient.getVersion();
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      if (abortController.signal.aborted) return results;
      if (!ready) {
        for (const n of nodes) {
          results[n.id] = -1;
          onProgress?.({ nodeId: n.id, downloadSpeed: -1 });
        }
        return results;
      }

      for (const node of nodes) {
        if (abortController.signal.aborted) break;
        const mihomoName = idToName.get(node.id);
        if (!mihomoName || exited) {
          results[node.id] = -1;
          onProgress?.({ nodeId: node.id, downloadSpeed: -1 });
          continue;
        }

        let speed = -1;
        try {
          await apiClient.selectProxy('SPEEDTEST', mihomoName);
          speed = await measureHttpDownloadThroughProxy(mixedPort, abortController.signal);
        } catch {
          speed = -1;
        }

        if (abortController.signal.aborted) break;
        results[node.id] = speed;
        onProgress?.({ nodeId: node.id, downloadSpeed: speed });
      }

      return results;
    } finally {
      if (this.activeProc === proc) {
        this.activeProc = null;
      }
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }, 600);
    }
  }
}

export const nodeSpeedTester = new NodeSpeedTester();
