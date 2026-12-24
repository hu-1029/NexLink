import React, { useState, useEffect, useRef, Suspense } from 'react';
import { Titlebar } from './layouts/Titlebar';
import { Sidebar, type NavTab } from './layouts/Sidebar';
import { ToastContainer, showToast } from './components/common/Toast';
import { ConfirmDialogContainer } from './components/common/ConfirmDialog';

const DashboardPage = React.lazy(() => import('./pages/dashboard/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const SubscriptionsPage = React.lazy(() => import('./pages/subscriptions/SubscriptionsPage').then((m) => ({ default: m.SubscriptionsPage })));
const NodesPage = React.lazy(() => import('./pages/nodes/NodesPage').then((m) => ({ default: m.NodesPage })));
const ProfilesPage = React.lazy(() => import('./pages/profiles/ProfilesPage').then((m) => ({ default: m.ProfilesPage })));
const TestPage = React.lazy(() => import('./pages/test/TestPage').then((m) => ({ default: m.TestPage })));
const SettingsPage = React.lazy(() => import('./pages/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const LogsPage = React.lazy(() => import('./pages/logs/LogsPage').then((m) => ({ default: m.LogsPage })));
import { selectChainExit, useProxyStore } from './store/useProxyStore';
import { useProfileStore } from './store/useProfileStore';
import { DEFAULT_AUTO_SELECT_INTERVAL_MS } from '../services/node/auto-select';
import { Modal } from './components/common/Modal';
import { Button } from './components/common/Button';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { ArrowUpCircle, CheckCircle2, Shield, RefreshCw, AlertCircle } from 'lucide-react';
import type { UpdateDownloadProgress } from '../shared/types';
import type { AppInfo, AppSettings, CoreStatus, ThemeMode } from '../shared/types';
import { isCoreTransitioningState, resolveCoreLifecycleState } from '../shared/core-status';
import { applyThemeColors, getDefaultColorsForTheme, resolveIsDark } from './utils/themeManager';

function applyThemeToDocument(mode: ThemeMode, systemPrefersDark?: boolean): void {
  document.documentElement.classList.toggle('dark', resolveIsDark(mode, systemPrefersDark));
}

export const App: React.FC = () => {
  const VALID_TABS: NavTab[] = ['dashboard', 'subscriptions', 'nodes', 'profiles', 'test', 'logs', 'settings'];
  const rawTab = new URLSearchParams(window.location.search).get('tab') as NavTab | null;
  const initialTab: NavTab = rawTab && VALID_TABS.includes(rawTab) ? rawTab : 'dashboard';
  const [currentTab, setCurrentTab] = useState<NavTab>(initialTab);
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true
  );
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [coreStatus, setCoreStatus] = useState<CoreStatus>({
    running: false,
    state: 'stopped',
    version: '',
    mixedPort: 7890,
    apiPort: 9097,
    uptime: 0,
    mode: 'rule',
  });
  const isCoreOpInFlightRef = useRef(false);
  const [systemProxy, setSystemProxy] = useState<boolean>(false);
  const [settings, setSettings] = useState<AppSettings>({
    theme: 'dark',
    systemProxy: false,
    logLevel: 'info',
    mixedPort: 7890,
    apiPort: 9097,
    tunMode: false,
    tunStack: 'mixed',
    allowLan: false,
    autoLaunch: false,
    silentStart: false,
  });

  const [isCoreBusy, setIsCoreBusy] = useState<boolean>(false);
  const [downloadedUpdate, setDownloadedUpdate] = useState<UpdateDownloadProgress | null>(null);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false);
  const [isTunServiceModalOpen, setIsTunServiceModalOpen] = useState(false);
  const [isInstallingTunService, setIsInstallingTunService] = useState(false);
  const [tunServiceModalError, setTunServiceModalError] = useState<string | null>(null);

  const nodeCount = useProxyStore((s) => s.nodes.length);
  const setNodes = useProxyStore((s) => s.setNodes);
  const setChains = useProxyStore((s) => s.setChains);
  const activeOutboundMode = useProxyStore((s) => s.activeOutboundMode);
  const autoPaused = useProxyStore(s => s.activeOutboundMode === 'auto' && !s.activeNodeId);
  const autoScope = useProxyStore(s => s.autoScopeSubId);
  const chainUnavailable = useProxyStore(s => s.activeOutboundMode === 'chain' && !selectChainExit(s));
  const subCount = useProfileStore((s) => s.subscriptions.length);
  const setSubscriptions = useProfileStore((s) => s.setSubscriptions);
  const setActiveSubscription = useProfileStore((s) => s.setActiveSubscription);

  // 初始化从 Electron 主进程获取系统与核心状态，加载持久化数据
  useEffect(() => {
    if (window.nexlinkAPI) {
      // 先订阅核心状态推送，再主动拉取一次当前快照，避免订阅空窗期漏状态
      const unsubStatus = window.nexlinkAPI.core.onStatus((status) => {
        setCoreStatus((prev) => {
          if (status.error && status.error !== prev.error) {
            showToast({
              type: 'error',
              title: '代理核心运行异常',
              message: status.error,
              durationMs: 6000,
            });
          }
          return status;
        });
      });

      window.nexlinkAPI.getAppInfo().then(setAppInfo).catch(console.error);
      window.nexlinkAPI.core
        .getStatus()
        .then((status) => {
          if (!isCoreOpInFlightRef.current) {
            setCoreStatus(status);
          }
        })
        .catch(console.error);

      // 加载本地持久化数据 (订阅、节点、设置、状态)
      window.nexlinkAPI.storage
        .loadAll()
        .then((persisted) => {
          if (persisted.subscriptions && persisted.subscriptions.length > 0) {
            setSubscriptions(persisted.subscriptions);
          }
          if (persisted.nodes && persisted.nodes.length > 0) {
            setNodes(persisted.nodes);
          }
          if (persisted.settings) {
            setSettings((prev) => ({ ...prev, ...persisted.settings }));
            if (Array.isArray(persisted.settings.proxyChains)) {
              setChains(persisted.settings.proxyChains);
            }
          }
          if (
            persisted.state?.activeNodeId ||
            persisted.state?.selectedNodeName ||
            persisted.state?.outboundMode ||
            persisted.state?.autoScopeSubId
          ) {
            useProxyStore
              .getState()
              .hydrateActiveNode(
                persisted.state.activeNodeId || '',
                persisted.state.selectedNodeName,
                persisted.state.outboundMode,
                persisted.state.autoScopeSubId,
                persisted.state.activeChainId
              );
          }
          if (persisted.state?.activeSubscriptionId) {
            setActiveSubscription(persisted.state.activeSubscriptionId);
          }
          if (persisted.settings) {
            if (persisted.settings.theme) {
              setTheme(persisted.settings.theme);
              applyThemeToDocument(persisted.settings.theme);
            }
            if (persisted.settings.customBg && persisted.settings.customFg) {
              applyThemeColors(persisted.settings.customBg, persisted.settings.customFg);
            }
            if (typeof persisted.settings.systemProxy === 'boolean') {
              setSystemProxy(persisted.settings.systemProxy);
            }
            if (persisted.settings.mode) {
              setCoreStatus((prev) => ({ ...prev, mode: persisted.settings.mode! }));
            }
          }
        })
        .catch(console.error);

      // 监听主进程后台调度、托盘操作与数据同步事件
      const unsubProgress = window.nexlinkAPI.subscriptions.onRefreshProgress(
        useProfileStore.getState().applyRefreshProgress
      );
      const unsubSync = window.nexlinkAPI.storage.onSync((data) => {
        setSubscriptions(data.subscriptions);
        setNodes(data.nodes);
        if (data.settings?.proxyChains) setChains(data.settings.proxyChains);
        if (
          data.state?.activeNodeId ||
          data.state?.selectedNodeName ||
          data.state?.outboundMode ||
          data.state?.autoScopeSubId
        ) {
          useProxyStore
            .getState()
            .hydrateActiveNode(
              data.state.activeNodeId || '',
              data.state.selectedNodeName,
              data.state.outboundMode,
              data.state.autoScopeSubId,
              data.state.activeChainId
            );
        }
        if (data.settings) {
          setSettings((prev) => ({ ...prev, ...data.settings }));
          if (typeof data.settings.systemProxy === 'boolean') {
            setSystemProxy(data.settings.systemProxy);
          }
          if (data.settings.mode) {
            setCoreStatus((prev) => ({ ...prev, mode: data.settings.mode! }));
          }
        }
      });

      const unsubUpdate = window.nexlinkAPI?.updater?.onUpdateStatus?.((status) => {
        setDownloadedUpdate((prev) => {
          // 若已有已下载就绪的安装包，避免普通网络错误覆盖掉就绪状态
          if (status.status === 'error' && prev?.status === 'downloaded') {
            return prev;
          }
          return status;
        });
        if (status.status === 'downloaded') {
          console.log('[App] 自动下载更新完毕，弹出安装确认弹窗:', status);
          setIsUpdateModalOpen(true);
        }
      });

      // 主动拉取一次主进程当前更新状态快照（覆盖启动竞态、窗口重载及重启后恢复“稍后安装”的已下载新版）
      window.nexlinkAPI?.updater
        ?.getState?.()
        .then((state) => {
          if (state) {
            setDownloadedUpdate((prev) => prev || state);
          }
        })
        .catch(() => {});

      return () => {
        unsubStatus?.();
        unsubProgress();
        unsubSync?.();
        unsubUpdate?.();
      };
    }
  }, [setNodes, setSubscriptions, setActiveSubscription, setChains]);

  // 全局快捷键监听：按下 Ctrl+V 时若不在订阅页，自动切换至订阅管理中心
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) {
        if (currentTab !== 'subscriptions') {
          // 如果当前不是输入框在打字，则自动跳转至订阅管理中心
          const activeTag = document.activeElement?.tagName.toLowerCase();
          if (activeTag !== 'input' && activeTag !== 'textarea') {
            setCurrentTab('subscriptions');
          }
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [currentTab]);

  const handleSetTheme = (newTheme: ThemeMode) => {
    const latestSystemDark =
      newTheme === 'system' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : systemDark;
    if (latestSystemDark !== systemDark) {
      setSystemDark(latestSystemDark);
    }
    const isDark = resolveIsDark(newTheme, latestSystemDark);
    const defaults = getDefaultColorsForTheme(isDark ? 'dark' : 'light');
    setTheme(newTheme);
    document.documentElement.classList.toggle('dark', isDark);
    applyThemeColors(defaults.bg, defaults.fg);
    setSettings((prev) => ({ ...prev, theme: newTheme, customBg: defaults.bg, customFg: defaults.fg }));
    window.nexlinkAPI?.system
      .updateSettings({ theme: newTheme, customBg: defaults.bg, customFg: defaults.fg })
      .catch(console.error);
  };

  const handleToggleTheme = () => {
    const currentlyDark = resolveIsDark(theme, systemDark);
    handleSetTheme(currentlyDark ? 'light' : 'dark');
  };

  // 切换到仪表盘时同步刷新核心状态（确保运行时长等动态指标实时准确）
  useEffect(() => {
    if (currentTab === 'dashboard' && window.nexlinkAPI?.core?.getStatus) {
      window.nexlinkAPI.core
        .getStatus()
        .then((status) => {
          if (!isCoreOpInFlightRef.current) {
            setCoreStatus(status);
          }
        })
        .catch(() => {});
    }
  }, [currentTab]);

  // 智能优选与故障转移全局定时巡检（每 2 分钟执行一次真实测速，最小化到托盘或切换页面不中断）
  useEffect(() => {
    if (activeOutboundMode !== 'auto' || autoPaused || !coreStatus.running) {
      return;
    }

    const warmupTimer = setTimeout(() => {
      const store = useProxyStore.getState();
      if (store.activeOutboundMode !== 'auto') return;
      if (store.lastAutoTestAt && Date.now() - store.lastAutoTestAt < 10_000) return;
      void store.runAutoSelectCheck({ reason: 'interval', coreRunning: true });
    }, 2500);

    const intervalTimer = setInterval(() => {
      const store = useProxyStore.getState();
      if (store.activeOutboundMode !== 'auto') return;
      void store.runAutoSelectCheck({ reason: 'interval', coreRunning: true });
    }, DEFAULT_AUTO_SELECT_INTERVAL_MS);

    return () => {
      clearTimeout(warmupTimer);
      clearInterval(intervalTimer);
    };
  }, [activeOutboundMode, autoPaused, coreStatus.running]);

  // 监听系统深色/浅色动态变更 (当处于跟随系统模式时即时响应)
  useEffect(() => {
    if (theme === 'system' && typeof window.matchMedia === 'function') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      const currentDark = mediaQuery.matches;
      if (currentDark !== systemDark) {
        setSystemDark(currentDark);
      }
      applyThemeToDocument('system', currentDark);

      const listener = (e: MediaQueryListEvent) => {
        setSystemDark(e.matches);
        document.documentElement.classList.toggle('dark', e.matches);
        const nextDefaults = getDefaultColorsForTheme(e.matches ? 'dark' : 'light');
        applyThemeColors(nextDefaults.bg, nextDefaults.fg);
      };
      mediaQuery.addEventListener('change', listener);
      return () => mediaQuery.removeEventListener('change', listener);
    }
    applyThemeToDocument(theme, systemDark);
  }, [theme, systemDark]);

  const handleToggleTun = async (val: boolean) => {
    if (!window.nexlinkAPI?.system) {
      setSettings((prev) => ({ ...prev, tunMode: val }));
      return;
    }

    if (!val) {
      setSettings((prev) => ({ ...prev, tunMode: false }));
      try {
        const updated = await window.nexlinkAPI.system.updateSettings({ tunMode: false });
        if (updated) setSettings((prev) => ({ ...prev, ...updated }));
      } catch (err: any) {
        console.error('关闭 TUN 模式失败:', err);
      }
      return;
    }

    try {
      const check = await window.nexlinkAPI.system.checkAdmin();
      if (!check.canEnableTun) {
        // 对标 Clash Verge Rev：未安装服务模式时弹出一次性安装服务引导，免除后续管理员重启
        setTunServiceModalError(null);
        setIsTunServiceModalOpen(true);
        return;
      }

      // 确保 wintun.dll 驱动已下载就绪
      if (window.nexlinkAPI.system.downloadWintun) {
        const drv = await window.nexlinkAPI.system.downloadWintun();
        if (!drv.ok) {
          showToast({
            type: 'error',
            title: '驱动下载失败',
            message: `虚拟网卡驱动 (wintun.dll) 自动下载失败：${drv.error || '请检查网络连接或开启系统代理后重试'}`,
          });
          return;
        }
      }

      setSettings((prev) => ({ ...prev, tunMode: true }));
      const updated = await window.nexlinkAPI.system.updateSettings({ tunMode: true });
      if (updated) setSettings((prev) => ({ ...prev, ...updated }));
    } catch (err: any) {
      console.error('开启 TUN 模式失败:', err);
      showToast({
        type: 'error',
        title: '开启 TUN 模式失败',
        message: String(err?.message || err),
      });
    }
  };

  const handleInstallTunServiceAndEnable = async () => {
    if (!window.nexlinkAPI?.system?.installTunService) return;
    setIsInstallingTunService(true);
    setTunServiceModalError(null);
    try {
      const installRes = await window.nexlinkAPI.system.installTunService();
      if (!installRes.success) {
        setTunServiceModalError(installRes.error || '虚拟网卡服务安装失败');
        return;
      }

      if (window.nexlinkAPI.system.downloadWintun) {
        const drv = await window.nexlinkAPI.system.downloadWintun();
        if (!drv.ok) {
          setTunServiceModalError(`服务已安装，但 wintun.dll 驱动部署失败：${drv.error || '未知错误'}`);
          return;
        }
      }

      const updated = await window.nexlinkAPI.system.updateSettings({ tunMode: true });
      if (updated) setSettings((prev) => ({ ...prev, ...updated }));
      window.dispatchEvent(new CustomEvent('nexlink:tun-infra-changed'));
      setIsTunServiceModalOpen(false);
    } catch (err: any) {
      setTunServiceModalError(err?.message || '安装虚拟网卡服务异常');
    } finally {
      setIsInstallingTunService(false);
    }
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const snapshot = settings;
    setSettings((prev) => ({ ...prev, ...patch }));
    if (typeof patch.systemProxy === 'boolean') {
      setSystemProxy(patch.systemProxy);
    }
    if (window.nexlinkAPI?.system) {
      try {
        const updated = await window.nexlinkAPI.system.updateSettings(patch);
        if (updated) {
          setSettings((prev) => ({ ...prev, ...updated }));
          if (typeof updated.systemProxy === 'boolean') setSystemProxy(updated.systemProxy);
        }
      } catch (err: any) {
        console.error('即时保存设置失败:', err);
        setSettings(snapshot);
        setSystemProxy(Boolean(snapshot.systemProxy));
        showToast({
          type: 'error',
          title: '设置保存失败',
          message: err?.message || '保存设置或热重载失败，已自动回滚原配置',
        });
      }
    }
  };

  const handleToggleSystemProxy = async () => {
    const prev = systemProxy;
    const next = !prev;
    setSystemProxy(next);
    setSettings((s) => ({ ...s, systemProxy: next }));
    if (window.nexlinkAPI?.system) {
      try {
        const ok = await window.nexlinkAPI.system.setProxy(next);
        if (ok === false) {
          setSystemProxy(prev);
          setSettings((s) => ({ ...s, systemProxy: prev }));
          if (next) {
            showToast({
              type: 'warning',
              title: '无法开启系统代理',
              message: '代理核心尚未运行，请先启动核心后再开启系统代理。',
            });
          }
        }
      } catch (err: any) {
        setSystemProxy(prev);
        setSettings((s) => ({ ...s, systemProxy: prev }));
        console.error('切换系统代理失败:', err);
        showToast({
          type: 'error',
          title: '切换系统代理失败',
          message: err?.message || '设置系统代理时发生异常，已恢复原状态',
        });
      }
    }
  };

  const handleResetSystemProxy = async () => {
    setSystemProxy(false);
    setSettings((s) => ({ ...s, systemProxy: false }));
  };

  const resolveSelectedOutboundName = (): string | undefined => {
    const store = useProxyStore.getState();
    if (store.activeOutboundMode !== 'node') return store.selectedOutboundName || undefined;
    const activeNode = store.nodes.find((n) => n.id === store.activeNodeId) || store.nodes[0];
    return activeNode?.name || store.selectedOutboundName || undefined;
  };

  const handleToggleCore = async () => {
    const currentCoreState = resolveCoreLifecycleState(coreStatus);
    if (isCoreBusy || isCoreTransitioningState(currentCoreState)) return;
    if (!window.nexlinkAPI?.core) {
      setCoreStatus((prev) => {
        const nextRunning = !prev.running;
        return {
          ...prev,
          running: nextRunning,
          state: nextRunning ? 'running' : 'stopped',
          ...(nextRunning ? {} : { tunActive: false }),
        };
      });
      return;
    }
    const isStoppingAction = coreStatus.running;
    isCoreOpInFlightRef.current = true;
    setIsCoreBusy(true);
    setCoreStatus((prev) => ({
      ...prev,
      running: false,
      tunActive: false,
      state: isStoppingAction ? 'stopping' : 'starting',
    }));
    try {
      if (isStoppingAction) {
        await window.nexlinkAPI.core.stop();
        const status = await window.nexlinkAPI.core.getStatus();
        setCoreStatus(status);
      } else {
        const res = await window.nexlinkAPI.core.start({
          nodes: useProxyStore.getState().nodes,
          selectedNodeName: resolveSelectedOutboundName(),
        });
        const status = await window.nexlinkAPI.core.getStatus();
        setCoreStatus(status);
        if (!res.success) {
          showToast({ type: 'error', title: '核心启动失败', message: res.error || '请检查节点或端口配置' });
        } else if (res.warning) {
          showToast({
            type: 'warning',
            title: 'TUN 模式已安全降级',
            message: res.warning,
            durationMs: 5000,
          });
        }
      }
    } catch (err: any) {
      const status = await window.nexlinkAPI.core.getStatus().catch(() => null);
      if (status) {
        setCoreStatus(status);
      } else {
        setCoreStatus((prev) => ({ ...prev, running: false, state: 'stopped', tunActive: false }));
      }
      showToast({ type: 'error', title: '核心操作异常', message: err?.message || '未知错误' });
    } finally {
      isCoreOpInFlightRef.current = false;
      setIsCoreBusy(false);
    }
  };

  const handleRestartCore = async () => {
    const currentCoreState = resolveCoreLifecycleState(coreStatus);
    if (isCoreBusy || isCoreTransitioningState(currentCoreState) || !window.nexlinkAPI?.core) return;
    isCoreOpInFlightRef.current = true;
    setIsCoreBusy(true);
    setCoreStatus((prev) => ({
      ...prev,
      running: false,
      tunActive: false,
      state: prev.running ? 'stopping' : 'starting',
    }));
    try {
      const res = await window.nexlinkAPI.core.restart({
        nodes: useProxyStore.getState().nodes,
        selectedNodeName: resolveSelectedOutboundName(),
      });
      const status = await window.nexlinkAPI.core.getStatus();
      setCoreStatus(status);
      if (!res.success) {
        showToast({ type: 'error', title: '核心重启失败', message: res.error || '未知错误' });
      } else if (res.warning) {
        showToast({
          type: 'warning',
          title: '代理核心已重启（TUN 已降级）',
          message: res.warning,
          durationMs: 5000,
        });
      } else {
        showToast({ type: 'success', title: '代理核心已重启', durationMs: 2500 });
      }
    } catch (err: any) {
      const status = await window.nexlinkAPI.core.getStatus().catch(() => null);
      if (status) {
        setCoreStatus(status);
      } else {
        setCoreStatus((prev) => ({ ...prev, running: false, state: 'stopped', tunActive: false }));
      }
      showToast({ type: 'error', title: '核心重启异常', message: err?.message || '未知错误' });
    } finally {
      isCoreOpInFlightRef.current = false;
      setIsCoreBusy(false);
    }
  };

  const handleSetMode = async (mode: 'rule' | 'global' | 'direct') => {
    const prevMode = coreStatus.mode;
    setCoreStatus((prev) => ({ ...prev, mode }));
    if (window.nexlinkAPI?.core) {
      try {
        const ok = await window.nexlinkAPI.core.setMode(mode);
        if (ok === false) {
          setCoreStatus((prev) => ({ ...prev, mode: prevMode }));
          showToast({
            type: 'error',
            title: '切换代理模式失败',
            message: '未能将代理模式同步至核心，已恢复原模式',
          });
        }
      } catch (err: any) {
        setCoreStatus((prev) => ({ ...prev, mode: prevMode }));
        showToast({
          type: 'error',
          title: '切换代理模式失败',
          message: err?.message || '请确认代理核心运行状态后重试',
        });
      }
    }
  };

  const hasReadyUpdate = downloadedUpdate?.status === 'downloaded';
  const readyUpdateVersion = downloadedUpdate?.updateInfo?.latestVersion;

  return (
    <div
      className={`w-screen h-screen flex flex-col ${
        resolveIsDark(theme, systemDark) ? 'dark bg-[#0e1117] text-slate-100' : 'bg-[#f2f4f8] text-slate-800'
      }`}
    >
      {/* 现代 Windows 无边框原生标题栏 */}
      <Titlebar
        theme={theme}
        systemDark={systemDark}
        onToggleTheme={handleToggleTheme}
        coreRunning={coreStatus.running}
        coreState={coreStatus.state}
        systemProxy={systemProxy}
        appVersion={appInfo?.version}
        hasReadyUpdate={hasReadyUpdate}
        readyUpdateVersion={readyUpdateVersion}
        onOpenUpdateModal={() => setIsUpdateModalOpen(true)}
      />

      {/* 主体工作区 */}
      <div className="flex-1 flex overflow-hidden">
        {/* 左侧侧边导航栏 */}
        <Sidebar
          currentTab={currentTab}
          onSelectTab={setCurrentTab}
          nodeCount={nodeCount}
          subCount={subCount}
          coreRunning={coreStatus.running}
          coreState={coreStatus.state}
          hasReadyUpdate={hasReadyUpdate}
        />

        {/* 右侧主视窗内容区 */}
        <main className="flex-1 h-[calc(100vh-2.5rem)] overflow-y-auto p-6">
          {autoPaused && (
            <div role="alert" className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">
              智能优选已暂停。当前范围没有可用节点，请恢复订阅或在节点管理中重新选择出站。
              {autoScope !== 'all' && (
                <button className="ml-2 font-semibold underline" onClick={() => {
                  setCurrentTab('nodes');
                  useProxyStore.getState().setSubscriptionFilter('all');
                }}>
                  切换到全部已启用并优选
                </button>
              )}
            </div>
          )}
          {chainUnavailable && (
            <div role="alert" className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">
              当前代理链已停用、被删除或缺少节点，无法继续使用。请在节点管理中修复代理链或选择其他出站。
            </div>
          )}
          <ErrorBoundary resetKey={currentTab} onReset={() => setCurrentTab('dashboard')}>
            <Suspense
              fallback={
                <div className="flex items-center justify-center h-full text-slate-400">
                  <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
                </div>
              }
            >
            {currentTab === 'dashboard' && (
              <DashboardPage
                coreStatus={coreStatus}
                systemProxy={systemProxy}
                settings={settings}
                onToggleTun={handleToggleTun}
                onUpdateSettings={handleUpdateSettings}
                onToggleCore={handleToggleCore}
                onToggleProxy={handleToggleSystemProxy}
                onResetProxy={handleResetSystemProxy}
                onNavigateToNodes={() => setCurrentTab('nodes')}
                onNavigateToProfiles={() => setCurrentTab('profiles')}
                onNavigateToTest={() => setCurrentTab('test')}
                onRestartCore={handleRestartCore}
                onChangeMode={handleSetMode}
              />
            )}

            {((currentTab as any) === 'subscriptions' || (currentTab as any) === 'import') && (
              <SubscriptionsPage />
            )}

            {currentTab === 'nodes' && <NodesPage coreRunning={coreStatus.running} />}

            {currentTab === 'profiles' && <ProfilesPage />}

            {currentTab === 'test' && <TestPage />}

            {currentTab === 'logs' && (
              <LogsPage
                logLevel={settings.logLevel}
                onOpenSettings={() => setCurrentTab('settings')}
              />
            )}

            {currentTab === 'settings' && (
              <SettingsPage
                theme={theme}
                onToggleTheme={handleToggleTheme}
                onSelectTheme={handleSetTheme}
                systemProxy={systemProxy}
                onToggleProxy={handleToggleSystemProxy}
                coreRunning={coreStatus.running}
                coreLifecycleState={coreStatus.state}
                onToggleCore={handleToggleCore}
                onRestartCore={handleRestartCore}
                settings={settings}
                appVersion={appInfo?.version}
                coreVersion={coreStatus.version}
                downloadedUpdate={downloadedUpdate}
                onToggleTun={handleToggleTun}
                onUpdateSettings={handleUpdateSettings}
              />
            )}
          </Suspense>
          </ErrorBoundary>
        </main>
        <ToastContainer />
        <ConfirmDialogContainer />

        {/* 自动更新就绪全局弹窗 (后台静默下载完成后弹出询问用户是否立即安装) */}
        <Modal
          isOpen={isUpdateModalOpen}
          onClose={() => setIsUpdateModalOpen(false)}
          title="NexLink 自动更新就绪"
          maxWidth="md"
          footer={
            <div className="flex items-center justify-between w-full">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setIsUpdateModalOpen(false)}
                className="text-xs"
              >
                稍后安装
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={async () => {
                  const res = await window.nexlinkAPI?.updater?.installUpdate();
                  if (res && !res.success) {
                    showToast({
                      type: 'error',
                      title: '启动更新安装程序失败',
                      message: res.error || '启动更新安装程序失败',
                    });
                  }
                }}
                className="text-xs px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1.5"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                立即安装并重启
              </Button>
            </div>
          }
        >
          <div className="flex flex-col gap-3 py-1">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                <ArrowUpCircle className="w-6 h-6" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                  新版本 v{downloadedUpdate?.updateInfo?.latestVersion || '最新版'} 已自动下载就绪
                </h4>
                <p className="text-xs text-slate-400 mt-0.5">
                  NexLink 已在后台自动下载好最新安装包，是否立即退出应用并启动更新安装？
                </p>
              </div>
            </div>

            {downloadedUpdate?.updateInfo?.releaseNotes && (
              <div className="p-3 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-200 dark:border-white/10 text-xs text-slate-600 dark:text-slate-300 max-h-36 overflow-y-auto leading-relaxed whitespace-pre-wrap font-sans">
                <span className="font-bold text-slate-700 dark:text-slate-200 block mb-1">本次更新特性：</span>
                {downloadedUpdate.updateInfo.releaseNotes}
              </div>
            )}
          </div>
        </Modal>

        {/* 首次启用 TUN 虚拟网卡服务一键配置引导弹窗 */}
        <Modal
          isOpen={isTunServiceModalOpen}
          onClose={() => {
            if (!isInstallingTunService) setIsTunServiceModalOpen(false);
          }}
          title="启用虚拟网卡 (TUN) 模式"
          maxWidth="md"
          footer={
            <div className="flex items-center justify-between w-full gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={isInstallingTunService}
                onClick={async () => {
                  setIsTunServiceModalOpen(false);
                  await window.nexlinkAPI?.system?.restartAsAdmin?.();
                }}
                className="text-xs"
              >
                临时以管理员重启
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isInstallingTunService}
                  onClick={() => setIsTunServiceModalOpen(false)}
                  className="text-xs"
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={isInstallingTunService}
                  onClick={handleInstallTunServiceAndEnable}
                  className="text-xs px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-bold flex items-center gap-1.5"
                >
                  {isInstallingTunService ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Shield className="w-3.5 h-3.5" />
                  )}
                  {isInstallingTunService ? '正在配置服务...' : '一键开启虚拟网卡'}
                </Button>
              </div>
            </div>
          }
        >
          <div className="flex flex-col gap-3 py-1">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                <Shield className="w-5 h-5" />
              </div>
              <div className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                <h4 className="text-sm font-bold text-slate-900 dark:text-white mb-1">
                  安装虚拟网卡服务
                </h4>
                <p>
                  首次启用虚拟网卡需要安装后台服务组件。配置完成后即可直接接管系统网络流量，日常开关 TUN 无需管理员权限。
                </p>
              </div>
            </div>

            {tunServiceModalError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/20 text-xs text-rose-600 dark:text-rose-400 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{tunServiceModalError}</span>
              </div>
            )}
          </div>
        </Modal>
      </div>
    </div>
  );
};

export default App;
