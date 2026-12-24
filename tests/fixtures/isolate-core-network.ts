import { after, mock } from 'node:test';
import { systemProxyManager } from '../../src/main/network/system-proxy';
import { tunServiceManager } from '../../src/main/network/service-manager';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';

// 实机生命周期测试只允许管理自己的临时子进程。不得写入用户代理或调用已安装的系统服务。
export function isolateCoreNetwork() {
  const restore = mock.method(systemProxyManager, 'restoreProxy', async () => true);
  const restoreSync = mock.method(systemProxyManager, 'restoreProxySync', () => true);
  const enable = mock.method(systemProxyManager, 'enableProxy', async () => false);
  const cleanup = mock.method(tunServiceManager, 'cleanupRoutesViaService', async () => true);
  const start = mock.method(tunServiceManager, 'startCoreViaService', async () => ({ ok: false }));
  const stop = mock.method(tunServiceManager, 'stopCoreViaService', async () => false);
  const reload = mock.method(tunServiceManager, 'reloadCoreViaService', async () => ({ ok: false }));
  const heal = mock.method(MihomoProcessManager.prototype, 'autoHealPortCollisions', () => {});
  const healAsync = mock.method(MihomoProcessManager.prototype, 'autoHealPortCollisionsAsync', async () => {});
  const routes = mock.method(MihomoProcessManager.prototype, 'cleanupTunRoutesAsync', async () => {});
  const routesSync = mock.method(MihomoProcessManager.prototype, 'cleanupTunRoutesSync', () => {});
  after(() => {
    for (const fn of [restore, restoreSync, enable, cleanup, start, stop, reload, heal, healAsync, routes, routesSync]) {
      fn.mock.restore();
    }
  });
  return { restore, restoreSync };
}
