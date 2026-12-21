import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { DEFAULT_SETTINGS } from '../../src/main/storage/store';
import {
  getCoreStatusUiMeta,
  isCoreTransitioningState,
  resolveCoreLifecycleState,
} from '../../src/shared/core-status';
import type { CoreLifecycleState, CoreStatus } from '../../src/shared/types';
import { isolateCoreNetwork } from '../fixtures/isolate-core-network';

const { restore, restoreSync } = isolateCoreNetwork();

async function allocateFreePort(avoidPorts: number[] = []): Promise<number> {
  for (let i = 0; i < 10; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const assigned = typeof addr === 'object' && addr ? addr.port : 0;
        server.close((err) => (err ? reject(err) : resolve(assigned)));
      });
    });
    if (port > 0 && port <= 65533 && !avoidPorts.includes(port)) {
      return port;
    }
  }
  throw new Error('无法分配到空闲测试端口');
}

describe('核心四态 (stopped / starting / running / stopping) 状态机与展示文案测试', () => {
  it('1. 共享辅助函数正确解析四态并兼容缺失 state 字段的旧状态对象', () => {
    assert.equal(resolveCoreLifecycleState({ running: false }), 'stopped');
    assert.equal(resolveCoreLifecycleState({ running: true }), 'running');
    assert.equal(resolveCoreLifecycleState({ running: false, state: 'starting' }), 'starting');
    assert.equal(resolveCoreLifecycleState({ running: false, state: 'stopping' }), 'stopping');
    assert.equal(resolveCoreLifecycleState({ running: true, state: 'running' }), 'running');
    assert.equal(resolveCoreLifecycleState(null, true), 'running');
    assert.equal(resolveCoreLifecycleState(undefined, false), 'stopped');

    assert.equal(isCoreTransitioningState('starting'), true);
    assert.equal(isCoreTransitioningState('stopping'), true);
    assert.equal(isCoreTransitioningState('running'), false);
    assert.equal(isCoreTransitioningState('stopped'), false);

    const startingMeta = getCoreStatusUiMeta('starting', 'Mihomo v1.19.34');
    assert.equal(startingMeta.titlebarLabel, '核心启动中');
    assert.equal(startingMeta.dashboardBadgeLabel, '核心启动中');
    assert.equal(startingMeta.cardStatusLabel, '启动中');
    assert.equal(startingMeta.sidebarStatusLabel, '启动中');
    assert.equal(startingMeta.settingsBadgeLabel, '启动中');
    assert.equal(startingMeta.trayMenuLabel, '代理内核：启动中');
    assert.equal(startingMeta.isTransitioning, true);

    const runningMeta = getCoreStatusUiMeta('running', 'Mihomo v1.19.34');
    assert.equal(runningMeta.titlebarLabel, '核心运行中');
    assert.equal(runningMeta.dashboardBadgeLabel, '核心正常运行 (Mihomo v1.19.34)');
    assert.equal(runningMeta.cardStatusLabel, '运行中');
    assert.equal(runningMeta.sidebarStatusLabel, '在线');
    assert.equal(runningMeta.trayMenuLabel, '代理内核：运行中');
    assert.equal(runningMeta.isTransitioning, false);

    const stoppingMeta = getCoreStatusUiMeta('stopping', 'Mihomo v1.19.34');
    assert.equal(stoppingMeta.titlebarLabel, '核心关闭中');
    assert.equal(stoppingMeta.dashboardBadgeLabel, '核心关闭中');
    assert.equal(stoppingMeta.cardStatusLabel, '关闭中');
    assert.equal(stoppingMeta.sidebarStatusLabel, '关闭中');
    assert.equal(stoppingMeta.settingsBadgeLabel, '关闭中');
    assert.equal(stoppingMeta.trayMenuLabel, '代理内核：关闭中');
    assert.equal(stoppingMeta.isTransitioning, true);

    const stoppedMeta = getCoreStatusUiMeta('stopped', 'Mihomo v1.19.34');
    assert.equal(stoppedMeta.titlebarLabel, '未连接');
    assert.equal(stoppedMeta.dashboardBadgeLabel, '核心已停止');
    assert.equal(stoppedMeta.cardStatusLabel, '已停止');
    assert.equal(stoppedMeta.sidebarStatusLabel, '离线');
    assert.equal(stoppedMeta.trayMenuLabel, '代理内核：未启动');
    assert.equal(stoppedMeta.isTransitioning, false);
  });

  it('2. 启动前校验/端口占用失败时，MihomoProcessManager 从 starting 安全回落到 stopped', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-state-fail-'));
    const resourcesDir = path.resolve('resources');
    const mgr = new MihomoProcessManager();
    mgr.initialize(tmpDir, resourcesDir);
    (mgr as any).tunPrereqCheckHook = async () => ({
      serviceReady: false,
      isAdmin: false,
      driverOk: true,
    });

    const emittedStates: CoreLifecycleState[] = [];
    mgr.setCallbacks(
      () => {},
      (st: CoreStatus) => {
        emittedStates.push(resolveCoreLifecycleState(st));
      }
    );

    try {
      assert.equal(mgr.getStatus().state, 'stopped');

      // 故意传入非法自定义规则触发 validateMihomoConfig 失败
      const res = await mgr.start({
        nodes: [],
        settings: {
          ...DEFAULT_SETTINGS,
          mixedPort: await allocateFreePort(),
          apiPort: await allocateFreePort(),
          systemProxy: false,
          tunMode: false,
          customRules: ['INVALID_RULE_WITHOUT_COMMA'],
        },
      });

      assert.equal(res.success, false);
      assert.equal(mgr.getStatus().state, 'stopped');
      assert.equal(mgr.getStatus().running, false);
      assert.deepEqual(emittedStates, ['starting', 'stopped']);

      // 在已停止状态下调用 stop() 不应闪烁发出 stopping
      emittedStates.length = 0;
      await mgr.stop();
      assert.equal(mgr.getStatus().state, 'stopped');
      assert.equal(emittedStates.includes('stopping'), false);
      assert.equal(restore.mock.callCount(), 0, '预检失败后停止不得按默认端口恢复系统代理');
      assert.equal(restoreSync.mock.callCount(), 0);
    } finally {
      await mgr.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. 真实启动、重启与停止期间按序推送 starting -> running -> stopping -> starting -> running -> stopping -> stopped', async (t) => {
    const resourcesDir = path.resolve('resources');
    const exePath = path.join(resourcesDir, 'mihomo/mihomo.exe');
    if (process.platform !== 'win32' || !fs.existsSync(exePath)) {
      t.skip('仅在 Windows 且存在 mihomo.exe 时运行实机四态生命周期验证');
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-state-real-'));
    const mgr = new MihomoProcessManager();
    mgr.initialize(tmpDir, resourcesDir);
    (mgr as any).tunPrereqCheckHook = async () => ({
      serviceReady: false,
      isAdmin: false,
      driverOk: true,
    });

    const emitted: Array<{ state: CoreLifecycleState; running: boolean }> = [];
    mgr.setCallbacks(
      () => {},
      (st: CoreStatus) => {
        emitted.push({ state: resolveCoreLifecycleState(st), running: st.running });
      }
    );

    try {
      const mixedPort = await allocateFreePort();
      const apiPort = await allocateFreePort([mixedPort, mixedPort + 1]);

      const startPromise = mgr.start({
        nodes: [],
        settings: {
          ...DEFAULT_SETTINGS,
          mixedPort,
          apiPort,
          systemProxy: false,
          tunMode: false,
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(mgr.getStatus().state, 'starting', '启动过程中 getStatus() 应立即返回 starting');
      assert.equal(mgr.getStatus().running, false);

      const startRes = await startPromise;
      assert.equal(startRes.success, true, `启动失败: ${startRes.error}`);
      assert.equal(mgr.getStatus().state, 'running');
      assert.equal(mgr.getStatus().running, true);
      assert.deepEqual(
        emitted.map((e) => e.state),
        ['starting', 'running']
      );

      // 重启期间应平滑从 stopping -> starting -> running，不在中间闪烁 stopped
      emitted.length = 0;
      const restartRes = await mgr.restart({
        nodes: [],
        settings: {
          ...DEFAULT_SETTINGS,
          mixedPort,
          apiPort,
          systemProxy: false,
          tunMode: false,
        },
      });
      assert.equal(restartRes.success, true, `重启失败: ${restartRes.error}`);
      assert.deepEqual(
        emitted.map((e) => e.state),
        ['stopping', 'starting', 'running']
      );

      // 停止期间应发出 stopping -> stopped
      emitted.length = 0;
      const stopPromise = mgr.stop();
      await Promise.resolve();
      assert.equal(
        mgr.getStatus().state === 'stopping' || emitted.some((e) => e.state === 'stopping'),
        true,
        '停止过程中必须进入 stopping 状态'
      );
      if (mgr.getStatus().state === 'stopping') {
        assert.equal(mgr.getStatus().running, false);
      }

      const stopRes = await stopPromise;
      assert.equal(stopRes, true);
      assert.equal(mgr.getStatus().state, 'stopped');
      assert.equal(mgr.getStatus().running, false);
      assert.deepEqual(
        emitted.map((e) => e.state),
        ['stopping', 'stopped']
      );
    } finally {
      await mgr.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. 渲染端布局与主进程托盘均已接入统一四态展示逻辑', () => {
    const files = [
      'src/renderer/App.tsx',
      'src/renderer/layouts/Titlebar.tsx',
      'src/renderer/layouts/Sidebar.tsx',
      'src/renderer/pages/dashboard/DashboardPage.tsx',
      'src/renderer/pages/settings/SettingsPage.tsx',
      'src/main/index.ts',
    ];
    for (const relPath of files) {
      const content = fs.readFileSync(path.resolve(relPath), 'utf8');
      assert.ok(
        content.includes('resolveCoreLifecycleState'),
        `${relPath} 必须通过 resolveCoreLifecycleState 解析核心四态`
      );
    }
  });
});
