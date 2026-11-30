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

interface SpeedTestTarget {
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
const SPEED_CONNECT_TIMEOUT_MS = 6500;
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
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces)) {
      const lower = name.toLowerCase();
      if (
        lower.includes('meta') ||
        lower.includes('wintun') ||
        lower.includes('tun') ||
        lower.includes('tap') ||
        lower.includes('docker') ||
        lower.includes('vmware') ||
        lower.includes('tailscale') ||
        lower.includes('wireguard') ||
        lower.includes('wsl') ||
        lower.includes('vethernet') ||
        lower.includes('loopback')
      ) {
        continue;
      }
      for (const addr of addrs || []) {
        if (
          addr.family === 'IPv4' &&
          !addr.internal &&
          !addr.address.startsWith('198.18.') &&
          !addr.address.startsWith('169.254.')
        ) {
          return name;
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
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
async function measureTargetThroughProxy(
  proxyPort: number,
  target: SpeedTestTarget,
  abortSignal: AbortSignal
): Promise<number> {
  return new Promise<number>((resolve) => {
    if (abortSignal.aborted) return resolve(-1);

    let settled = false;
    let connectSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let connectReq: http.ClientRequest | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;
    let measureTimer: NodeJS.Timeout | null = null;

    let headerParsed = false;
    let headerBuf = Buffer.alloc(0);
    let firstPayloadAt = 0;
    let totalPayloadBytes = 0;

    let lastFailReason = '';
    const finish = (bps: number, reason?: string) => {
      if (settled) return;
      settled = true;
      if (bps < 0 && reason) {
        lastFailReason = reason;
      }
      if (handshakeTimer) clearTimeout(handshakeTimer);
      if (measureTimer) clearTimeout(measureTimer);
      abortSignal.removeEventListener('abort', onAbort);
      try { connectReq?.destroy(); } catch { /* ignore */ }
      try { tlsSocket?.destroy(); } catch { /* ignore */ }
      try { connectSocket?.destroy(); } catch { /* ignore */ }
      if (bps < 0 && lastFailReason) {
        console.warn(`[SpeedTester] 目标 ${target.host} 测速失败: ${lastFailReason}`);
      }
      resolve(bps);
    };

    const finalizeMeasured = () => {
      if (firstPayloadAt <= 0 || totalPayloadBytes <= 0) {
        return finish(-1, '未收到有效响应体数据');
      }
      const elapsed = Date.now() - firstPayloadAt;
      finish(computeDownloadSpeedBps(totalPayloadBytes, elapsed));
    };

    const startPayloadClockIfNeeded = (bytesLen: number) => {
      if (bytesLen <= 0) return;
      if (firstPayloadAt <= 0) {
        firstPayloadAt = Date.now();
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        measureTimer = setTimeout(finalizeMeasured, SPEED_MEASURE_WINDOW_MS);
      }
      totalPayloadBytes += bytesLen;
    };

    const onAbort = () => finish(-1, 'aborted');
    abortSignal.addEventListener('abort', onAbort, { once: true });

    handshakeTimer = setTimeout(() => {
      if (firstPayloadAt > 0) {
        finalizeMeasured();
      } else {
        finish(-1, '握手超时');
      }
    }, SPEED_CONNECT_TIMEOUT_MS);

    connectReq = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.host}:${target.port}`,
      timeout: SPEED_CONNECT_TIMEOUT_MS,
    });

    connectReq.on('timeout', () => finish(-1, 'CONNECT 超时'));
    connectReq.on('error', (err) => finish(-1, `CONNECT 错误: ${err.message}`));

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(-1, `CONNECT 状态码 ${res.statusCode}`);
      }
      connectSocket = socket;

      tlsSocket = tls.connect({
        socket,
        servername: target.host,
        ALPNProtocols: ['http/1.1'],
      });

      tlsSocket.once('error', (err) => {
        if (firstPayloadAt > 0) finalizeMeasured();
        else finish(-1, `TLS 错误: ${err.message}`);
      });

      tlsSocket.once('secureConnect', () => {
        if (settled || abortSignal.aborted) return;
        const httpReq = [
          `GET ${target.path} HTTP/1.1`,
          `Host: ${target.host}`,
          `User-Agent: ${SPEED_TEST_UA}`,
          'Accept: */*',
          'Accept-Encoding: identity',
          'Connection: close',
          '',
          '',
        ].join('\r\n');
        tlsSocket?.write(httpReq);
      });

      tlsSocket.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (!headerParsed) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const sepIdx = headerBuf.indexOf('\r\n\r\n');
          if (sepIdx === -1) {
            if (headerBuf.length > 16384) finish(-1, '响应头过大');
            return;
          }
          const headText = headerBuf.subarray(0, sepIdx).toString('latin1');
          const statusMatch = headText.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
          const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
          if (statusCode < 200 || statusCode >= 400) {
            return finish(-1, `HTTP 状态码 ${statusCode}`);
          }
          headerParsed = true;
          const bodySlice = headerBuf.subarray(sepIdx + 4);
          headerBuf = Buffer.alloc(0);
          startPayloadClockIfNeeded(bodySlice.length);
        } else {
          startPayloadClockIfNeeded(chunk.length);
        }
      });

      tlsSocket.on('end', finalizeMeasured);
      tlsSocket.on('close', finalizeMeasured);
    });

    connectReq.end();
  });
}

async function measureHttpDownloadThroughProxy(
  proxyPort: number,
  abortSignal: AbortSignal
): Promise<number> {
  for (const target of SPEED_TEST_TARGETS) {
    if (abortSignal.aborted) return -1;
    const speed = await measureTargetThroughProxy(proxyPort, target, abortSignal);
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

    try {
      const apiClient = new MihomoApiClient(apiPort, apiSecret);
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (abortController.signal.aborted) break;
        try {
          await apiClient.getVersion();
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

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
        if (!mihomoName) {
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
