import net from 'net';
import { nodeDelayMethod } from '../../services/node/node-utils';
import { execFile } from 'child_process';
import type { MihomoProcessManager } from '../core/mihomo-process';
import { getPreferredPhysicalIPv4 } from '../network/interface-utils';

const SAFE_HOST_REGEX = /^[a-zA-Z0-9._:-]+$/;

export class NetworkTester {
  private mihomoManager: MihomoProcessManager;

  constructor(mihomoManager: MihomoProcessManager) {
    this.mihomoManager = mihomoManager;
  }

  /**
   * 自动发现宿主机真实物理网卡 IPv4 地址 (绕过 TUN / Fake-IP 虚拟网卡劫持)
   */
  private getPhysicalLocalAddress(): string | undefined {
    return getPreferredPhysicalIPv4()?.address;
  }

  /**
   * 1. TCP 握手测速 (TCP Ping)
   * 测量与节点 server:port 建立三次握手的单次 RTT 时间
   */
  public async testTcpDelay(server: string, port: number, timeoutMs = 2500, signal?: AbortSignal): Promise<number> {
    const host = server?.trim();
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || signal?.aborted) return -1;
    const local = net.isIPv6(host) || host.startsWith('127.') ? undefined : this.getPhysicalLocalAddress();

    return new Promise((resolve) => {
      let socket: net.Socket;
      let settled = false;
      const finish = (delay: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        socket?.destroy();
        resolve(delay);
      };
      const cancel = () => finish(-1);
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });

      const connect = (localAddress?: string) => {
        const start = performance.now();
        socket = new net.Socket();
        socket.once('error', (error: NodeJS.ErrnoException) => {
          if (settled) return;
          // 仅本地网卡绑定失败时改用系统路由，两次尝试共用一个截止时间。
          if (localAddress && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH', 'EINVAL'].includes(error.code || '')) {
            socket.destroy();
            connect();
          } else {
            cancel();
          }
        });
        socket.connect({ host, port, localAddress }, () => {
          finish(Math.max(1, Math.round(performance.now() - start)));
        });
      };
      connect(local);
    });
  }

  /**
   * 2. ICMP Ping 测速
   * 使用原生 execFile 替代 shell 拼接，彻底杜绝恶意订阅域名导致的命令注入风险
   */
  public async testIcmpDelay(server: string, timeoutMs = 2000, signal?: AbortSignal): Promise<number> {
    return new Promise((resolve) => {
      if (!server || signal?.aborted) return resolve(-1);

      const cleanHost = server.trim();
      if (!cleanHost || cleanHost.length > 253 || !SAFE_HOST_REGEX.test(cleanHost) || cleanHost.startsWith('-')) {
        return resolve(-1);
      }

      const safeTimeout = Math.max(200, Math.min(10000, Math.floor(timeoutMs)));
      const bin = process.platform === 'win32' ? 'ping.exe' : 'ping';
      const args =
        process.platform === 'win32'
          ? ['-n', '1', '-w', String(safeTimeout), cleanHost]
          : ['-c', '1', '-W', String(Math.max(1, Math.ceil(safeTimeout / 1000))), cleanHost];

      execFile(bin, args, { signal, timeout: safeTimeout + 500, windowsHide: true, encoding: 'buffer' }, (error, stdoutBuf) => {
        if (error || !stdoutBuf) return resolve(-1);
        const stdout = stdoutBuf.toString('latin1');

        const match = stdout.match(/[<=]\s*(\d+(?:\.\d+)?)\s*ms/i);
        if (match && match[1]) {
          return resolve(Math.max(1, Math.round(parseFloat(match[1]))));
        }
        resolve(-1);
      });
    });
  }

  /**
   * 3. CONNECT 代理全链路握手测速 (HTTP URL-Test)
   */
  public async testConnectDelay(
    nodeName: string,
    url: string = 'http://cp.cloudflare.com/generate_204',
    timeoutMs = 3000,
    signal?: AbortSignal
  ): Promise<number> {
    if (!this.mihomoManager.getStatus().running) {
      throw new Error('代理核心尚未启动，无法进行 CONNECT 代理隧道测速');
    }
    return await this.mihomoManager.getApiClient().getProxyDelay(nodeName, url, timeoutMs, signal);
  }

  /**
   * 统一调度测速
   */
  public async testDelay(
    node: { name: string; server: string; port: number; type?: string },
    method: 'TCP' | 'ICMP' | 'CONNECT' = 'TCP',
    timeoutMs = 2500,
    signal?: AbortSignal
  ): Promise<number> {
    if (signal?.aborted) return -1;
    switch (nodeDelayMethod(method, node.type)) {
      case 'ICMP':
        return this.testIcmpDelay(node.server, timeoutMs, signal);
      case 'CONNECT':
        try {
          const delay = await this.testConnectDelay(node.name, undefined, timeoutMs, signal);
          return delay > 0 ? delay : -1;
        } catch {
          return -1;
        }
      case 'TCP':
        return this.testTcpDelay(node.server, node.port, timeoutMs, signal);
      default:
        return -1;
    }
  }
}
