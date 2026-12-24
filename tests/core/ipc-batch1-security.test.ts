import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { getPreferredPhysicalIPv4 } from '../../src/main/network/interface-utils';
import { getPhysicalInterfaceName, measureTargetThroughProxy } from '../../src/main/services/speed-tester';
import {
  previewParseSubscriptionContent,
  registerIpcHandlers,
  resolveCoreLifecyclePayload,
  sanitizeAndValidateSubAddPayload,
  sanitizeAndValidateSubEditPayload,
} from '../../src/main/ipc/index';
import { DEFAULT_SETTINGS, storageManager } from '../../src/main/storage/store';
import { IPC_CHANNELS } from '../../src/shared/ipc-events';

describe('Batch 1 IPC 边界与本地订阅沙箱安全防回归测试', () => {
  it('1. sanitizeAndValidateSubAddPayload: 拒绝 local 订阅传入 url、../ 穿越、及软链接/Junction 逃逸', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_ipc_sub_'));
    const profilesDir = path.join(baseDir, 'profiles');
    const outsideDir = path.join(baseDir, 'outside');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validProfile = path.join(profilesDir, 'valid.txt');
    const outsideSecret = path.join(outsideDir, 'secret.yaml');
    fs.writeFileSync(validProfile, 'vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443#n1', 'utf8');
    fs.writeFileSync(outsideSecret, 'secret: true', 'utf8');

    try {
      // 1) type: 'local' + url -> 必须拒绝
      assert.throws(
        () => sanitizeAndValidateSubAddPayload({ name: 'evil', type: 'local', url: outsideSecret }, baseDir),
        /本地订阅不允许传入 url/
      );

      // 2) type: 'local' + ../ 穿越 -> 必须拒绝
      assert.throws(
        () =>
          sanitizeAndValidateSubAddPayload(
            { name: 'trav', type: 'local', filePath: path.join(profilesDir, '..', 'outside', 'secret.yaml') },
            baseDir
          ),
        /安全拦截/
      );

      // 3) type: 'local' + 软链接 / Windows Junction 逃逸 -> 必须被 realpathSync 拦截
      const linkDir = path.join(profilesDir, 'link-out');
      let linkCreated = false;
      try {
        fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
        linkCreated = true;
      } catch {
        linkCreated = false;
      }
      if (linkCreated) {
        assert.throws(
          () =>
            sanitizeAndValidateSubAddPayload(
              { name: 'sym', type: 'local', filePath: path.join(linkDir, 'secret.yaml') },
              baseDir
            ),
          /安全拦截|逃逸/
        );
      }

      // 4) type: 'remote' + 非 http(s) url 或携带 filePath -> 必须拒绝
      assert.throws(
        () => sanitizeAndValidateSubAddPayload({ name: 'r1', type: 'remote', url: 'file:///C:/Windows/win.ini' }, baseDir),
        /http:\/\/ 或 https:\/\//
      );
      assert.throws(
        () =>
          sanitizeAndValidateSubAddPayload(
            { name: 'r2', type: 'remote', url: 'https://example.com/sub', filePath: validProfile },
            baseDir
          ),
        /远程订阅不允许传入本地 filePath/
      );

      // 5) 合法受控目录文件与合法内联 rawContent 正常放行并规范化为 realPath
      const safeFile = sanitizeAndValidateSubAddPayload(
        { name: 'ok-file', type: 'local', filePath: validProfile },
        baseDir
      );
      assert.strictEqual(safeFile.filePath, fs.realpathSync(validProfile));
      assert.strictEqual(safeFile.url, undefined);

      const safeInline = sanitizeAndValidateSubAddPayload(
        { name: 'ok-inline', type: 'local', rawContent: 'vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443#n1' },
        baseDir
      );
      assert.strictEqual(safeInline.type, 'local');
      assert.ok(safeInline.rawContent);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('2. registerIpcHandlers: SUB_ADD、CORE_START、CORE_RESTART 实际注册的 IPC 处理器拦截非法载荷', async () => {
    const handlers = new Map<string, (event: any, ...args: any[]) => any>();
    const mockIpcMain = {
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
      handle: (channel: string, listener: (event: any, ...args: any[]) => any) => {
        handlers.set(channel, listener);
      },
    };
    const mockWindow = {
      isDestroyed: () => true,
      webContents: { send: () => {} },
    } as any;

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_ipc_handlers_'));
    const prevBaseDir = storageManager.getBaseDir();
    storageManager.initialize(baseDir);

    try {
      registerIpcHandlers(mockWindow, { ipcMainInstance: mockIpcMain });

      const subAddHandler = handlers.get(IPC_CHANNELS.SUB_ADD);
      const coreStartHandler = handlers.get(IPC_CHANNELS.CORE_START);
      const coreRestartHandler = handlers.get(IPC_CHANNELS.CORE_RESTART);
      assert.ok(subAddHandler && coreStartHandler && coreRestartHandler);

      await assert.rejects(
        () => subAddHandler({}, { name: 'evil', type: 'local', url: 'C:\\Windows\\System32\\drivers\\etc\\hosts' }),
        /本地订阅不允许传入 url/
      );

      await assert.rejects(
        () => coreStartHandler({}, 'not-an-object'),
        /必须为对象/
      );

      await assert.rejects(
        () => coreRestartHandler({}, { settings: { mixedPort: 7890, apiPort: 7890 } }),
        /端口冲突/
      );

      await assert.rejects(
        () => coreStartHandler({}, { settings: { mixedPort: 99999 } }),
        /端口非法/
      );
    } finally {
      if (prevBaseDir) {
        storageManager.initialize(prevBaseDir);
      }
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('3. resolveCoreLifecyclePayload: 严格校验节点、端口、模式、布尔开关，合法参数正常合并', () => {
    assert.throws(
      () => resolveCoreLifecyclePayload(['bad'], DEFAULT_SETTINGS, [], {}),
      /必须为对象/
    );
    assert.throws(
      () => resolveCoreLifecyclePayload({ nodes: 'bad' }, DEFAULT_SETTINGS, [], {}),
      /nodes 必须为数组/
    );
    assert.throws(
      () => resolveCoreLifecyclePayload({ nodes: [{ name: 'n', port: 0 }] }, DEFAULT_SETTINGS, [], {}),
      /节点端口非法/
    );
    assert.throws(
      () => resolveCoreLifecyclePayload({ selectedNodeName: 123 }, DEFAULT_SETTINGS, [], {}),
      /selectedNodeName 必须为字符串/
    );
    assert.throws(
      () => resolveCoreLifecyclePayload({ settings: { mode: 'invalid-mode' } }, DEFAULT_SETTINGS, [], {}),
      /非法的代理运行模式/
    );
    assert.throws(
      () => resolveCoreLifecyclePayload({ settings: { tunMode: 'yes' } }, DEFAULT_SETTINGS, [], {}),
      /tunMode 必须为布尔值/
    );

    const resolved = resolveCoreLifecyclePayload(
      { settings: { mixedPort: 7891 }, selectedNodeName: 'HK-01' },
      DEFAULT_SETTINGS,
      [],
      {}
    );
    assert.strictEqual(resolved.settings.mixedPort, 7891);
    assert.strictEqual(resolved.settings.apiPort, DEFAULT_SETTINGS.apiPort);
    assert.strictEqual(resolved.selectedNodeName, 'HK-01');

    const defaulted = resolveCoreLifecyclePayload(undefined, DEFAULT_SETTINGS, [], { selectedNodeName: 'Auto' });
    assert.strictEqual(defaulted.selectedNodeName, 'Auto');
    assert.strictEqual(defaulted.settings.mixedPort, DEFAULT_SETTINGS.mixedPort);
  });

  it('4. sanitizeAndValidateSubEditPayload & SUB_EDIT IPC: 校验订阅 ID、名称长度、URL 协议与更新周期范围', async () => {
    const existingSubs = [
      {
        id: 'sub-remote-1',
        name: '原有远程订阅',
        type: 'remote' as const,
        url: 'https://example.com/sub',
        nodeCount: 2,
        updatedAt: '2026-12-01 10:00',
        status: 'ok' as const,
        autoUpdateInterval: 1440,
      },
      {
        id: 'sub-local-1',
        name: '原有本地订阅',
        type: 'local' as const,
        filePath: 'C:\\mock\\local.txt',
        nodeCount: 1,
        updatedAt: '2026-12-01 10:00',
        status: 'ok' as const,
      },
    ];

    assert.throws(
      () => sanitizeAndValidateSubEditPayload({ id: 'missing', name: 'x' }, existingSubs),
      /未找到 ID/
    );
    assert.throws(
      () => sanitizeAndValidateSubEditPayload({ id: 'sub-remote-1', name: '   ' }, existingSubs),
      /订阅名称不能为空/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-remote-1', name: 'a'.repeat(101), url: 'https://example.com/sub', autoUpdateInterval: 360 },
          existingSubs
        ),
      /长度不能超过/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-remote-1', name: 'test', url: 'file:///C:/Windows/win.ini', autoUpdateInterval: 360 },
          existingSubs
        ),
      /http:\/\/ 或 https:\/\//
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-remote-1', name: 'test', url: 'https://example.com/sub', autoUpdateInterval: 15 },
          existingSubs
        ),
      /自动更新周期/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-remote-1', name: 'test', url: 'https://example.com/sub', autoUpdateInterval: 360.5 },
          existingSubs
        ),
      /整数/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-remote-1', name: 'test', url: 'https://example.com/sub', autoUpdateInterval: 99999 },
          existingSubs
        ),
      /自动更新周期/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-local-1', name: 'local-new', url: 'https://evil.example/sub' },
          existingSubs
        ),
      /本地订阅不允许设置远程 url/
    );
    assert.throws(
      () =>
        sanitizeAndValidateSubEditPayload(
          { id: 'sub-local-1', name: 'local-new', autoUpdateInterval: 360 },
          existingSubs
        ),
      /本地订阅不支持设置自动更新周期/
    );

    const validRemote = sanitizeAndValidateSubEditPayload(
      {
        id: 'sub-remote-1',
        name: '  新名称  ',
        url: ' https://new.example.com/sub?token=1 ',
        autoUpdateInterval: 720,
      },
      existingSubs
    );
    assert.deepStrictEqual(validRemote, {
      id: 'sub-remote-1',
      name: '新名称',
      url: 'https://new.example.com/sub?token=1',
      autoUpdateInterval: 720,
    });

    const validZero = sanitizeAndValidateSubEditPayload(
      { id: 'sub-remote-1', name: '关闭自动更新', autoUpdateInterval: 0 },
      existingSubs
    );
    assert.strictEqual(validZero.autoUpdateInterval, 0);

    // 验证实际注册的 SUB_EDIT IPC 通道也会拦截非法入参
    const handlers = new Map<string, (event: any, ...args: any[]) => any>();
    const mockIpcMain = {
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
      handle: (channel: string, listener: (event: any, ...args: any[]) => any) => {
        handlers.set(channel, listener);
      },
    };
    const mockWindow = {
      isDestroyed: () => true,
      webContents: { send: () => {} },
    } as any;
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_ipc_sub_edit_'));
    const prevBaseDir = storageManager.getBaseDir();
    storageManager.initialize(baseDir);
    try {
      registerIpcHandlers(mockWindow, { ipcMainInstance: mockIpcMain });
      const subEditHandler = handlers.get(IPC_CHANNELS.SUB_EDIT);
      const updateSettingsHandler = handlers.get(IPC_CHANNELS.SYS_UPDATE_SETTINGS);
      assert.ok(subEditHandler && updateSettingsHandler);
      await assert.rejects(
        () => subEditHandler({}, { id: 'non-existent', name: 'test' }),
        /未找到 ID/
      );
      await assert.rejects(
        () => updateSettingsHandler({}, { logLevel: 'trace' }),
        /非法的日志级别/
      );
      const savedWarning = await updateSettingsHandler({}, { logLevel: 'warning' });
      assert.strictEqual(savedWarning.logLevel, 'warning');
    } finally {
      if (prevBaseDir) storageManager.initialize(prevBaseDir);
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('5. previewParseSubscriptionContent & SUB_PREVIEW_PARSE: 正确返回轻量摘要并拦截非字符串及超长载荷', async () => {
    assert.throws(() => previewParseSubscriptionContent(null), /必须为字符串/);
    assert.throws(() => previewParseSubscriptionContent(123), /必须为字符串/);
    assert.throws(() => previewParseSubscriptionContent('a'.repeat(10 * 1024 * 1024 + 1)), /10MB/);

    const emptyRes = previewParseSubscriptionContent('   ');
    assert.deepStrictEqual(emptyRes, { format: 'unknown', count: 0, protocols: [] });

    const yamlPreview = previewParseSubscriptionContent(
      'proxies:\n  - name: HK-01\n    type: vless\n    server: 1.1.1.1\n    port: 443\n    uuid: 11111111-2222-3333-4444-555555555555\n'
    );
    assert.strictEqual(yamlPreview.format, 'clash-yaml');
    assert.strictEqual(yamlPreview.count, 1);
    assert.deepStrictEqual(yamlPreview.protocols, ['VLESS']);
    assert.strictEqual(yamlPreview.firstNodeName, 'HK-01');
    assert.strictEqual('nodes' in yamlPreview, false, '预览结果不得跨 IPC 传输完整 nodes 数组');

    const handlers = new Map<string, (event: any, ...args: any[]) => any>();
    const mockIpcMain = {
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
      handle: (channel: string, listener: (event: any, ...args: any[]) => any) => {
        handlers.set(channel, listener);
      },
    };
    const mockWindow = {
      isDestroyed: () => true,
      webContents: { send: () => {} },
    } as any;
    registerIpcHandlers(mockWindow, { ipcMainInstance: mockIpcMain });
    const previewHandler = handlers.get(IPC_CHANNELS.SUB_PREVIEW_PARSE);
    assert.ok(previewHandler);
    const uriRes = await previewHandler(
      {},
      'vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443#Node-One'
    );
    assert.strictEqual(uriRes.count, 1);
    assert.strictEqual(uriRes.firstNodeName, 'Node-One');
  });

  it('6. getPreferredPhysicalIPv4: 过滤虚拟网卡与无效 IP，按私网段与物理网卡名优先级返回', () => {
    const info = (address: string, internal = false, family: 'IPv4' | 'IPv6' = 'IPv4'): os.NetworkInterfaceInfo =>
      ({
        address,
        netmask: '255.255.255.0',
        family,
        mac: '00:00:00:00:00:00',
        internal,
        cidr: `${address}/24`,
      }) as os.NetworkInterfaceInfo;

    // 包含 Meta/NexLink/vEthernet/WSL/VMware/Docker/utun/Tailscale/ZeroTier/Clash/TAP/198.18.*/169.254.*
    const res1 = getPreferredPhysicalIPv4({
      Loopback: [info('127.0.0.1', true)],
      Meta: [info('198.18.0.1')],
      NexLink: [info('192.168.99.1')],
      'vEthernet (WSL)': [info('172.25.16.1')],
      'VMware Network Adapter VMnet8': [info('192.168.188.1')],
      'Docker Desktop': [info('192.168.65.1')],
      utun3: [info('198.18.0.2')],
      Tailscale: [info('100.64.0.1')],
      'ZeroTier One': [info('10.147.20.1')],
      Clash: [info('198.18.0.5')],
      'TAP-Windows Adapter': [info('10.0.8.2')],
      'Custom LinkLocal': [info('169.254.12.34')],
      'enp3s0': [info('172.16.5.10')],
      'CorpVPN': [info('10.10.1.50')],
      'WLAN': [info('192.168.1.105')],
    });
    assert.deepStrictEqual(res1, { name: 'WLAN', address: '192.168.1.105' });

    // 验证 192.168.* > 10.* > 172.16-31.* 且不误杀 Ethernet
    const res2 = getPreferredPhysicalIPv4({
      'Ethernet': [info('172.20.0.8')],
      'Adapter A': [info('10.2.3.4')],
    });
    assert.deepStrictEqual(res2, { name: 'Adapter A', address: '10.2.3.4' });

    const res3 = getPreferredPhysicalIPv4({
      'Ethernet': [info('172.20.0.8')],
      'PublicOnly': [info('203.0.113.5')],
    });
    assert.deepStrictEqual(res3, { name: 'Ethernet', address: '172.20.0.8' });
  });

  it('7. getPreferredPhysicalIPv4 兜底逻辑与 SYS_GET_LAN_IP / getPhysicalInterfaceName 集成', async () => {
    const info = (address: string, internal = false): os.NetworkInterfaceInfo =>
      ({
        address,
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal,
        cidr: `${address}/24`,
      }) as os.NetworkInterfaceInfo;

    // 所有适配器均在虚拟黑名单内时，回退至首个非回环、非 198.18.* 的外部 IPv4
    const fallback = getPreferredPhysicalIPv4({
      Loopback: [info('127.0.0.1', true)],
      Meta: [info('198.18.0.1')],
      'vEthernet (Default Switch)': [info('172.28.112.1')],
    });
    assert.deepStrictEqual(fallback, { name: 'vEthernet (Default Switch)', address: '172.28.112.1' });

    // 无任何有效 IPv4 时返回 null
    assert.strictEqual(
      getPreferredPhysicalIPv4({
        Loopback: [info('127.0.0.1', true)],
        Meta: [info('198.18.0.1')],
      }),
      null
    );

    // 验证真实调用不会抛异常且 IPC 与 speed-tester 复用正常
    const physicalName = getPhysicalInterfaceName();
    assert.ok(physicalName === undefined || typeof physicalName === 'string');

    const handlers = new Map<string, (event: any, ...args: any[]) => any>();
    const mockIpcMain = {
      removeHandler: (channel: string) => handlers.delete(channel),
      handle: (channel: string, listener: (event: any, ...args: any[]) => any) => {
        handlers.set(channel, listener);
      },
    };
    const mockWindow = { isDestroyed: () => true, webContents: { send: () => {} } } as any;
    registerIpcHandlers(mockWindow, { ipcMainInstance: mockIpcMain });
    const lanIpHandler = handlers.get(IPC_CHANNELS.SYS_GET_LAN_IP);
    assert.ok(lanIpHandler);
    const lanIp = await lanIpHandler({});
    assert.ok(typeof lanIp === 'string' && net.isIPv4(lanIp));
  });

  it('8. measureTargetThroughProxy: abort 后到达的 CONNECT socket 会被立即销毁，无连接泄漏', async () => {
    let serverSocketClosed = false;
    let serverSocketRef: net.Socket | null = null;

    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });

    const connectReceived = new Promise<void>((resolveConnect) => {
      proxyServer.on('connect', (_req, clientSocket) => {
        serverSocketRef = clientSocket;
        clientSocket.resume();
        clientSocket.on('end', () => {
          serverSocketClosed = true;
          clientSocket.destroy();
        });
        clientSocket.on('close', () => {
          serverSocketClosed = true;
        });
        clientSocket.on('error', () => {
          serverSocketClosed = true;
        });
        resolveConnect();
        // 先立刻响应 200 Connection Established，紧邻客户端 abort，触发 connect 与 abort 竞态
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      });
    });

    await new Promise<void>((resolveListen) => {
      proxyServer.listen(0, '127.0.0.1', () => resolveListen());
    });

    const address = proxyServer.address() as net.AddressInfo;
    const controller = new AbortController();

    try {
      const measurePromise = measureTargetThroughProxy(
        address.port,
        { host: 'example.com', port: 443, path: '/' },
        controller.signal
      );

      await connectReceived;
      controller.abort();
      const result = await measurePromise;
      assert.strictEqual(result.downloadSpeed, -1);
      assert.strictEqual(result.downloadTest.end, 'cancelled');

      // 等待连接完全关闭并销毁（不超过 500ms）
      const deadline = Date.now() + 500;
      while (!serverSocketClosed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(serverSocketClosed, true, 'abort 竞态下服务端 CONNECT socket 必须及时关闭断开');
    } finally {
      if (serverSocketRef && !(serverSocketRef as net.Socket).destroyed) {
        (serverSocketRef as net.Socket).destroy();
      }
      await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
    }
  });
});
