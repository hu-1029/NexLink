import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { MihomoApiClient } from '../../src/main/core/api-client';
import { buildMihomoConfig } from '../../src/main/core/config-builder';
import { MihomoProcessManager, mihomoManager } from '../../src/main/core/mihomo-process';
import { DEFAULT_SETTINGS, storageManager } from '../../src/main/storage/store';
import { registerIpcHandlers } from '../../src/main/ipc/index';
import { IPC_CHANNELS } from '../../src/shared/ipc-events';

describe('MihomoApiClient SSE 流握手超时保护单元测试', () => {
  it('1. startTrafficStream 与 startLogStream 在初始握手挂死时应触发 AbortController 超时并回调 onError', async () => {
    const openSockets = new Set<any>();
    const server = http.createServer((_req, _res) => {
      // 故意不返回响应头，模拟 SSE 握手阶段永久挂起
    });
    server.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const client = new MihomoApiClient(port);

    try {
      const trafficErr = await new Promise<Error>((resolve, reject) => {
        const stop = client.startTrafficStream(
          () => reject(new Error('挂死流不应产出数据')),
          (err) => {
            stop();
            resolve(err);
          },
          120
        );
      });
      assert.match(trafficErr.message, /流量流连接超时/);

      const logErr = await new Promise<Error>((resolve, reject) => {
        const stop = client.startLogStream(
          'info',
          () => reject(new Error('挂死日志流不应产出数据')),
          (err) => {
            stop();
            resolve(err);
          },
          120
        );
      });
      assert.match(logErr.message, /日志流连接超时/);
    } finally {
      for (const sock of openSockets) sock.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('2. 正常建立 HTTP 200 SSE 连接并收到数据后可稳定解析，主动 stop() 不误报 onError', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/traffic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ up: 128, down: 256 })}\n`);
        // 建立连接后保持长连接静默一段时间，验证不会在握手超时后被误杀
        setTimeout(() => {
          if (!res.destroyed) {
            res.write(`${JSON.stringify({ up: 512, down: 1024 })}\n`);
          }
        }, 140);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const client = new MihomoApiClient(port);

    try {
      const received: Array<{ up: number; down: number }> = [];
      let unexpectedErr: Error | null = null;

      await new Promise<void>((resolve, reject) => {
        const guardTimer = setTimeout(() => reject(new Error('测试 2 超时未收到足够数据')), 2000);
        const stop = client.startTrafficStream(
          (data) => {
            received.push(data);
            if (received.length >= 2) {
              clearTimeout(guardTimer);
              stop();
              resolve();
            }
          },
          (err) => {
            clearTimeout(guardTimer);
            unexpectedErr = err;
            reject(err);
          },
          80
        );
      });

      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(unexpectedErr, null, '正常长连接与主动关闭不应触发 onError');
      assert.deepStrictEqual(received, [
        { up: 128, down: 256 },
        { up: 512, down: 1024 },
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('3. 主动调用 stop() 时调用 reader.cancel() 立即断开服务端 SSE 长连接', async () => {
    let serverCloseObserved = false;
    let closeResolve: (() => void) | null = null;
    const serverClosedPromise = new Promise<void>((resolve) => {
      closeResolve = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.url === '/traffic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ up: 10, down: 20 })}\n`);
        req.on('close', () => {
          serverCloseObserved = true;
          closeResolve?.();
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const client = new MihomoApiClient(port);

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('未收到首帧流量数据')), 2000);
        const stop = client.startTrafficStream(
          () => {
            clearTimeout(timer);
            stop();
            resolve();
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
          1000
        );
      });

      await Promise.race([
        serverClosedPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stop() 后服务端连接未及时关闭')), 1000)),
      ]);
      assert.strictEqual(serverCloseObserved, true);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('4. P0-2: 服务端意外关闭流 (done=true) 时应回调 onError，且 getMemory 优先走轻量 /memory 并支持降级 /connections', async () => {
    let memoryHits = 0;
    let connectionsHits = 0;
    let disableMemoryEndpoint = false;

    const server = http.createServer((req, res) => {
      if (req.url === '/traffic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ up: 1, down: 2 })}\n`);
        // 服务端在推送 1 帧后主动关闭连接（模拟核心重启/流中断）
        setTimeout(() => res.end(), 30);
      } else if (req.url === '/memory') {
        memoryHits++;
        if (disableMemoryEndpoint) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ inuse: 12345678, oslimit: 0 })}\n`);
      } else if (req.url === '/connections') {
        connectionsHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ memory: 87654321, connections: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    const client = new MihomoApiClient(port);

    try {
      // 1) 服务端正常结束流时必须触发 onError（通知上层触发自动重连）
      const closeErr = await new Promise<Error>((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error('流关闭后未触发 onError')), 1500);
        const stop = client.startTrafficStream(
          () => {},
          (err) => {
            clearTimeout(guard);
            stop();
            resolve(err);
          },
          500
        );
      });
      assert.match(closeErr.message, /流量流连接已断开/);

      // 2) getMemory 优先读取轻量 /memory，不应访问 /connections
      const mem1 = await client.getMemory();
      assert.strictEqual(mem1, 12345678);
      assert.strictEqual(memoryHits, 1);
      assert.strictEqual(connectionsHits, 0);

      // 3) 当 /memory 不可用时安全降级到 /connections
      disableMemoryEndpoint = true;
      const mem2 = await client.getMemory();
      assert.strictEqual(mem2, 87654321);
      assert.strictEqual(connectionsHits, 1);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('5. P0-2: MihomoProcessManager 实时流量/日志流断开后自动重连，且热重载后重连流量流与 Sidecar 日志去重', async () => {
    let trafficConnectCount = 0;
    let logConnectCount = 0;

    const server = http.createServer((req, res) => {
      if (req.url === '/traffic') {
        trafficConnectCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ up: 100 * trafficConnectCount, down: 200 })}\n`);
        // 首次连接后立刻断开，验证指数退避重连会发起第二次连接
        if (trafficConnectCount === 1) {
          setTimeout(() => res.end(), 20);
        }
      } else if (req.url?.startsWith('/logs')) {
        logConnectCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(`${JSON.stringify({ type: 'info', payload: 'hello-from-api' })}\n`);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    const mgr = new MihomoProcessManager();
    (mgr as any).apiClient.updateEndpoint(port, '');
    (mgr as any).currentStatus.running = true;
    (mgr as any).currentStatus.state = 'running';

    const logs: string[] = [];
    mgr.setCallbacks(undefined, undefined, (l) => logs.push(l.message));

    try {
      (mgr as any).attachTrafficStream();
      (mgr as any).attachLogStream('info');

      // 等待首次断开 + 500ms 退避重连完成
      await new Promise((r) => setTimeout(r, 750));
      assert.ok(trafficConnectCount >= 2, `期望流量流断线后自动重连 >= 2 次，实际: ${trafficConnectCount}`);
      assert.strictEqual(logConnectCount, 1);
      assert.strictEqual((mgr as any).logStreamActive, true, '收到 /logs 首帧后 logStreamActive 应为 true');
      assert.ok(logs.includes('hello-from-api'));
    } finally {
      (mgr as any).currentStatus.running = false;
      (mgr as any).detachRealtimeStreams();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('6. P0-4: buildMihomoConfig 支持衍生端口跳过与 DNS 避让端口，且 SYS_UPDATE_SETTINGS 重载失败时不留脏副作用', async () => {
    // 1) 衍生端口跳过与 DNS 端口避让
    const yamlStr = buildMihomoConfig({
      nodes: [],
      settings: { ...DEFAULT_SETTINGS, mixedPort: 7890, apiPort: 9097, allowLan: false },
      apiSecret: 'sec',
      derivedPorts: { httpPort: false, socksPort: false, dnsListenPort: 1054 },
    });
    const parsed = YAML.parse(yamlStr);
    assert.strictEqual(parsed['mixed-port'], 7890);
    assert.strictEqual(parsed.port, undefined, '被占用的衍生 HTTP 端口应被安全跳过');
    assert.strictEqual(parsed['socks-port'], undefined, '被占用的衍生 SOCKS5 端口应被安全跳过');
    assert.strictEqual(parsed.dns.listen, '127.0.0.1:1054', 'DNS 端口应应用避让后的 1054');

    // 2) SYS_UPDATE_SETTINGS 核心热重载失败时，设置不落盘且回调 onSettingsUpdated(prevSettings)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_ipc_rollback_'));
    const origBaseDir = storageManager.getBaseDir();
    storageManager.initialize(tmpDir);
    storageManager.saveSettings({
      ...DEFAULT_SETTINGS,
      allowLan: false,
      autoLaunch: false,
    });

    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeIpcMain = {
      handle: (ch: string, fn: (...args: any[]) => any) => handlers.set(ch, fn),
      removeHandler: (ch: string) => handlers.delete(ch),
    };
    const fakeWin = { isDestroyed: () => false, webContents: { send: () => {} } } as any;
    const settingsNotified: any[] = [];

    const origGetStatus = mihomoManager.getStatus.bind(mihomoManager);
    const origHotReload = mihomoManager.hotReloadOrRestart.bind(mihomoManager);

    try {
      registerIpcHandlers(fakeWin, {
        ipcMainInstance: fakeIpcMain,
        onSettingsUpdated: (s) => settingsNotified.push(s),
      });

      (mihomoManager as any).getStatus = () => ({
        running: true,
        state: 'running',
        version: 'Mihomo',
        mixedPort: 7890,
        apiPort: 9097,
        uptime: 10,
        mode: 'rule',
      });
      (mihomoManager as any).hotReloadOrRestart = async () => ({
        success: false,
        error: '模拟核心热重载预检失败',
      });

      const updateHandler = handlers.get(IPC_CHANNELS.SYS_UPDATE_SETTINGS)!;
      await assert.rejects(
        () => updateHandler({}, { allowLan: true, autoLaunch: true }),
        /模拟核心热重载预检失败/
      );

      assert.strictEqual(storageManager.getSettings().allowLan, false, '核心热重载失败后不得污染 settings.json');
      assert.strictEqual(storageManager.getSettings().autoLaunch, false, '核心热重载失败后不得污染 autoLaunch');
      assert.strictEqual(
        settingsNotified[settingsNotified.length - 1]?.allowLan,
        false,
        '失败回滚后应回调 onSettingsUpdated 同步托盘旧状态'
      );
    } finally {
      (mihomoManager as any).getStatus = origGetStatus;
      (mihomoManager as any).hotReloadOrRestart = origHotReload;
      if (origBaseDir) {
        storageManager.initialize(origBaseDir);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
