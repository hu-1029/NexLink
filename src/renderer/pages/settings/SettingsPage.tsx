import React, { useState, useEffect, useRef } from 'react';
import { Card } from '../../components/common/Card';
import { Button } from '../../components/common/Button';
import { Switch } from '../../components/common/Switch';
import { showToast } from '../../components/common/Toast';
import { confirmDialog } from '../../components/common/ConfirmDialog';
import {
  Cpu,
  Laptop,
  Moon,
  Network,
  RefreshCw,
  Shield,
  Sun,
  Zap,
  AppWindow,
  ArrowUpCircle,
  Download,
  ExternalLink,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import type {
  AppSettings,
  CoreLifecycleState,
  ThemeMode,
  TunServiceStatus,
  UpdateDownloadProgress,
  WintunDriverStatus,
} from '../../../shared/types';
import { getCoreStatusUiMeta, resolveCoreLifecycleState } from '../../../shared/core-status';
import { getCoreStatusStyles } from '../../utils/coreStatusStyle';
import { applyThemeColors, getDefaultColorsForTheme } from '../../utils/themeManager';
import { useAppUpdater } from './useAppUpdater';
import { UwpExemptModal } from './UwpExemptModal';
import { DownloadPromptModal } from './DownloadPromptModal';

interface SettingsPageProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSelectTheme?: (mode: ThemeMode) => void;
  systemProxy: boolean;
  onToggleProxy: () => void;
  coreRunning: boolean;
  coreLifecycleState?: CoreLifecycleState;
  onToggleCore: () => void;
  onRestartCore?: () => void;
  settings?: AppSettings;
  appVersion?: string;
  coreVersion?: string;
  downloadedUpdate?: UpdateDownloadProgress | null;
  onToggleTun?: (val: boolean) => void;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({
  theme,
  onToggleTheme,
  onSelectTheme,
  systemProxy,
  onToggleProxy,
  coreRunning,
  coreLifecycleState,
  onToggleCore,
  onRestartCore,
  settings,
  appVersion,
  coreVersion,
  downloadedUpdate,
  onToggleTun,
  onUpdateSettings,
}) => {
  const resolvedCoreState = resolveCoreLifecycleState({
    running: coreRunning,
    state: coreLifecycleState,
  });
  const coreMeta = getCoreStatusUiMeta(resolvedCoreState);
  const coreStyles = getCoreStatusStyles(resolvedCoreState);
  const [tunMode, setTunMode] = useState(settings?.tunMode || false);
  const [autoLaunch, setAutoLaunch] = useState(settings?.autoLaunch || false);
  const [silentStart, setSilentStart] = useState(settings?.silentStart || false);
  const [mixedPort, setMixedPort] = useState(settings?.mixedPort || 7890);
  const [apiPort, setApiPort] = useState(settings?.apiPort || 9097);
  const [ipv6Enabled, setIpv6Enabled] = useState(Boolean(settings?.ipv6));
  const [tunStack, setTunStack] = useState<'mixed' | 'gvisor' | 'system'>(settings?.tunStack || 'mixed');
  const [tunServiceStatus, setTunServiceStatus] = useState<TunServiceStatus | null>(null);
  const [wintunStatus, setWintunStatus] = useState<WintunDriverStatus | null>(null);
  const [isServiceBusy, setIsServiceBusy] = useState(false);
  const [isWintunBusy, setIsWintunBusy] = useState(false);
  const [tunActionMsg, setTunActionMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  // Windows UWP 回环免流弹窗开关
  const [isUwpModalOpen, setIsUwpModalOpen] = useState(false);
  const tunRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 内核版本与在线更新状态
  const [installedCoreVersion, setInstalledCoreVersion] = useState<string>('');
  const [coreState, setCoreState] = useState<{
    isUsingCustomCore: boolean;
    hasBackup: boolean;
    backupVersion?: string;
    bundledVersion: string;
  }>({ isUsingCustomCore: false, hasBackup: false, bundledVersion: '' });
  const [isUpdatingCore, setIsUpdatingCore] = useState(false);
  const [isRollingBackCore, setIsRollingBackCore] = useState(false);
  const [coreUpdateMsg, setCoreUpdateMsg] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);
  const [isUpdatingGeo, setIsUpdatingGeo] = useState(false);
  const [geoUpdateMsg, setGeoUpdateMsg] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  const refreshCoreState = () => {
    window.nexlinkAPI?.core?.getCoreState?.().then((st) => {
      if (st) {
        if (st.currentVersion) setInstalledCoreVersion(st.currentVersion);
        setCoreState({
          isUsingCustomCore: st.isUsingCustomCore,
          hasBackup: st.hasBackup,
          backupVersion: st.backupVersion,
          bundledVersion: st.bundledVersion,
        });
      }
    }).catch(() => {});
  };

  useEffect(() => {
    refreshCoreState();
  }, []);

  useEffect(() => {
    const unsub = window.nexlinkAPI?.core?.onUpdateProgress?.((msg) => {
      setCoreUpdateMsg({ text: msg, type: 'info' });
    });
    return () => {
      unsub?.();
    };
  }, []);

  const handleUpdateCore = async () => {
    if (!window.nexlinkAPI?.core?.updateCore || isUpdatingCore || isRollingBackCore) return;
    setIsUpdatingCore(true);
    setCoreUpdateMsg({ text: '正在检查并拉取最新 Mihomo 内核...', type: 'info' });
    try {
      const res = await window.nexlinkAPI.core.updateCore();
      if (res.currentVersion && res.currentVersion !== 'unknown') {
        setInstalledCoreVersion(res.currentVersion);
      }
      if (res.success) {
        setCoreUpdateMsg({
          text: res.message,
          type: res.updated ? 'success' : 'info',
        });
        refreshCoreState();
        window.nexlinkAPI?.system?.getTunServiceStatus?.().then(setTunServiceStatus).catch(() => {});
      } else {
        setCoreUpdateMsg({ text: res.message || '更新内核失败', type: 'error' });
      }
    } catch (err: any) {
      setCoreUpdateMsg({ text: err?.message || '更新内核失败', type: 'error' });
    } finally {
      setIsUpdatingCore(false);
    }
  };

  const handleRollbackCore = async () => {
    if (!window.nexlinkAPI?.core?.rollbackCore || isUpdatingCore || isRollingBackCore) return;
    setIsRollingBackCore(true);
    setCoreUpdateMsg({ text: '正在回退内核版本...', type: 'info' });
    try {
      const res = await window.nexlinkAPI.core.rollbackCore();
      if (res.currentVersion && res.currentVersion !== 'unknown') {
        setInstalledCoreVersion(res.currentVersion);
      }
      setCoreUpdateMsg({
        text: res.message,
        type: res.success ? (res.updated ? 'success' : 'info') : 'error',
      });
      refreshCoreState();
      window.nexlinkAPI?.system?.getTunServiceStatus?.().then(setTunServiceStatus).catch(() => {});
    } catch (err: any) {
      setCoreUpdateMsg({ text: err?.message || '回退内核失败', type: 'error' });
    } finally {
      setIsRollingBackCore(false);
    }
  };

  const handleUpdateGeo = async () => {
    if (!window.nexlinkAPI?.core?.updateGeoDatabases || isUpdatingGeo) return;
    setIsUpdatingGeo(true);
    setGeoUpdateMsg({ text: '正在更新 GeoIP / GeoSite 规则库...', type: 'info' });
    try {
      const res = await window.nexlinkAPI.core.updateGeoDatabases();
      setGeoUpdateMsg({
        text: res.message,
        type: res.success ? 'success' : 'error',
      });
    } catch (err: any) {
      setGeoUpdateMsg({ text: err?.message || '更新 Geo 规则库失败', type: 'error' });
    } finally {
      setIsUpdatingGeo(false);
    }
  };

  const handleUpdate = (patch: Partial<AppSettings>) => {
    if (onUpdateSettings) {
      onUpdateSettings(patch);
    } else if (window.nexlinkAPI?.system) {
      window.nexlinkAPI.system.updateSettings(patch).catch(console.error);
    }
  };

  // 软件更新管理 (抽离至 useAppUpdater)
  const {
    autoUpdate,
    setAutoUpdate,
    lastCheckUpdateAt,
    isCheckingUpdate,
    updateResult,
    downloadProgress,
    isDownloading,
    isDownloaded,
    updateError,
    isDownloadPromptOpen,
    setIsDownloadPromptOpen,
    pendingUpdateInfo,
    handleCheckUpdate,
    handleStartDownload,
    handleCancelDownload,
    handleInstallUpdate,
    handleOpenUrl,
  } = useAppUpdater({
    settings,
    downloadedUpdate,
    onPersistPatch: handleUpdate,
  });

  const handleOpenUwpModal = () => {
    setIsUwpModalOpen(true);
  };


  const [bypassList, setBypassList] = useState(
    settings?.bypassList ||
      'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>'
  );

  const refreshTunInfraStatus = async () => {
    try {
      if (window.nexlinkAPI?.system?.getTunServiceStatus) {
        const svc = await window.nexlinkAPI.system.getTunServiceStatus();
        setTunServiceStatus(svc);
      }
      if (window.nexlinkAPI?.system?.getWintunStatus) {
        const wt = await window.nexlinkAPI.system.getWintunStatus();
        setWintunStatus(wt);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    refreshTunInfraStatus();
    const onInfraChanged = () => {
      void refreshTunInfraStatus();
    };
    window.addEventListener('focus', onInfraChanged);
    window.addEventListener('nexlink:tun-infra-changed', onInfraChanged);
    return () => {
      window.removeEventListener('focus', onInfraChanged);
      window.removeEventListener('nexlink:tun-infra-changed', onInfraChanged);
      if (tunRefreshTimerRef.current) {
        clearTimeout(tunRefreshTimerRef.current);
        tunRefreshTimerRef.current = null;
      }
    };
  }, []);

  const needsServiceUpgrade = tunServiceStatus?.reachable && !tunServiceStatus.uwpLoopback;

  const handleInstallService = async () => {
    if (!window.nexlinkAPI?.system?.installTunService) return;
    if (needsServiceUpgrade && !(await confirmDialog({
      title: '升级虚拟网卡服务',
      message: '升级需要一次管理员授权，期间代理连接可能短暂中断。完成后，即使未开启 TUN，也可直接修改 UWP 回环豁免。',
      confirmText: '升级服务',
    }))) return;
    setIsServiceBusy(true);
    setTunActionMsg(null);
    try {
      const res = await window.nexlinkAPI.system.installTunService();
      if (res.success) {
        setTunActionMsg({ text: '服务已就绪，开关 TUN 和修改回环豁免无需再次授权。', type: 'success' });
      } else {
        setTunActionMsg({ text: res.error || '服务安装失败', type: 'error' });
      }
      await refreshTunInfraStatus();
      if (res.success) {
        if (tunRefreshTimerRef.current) clearTimeout(tunRefreshTimerRef.current);
        tunRefreshTimerRef.current = setTimeout(() => {
          tunRefreshTimerRef.current = null;
          void refreshTunInfraStatus();
        }, 400);
      }
    } catch (err: any) {
      setTunActionMsg({ text: err?.message || '服务安装异常', type: 'error' });
    } finally {
      setIsServiceBusy(false);
    }
  };

  const handleUninstallService = async () => {
    if (!window.nexlinkAPI?.system?.uninstallTunService) return;
    const ok = await confirmDialog({
      title: '卸载虚拟网卡服务',
      message: '确定卸载虚拟网卡后台服务吗？卸载后普通权限下将无法直接启用 TUN 模式。',
      confirmText: '卸载服务',
      danger: true,
    });
    if (!ok) return;
    setIsServiceBusy(true);
    setTunActionMsg(null);
    try {
      const res = await window.nexlinkAPI.system.uninstallTunService();
      if (res.success) {
        setTunActionMsg({ text: '虚拟网卡服务已安全卸载', type: 'success' });
      } else {
        setTunActionMsg({ text: res.error || '卸载失败', type: 'error' });
      }
      await refreshTunInfraStatus();
    } catch (err: any) {
      setTunActionMsg({ text: err?.message || '卸载异常', type: 'error' });
    } finally {
      setIsServiceBusy(false);
    }
  };

  const handleDownloadWintun = async () => {
    if (!window.nexlinkAPI?.system?.downloadWintun) return;
    setIsWintunBusy(true);
    setTunActionMsg(null);
    try {
      const res = await window.nexlinkAPI.system.downloadWintun();
      if (res.ok) {
        setTunActionMsg({ text: 'wintun.dll 虚拟网卡驱动已就绪！', type: 'success' });
      } else {
        setTunActionMsg({ text: res.error || '下载 wintun.dll 失败', type: 'error' });
      }
      await refreshTunInfraStatus();
    } catch (err: any) {
      setTunActionMsg({ text: err?.message || '下载驱动异常', type: 'error' });
    } finally {
      setIsWintunBusy(false);
    }
  };

  // 动态真实换肤色彩状态 (支持即时换色并持久化)
  const defaultColors = getDefaultColorsForTheme(theme);
  const [bgColor, setBgColor] = useState(settings?.customBg || defaultColors.bg);
  const [fgColor, setFgColor] = useState(settings?.customFg || defaultColors.fg);

  useEffect(() => {
    if (settings?.customBg) setBgColor(settings.customBg);
    if (settings?.customFg) setFgColor(settings.customFg);
  }, [settings?.customBg, settings?.customFg]);

  // 外部 settings 变化时同步回显
  useEffect(() => {
    if (settings) {
      if (typeof settings.tunMode === 'boolean') setTunMode(settings.tunMode);
      if (typeof settings.autoLaunch === 'boolean') setAutoLaunch(settings.autoLaunch);
      if (typeof settings.silentStart === 'boolean') setSilentStart(settings.silentStart);
      if (settings.mixedPort) setMixedPort(settings.mixedPort);
      if (settings.apiPort) setApiPort(settings.apiPort);
      if (typeof settings.ipv6 === 'boolean') setIpv6Enabled(settings.ipv6);
      if (settings.tunStack) setTunStack(settings.tunStack);
      if (typeof settings.bypassList === 'string' && settings.bypassList.trim()) {
        setBypassList(settings.bypassList);
      }
    }
  }, [settings]);

  useEffect(() => {
    if (window.nexlinkAPI?.system && !settings) {
      window.nexlinkAPI.system
        .getSettings()
        .then((s: AppSettings) => {
          if (s.mixedPort) setMixedPort(s.mixedPort);
          if (s.apiPort) setApiPort(s.apiPort);
          if (typeof s.tunMode === 'boolean') setTunMode(s.tunMode);
          if (typeof s.ipv6 === 'boolean') setIpv6Enabled(s.ipv6);
          if (typeof s.autoLaunch === 'boolean') setAutoLaunch(s.autoLaunch);
          if (typeof s.silentStart === 'boolean') setSilentStart(s.silentStart);
        })
        .catch(console.error);
    }
  }, [settings]);

  const handleToggleTun = async (val: boolean) => {
    setTunMode(val);
    if (onToggleTun) {
      onToggleTun(val);
      return;
    }
    if (onUpdateSettings) {
      onUpdateSettings({ tunMode: val });
    } else if (window.nexlinkAPI?.system) {
      window.nexlinkAPI.system.updateSettings({ tunMode: val }).catch(console.error);
    }
  };

  const colorSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingColorPatchRef = useRef<Partial<AppSettings>>({});

  useEffect(() => {
    return () => {
      if (colorSaveTimerRef.current) {
        clearTimeout(colorSaveTimerRef.current);
        colorSaveTimerRef.current = null;
      }
    };
  }, []);

  const scheduleColorUpdate = (patch: Partial<AppSettings>) => {
    pendingColorPatchRef.current = { ...pendingColorPatchRef.current, ...patch };
    if (colorSaveTimerRef.current) {
      clearTimeout(colorSaveTimerRef.current);
    }
    colorSaveTimerRef.current = setTimeout(() => {
      const merged = pendingColorPatchRef.current;
      pendingColorPatchRef.current = {};
      colorSaveTimerRef.current = null;
      if (Object.keys(merged).length > 0) {
        handleUpdate(merged);
      }
    }, 300);
  };

  const handleBgChange = (newBg: string) => {
    setBgColor(newBg);
    applyThemeColors(newBg, fgColor);
    scheduleColorUpdate({ customBg: newBg });
  };

  const handleFgChange = (newFg: string) => {
    setFgColor(newFg);
    applyThemeColors(bgColor, newFg);
    scheduleColorUpdate({ customFg: newFg });
  };

  const handleSelectThemeMode = (mode: ThemeMode) => {
    if (colorSaveTimerRef.current) {
      clearTimeout(colorSaveTimerRef.current);
      colorSaveTimerRef.current = null;
    }
    pendingColorPatchRef.current = {};
    const def = getDefaultColorsForTheme(mode);
    setBgColor(def.bg);
    setFgColor(def.fg);
    applyThemeColors(def.bg, def.fg);
    if (onSelectTheme) {
      onSelectTheme(mode);
    } else {
      onToggleTheme();
      handleUpdate({ theme: mode, customBg: def.bg, customFg: def.fg });
    }
  };

  const isCurrentTunActive = typeof settings?.tunMode === 'boolean' ? settings.tunMode : tunMode;

  return (
    <div className="flex flex-col gap-4 max-w-7xl mx-auto animate-in fade-in duration-200 select-none pb-8">
      {/* 顶部标题栏 (去除多余即时生效文字与胶囊，保持极简大气) */}
      <div className="pt-1 pb-1">
        <div className="flex items-center gap-2.5">
          <h1 className="text-2xl font-bold tracking-tight text-slate-800 dark:text-slate-100 flex items-center gap-2.5">
            <span>系统设置</span>
          </h1>
          <span className="text-xs px-2.5 py-0.5 rounded-full bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold tabular-nums">
            {installedCoreVersion
              ? `Mihomo Meta ${installedCoreVersion}`
              : coreState.bundledVersion
              ? `Mihomo Meta ${coreState.bundledVersion}`
              : coreVersion || 'Mihomo Meta'}
          </span>
        </div>
        <p className="text-xs text-slate-400 mt-1">
          配置 Windows 系统代理联动、TUN 虚拟网卡模式、网络监听端口与底层 Mihomo 运行参数
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* 卡片 1: Windows 系统代理与自动化 (标题加大加黑，视觉饱满通透) */}
        <Card className="flex flex-col p-5 bg-white dark:bg-[#181c26] h-full justify-between">
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100 dark:border-white/5 shrink-0">
            <Shield className="w-4.5 h-4.5 text-blue-500 shrink-0" />
            <h3 className="text-sm lg:text-[15px] font-black text-slate-900 dark:text-slate-100 tracking-normal">
              WINDOWS 系统代理与自动化
            </h3>
          </div>

          <div className="flex flex-col gap-3.5 flex-1 justify-between">
            {/* 系统代理 */}
            <div className="flex items-center justify-between py-1">
              <div>
                <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                  设置系统代理
                </span>
                <span className="text-xs text-slate-400 block mt-0.5">
                  自动配置 Windows 注册表并支持安全原始回滚
                </span>
              </div>
              <Switch checked={systemProxy} onChange={onToggleProxy} size="md" />
            </div>

            {/* 开机自动启动 */}
            <div className="flex items-center justify-between py-1 border-t border-slate-100 dark:border-white/5 pt-3">
              <div>
                <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                  开机自动启动
                </span>
                <span className="text-xs text-slate-400 block mt-0.5">
                  登录 Windows 系统时自动在后台启动 NexLink
                </span>
              </div>
              <Switch
                checked={autoLaunch}
                onChange={(val) => {
                  setAutoLaunch(val);
                  handleUpdate({ autoLaunch: val });
                }}
                size="md"
              />
            </div>

            {/* 静默启动到托盘 */}
            <div className="flex items-center justify-between py-1 border-t border-slate-100 dark:border-white/5 pt-3">
              <div>
                <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                  静默启动到托盘
                </span>
                <span className="text-xs text-slate-400 block mt-0.5">
                  启动时不弹出主窗口，直接最小化到系统托盘
                </span>
              </div>
              <Switch
                checked={silentStart}
                onChange={(val) => {
                  setSilentStart(val);
                  handleUpdate({ silentStart: val });
                }}
                size="md"
              />
            </div>

            {/* UWP 应用回环免流 */}
            <div className="border-t border-slate-100 dark:border-white/5 pt-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    Windows UWP 应用回环免流
                  </span>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    解除应用商店与沙盒应用对 127.0.0.1 代理的回环访问隔离
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleOpenUwpModal}
                    className="text-xs px-3 py-1.5 flex items-center gap-1.5 font-bold cursor-pointer"
                  >
                    <AppWindow className="w-3.5 h-3.5" />
                    管理应用列表
                  </Button>
                </div>
              </div>
            </div>

            {/* Mihomo 内核更新与回退 */}
            <div className="border-t border-slate-100 dark:border-white/5 pt-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    Mihomo 内核版本更新
                  </span>
                  <span className="text-xs font-mono text-slate-400 block mt-0.5">
                    当前版本: {installedCoreVersion || coreState.bundledVersion || coreVersion || 'Mihomo'}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {(coreState.isUsingCustomCore || coreState.hasBackup) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRollbackCore}
                      loading={isRollingBackCore}
                      disabled={isUpdatingCore}
                      className="text-xs px-2.5 py-1.5 font-bold cursor-pointer shrink-0"
                      title={
                        coreState.hasBackup
                          ? `回退到上一版备份 (${coreState.backupVersion || '上一版'})`
                          : `还原为软件内置稳定版 (${coreState.bundledVersion || '内置稳定版'})`
                      }
                    >
                      {isRollingBackCore ? '回退中...' : '回退'}
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleUpdateCore}
                    loading={isUpdatingCore}
                    disabled={isRollingBackCore}
                    className="text-xs px-3 py-1.5 flex items-center gap-1.5 font-bold cursor-pointer shrink-0"
                    icon={<ArrowUpCircle className="w-3.5 h-3.5" />}
                  >
                    {isUpdatingCore ? '更新中...' : '更新内核'}
                  </Button>
                </div>
              </div>
              {coreUpdateMsg && (
                <div
                  className={`mt-2 px-3 py-2 rounded-xl text-xs border ${
                    coreUpdateMsg.type === 'success'
                      ? 'bg-emerald-50/80 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200/60 dark:border-emerald-500/20'
                      : coreUpdateMsg.type === 'error'
                      ? 'bg-rose-50/80 dark:bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-200/60 dark:border-rose-500/20'
                      : 'bg-blue-50/80 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-200/60 dark:border-blue-500/20'
                  }`}
                >
                  {coreUpdateMsg.text}
                </div>
              )}
            </div>

            {/* GeoIP / GeoSite 规则库热更新 */}
            <div className="border-t border-slate-100 dark:border-white/5 pt-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    GeoIP / GeoSite 规则库
                  </span>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    保持国内外分流规则数据库最新，支持运行时免重启热更新
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleUpdateGeo}
                  loading={isUpdatingGeo}
                  className="text-xs px-3 py-1.5 flex items-center gap-1.5 font-bold cursor-pointer shrink-0"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                >
                  {isUpdatingGeo ? '更新中...' : '更新规则库'}
                </Button>
              </div>
              {geoUpdateMsg && (
                <div
                  className={`mt-2 px-3 py-2 rounded-xl text-xs border ${
                    geoUpdateMsg.type === 'success'
                      ? 'bg-emerald-50/80 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200/60 dark:border-emerald-500/20'
                      : geoUpdateMsg.type === 'error'
                      ? 'bg-rose-50/80 dark:bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-200/60 dark:border-rose-500/20'
                      : 'bg-blue-50/80 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-200/60 dark:border-blue-500/20'
                  }`}
                >
                  {geoUpdateMsg.text}
                </div>
              )}
            </div>

            {/* 系统代理绕过白名单 */}
            <div className="border-t border-slate-100 dark:border-white/5 pt-3">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1.5">
                系统代理绕过白名单 (ProxyOverride)
              </span>
              <textarea
                value={bypassList}
                onChange={(e) => setBypassList(e.target.value)}
                onBlur={(e) => handleUpdate({ bypassList: e.target.value })}
                rows={3}
                className="w-full p-3 rounded-2xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.08] dark:border-white/10 text-xs font-mono text-inherit focus:outline-none focus:ring-2 focus:ring-blue-500/30 leading-relaxed resize-none"
              />
            </div>
          </div>
        </Card>

        {/* 右侧上半部分组合栏：上半部分 TUN 模式 + 下半部分 软件版本与自动更新 (两卡片上下齐高并与左侧底部严格对齐) */}
        <div className="flex flex-col gap-4 h-full">
          {/* 上半部分: TUN 虚拟网卡模式 */}
          <Card className="flex-1 flex flex-col p-5 bg-white dark:bg-[#181c26]">
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100 dark:border-white/5 shrink-0">
              <Network className="w-4.5 h-4.5 text-blue-500 shrink-0" />
              <h3 className="text-sm lg:text-[15px] font-black text-slate-900 dark:text-slate-100 tracking-normal">
                TUN 虚拟网卡模式 (全局接管)
              </h3>
            </div>

            <div className="flex flex-col gap-3.5 flex-1 justify-center">
              {/* 启用 TUN 模式 */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    启用 TUN 模式
                  </span>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    接管系统全部网络流量
                  </span>
                </div>
                <Switch checked={isCurrentTunActive} onChange={handleToggleTun} size="md" />
              </div>

              {/* 虚拟网卡服务模式 */}
              <div className="border-t border-slate-100 dark:border-white/5 pt-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-800 dark:text-slate-200">
                      虚拟网卡服务
                    </span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded-full font-semibold border ${
                        tunServiceStatus?.reachable
                          ? 'bg-emerald-50 text-emerald-600 border-emerald-200/60 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20'
                          : tunServiceStatus?.installed
                          ? 'bg-amber-50 text-amber-600 border-amber-200/60 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20'
                          : 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-white/5 dark:text-slate-400 dark:border-white/10'
                      }`}
                    >
                      {tunServiceStatus?.reachable
                        ? '服务已就绪'
                        : tunServiceStatus?.installed
                        ? '已安装未就绪'
                        : '未安装'}
                    </span>
                  </div>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    {needsServiceUpgrade
                      ? '升级后修改回环豁免无需再次授权'
                      : '安装后开关 TUN 和修改回环豁免无需再次授权'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {needsServiceUpgrade && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isServiceBusy}
                      onClick={handleInstallService}
                      className="text-xs px-2.5 py-1 font-bold"
                    >
                      升级服务
                    </Button>
                  )}
                  {tunServiceStatus?.reachable ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isServiceBusy}
                      onClick={handleUninstallService}
                      className="text-xs px-2.5 py-1 text-rose-600 dark:text-rose-400"
                    >
                      {isServiceBusy ? '处理中...' : '卸载服务'}
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isServiceBusy}
                      onClick={handleInstallService}
                      className="text-xs px-2.5 py-1 font-bold"
                    >
                      {isServiceBusy ? '安装中...' : '一键安装服务'}
                    </Button>
                  )}
                </div>
              </div>

              {/* Wintun 虚拟网卡驱动状态 */}
              <div className="border-t border-slate-100 dark:border-white/5 pt-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-800 dark:text-slate-200">
                      Wintun 虚拟网卡驱动
                    </span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded-full font-semibold border ${
                        wintunStatus?.ready
                          ? 'bg-emerald-50 text-emerald-600 border-emerald-200/60 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20'
                          : 'bg-amber-50 text-amber-600 border-amber-200/60 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20'
                      }`}
                    >
                      {wintunStatus?.ready ? `已就绪 (${wintunStatus.arch})` : '待下载'}
                    </span>
                  </div>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    支持直连与本地代理隧道自动下载部署 wintun.dll
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isWintunBusy}
                  onClick={handleDownloadWintun}
                  className="text-xs px-2.5 py-1 shrink-0"
                >
                  {isWintunBusy ? '下载中...' : wintunStatus?.ready ? '校验驱动' : '下载驱动'}
                </Button>
              </div>

              {tunActionMsg && (
                <div
                  className={`p-2 rounded-xl text-xs font-medium ${
                    tunActionMsg.type === 'success'
                      ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/20'
                      : 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/20'
                  }`}
                >
                  {tunActionMsg.text}
                </div>
              )}

              {/* TUN 协议栈 */}
              <div className="border-t border-slate-100 dark:border-white/5 pt-3 flex items-center justify-between">
                <div className="pr-3 min-w-0">
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    TUN 协议栈 (Stack)
                  </span>
                  <span className="text-xs text-slate-400 block mt-0.5 leading-relaxed">
                    Mixed 推荐默认均衡，gVisor 用户态兼容性好，System 原生系统栈吞吐最高
                  </span>
                </div>
                <select
                  value={tunStack}
                  onChange={(e) => {
                    const val = e.target.value as any;
                    setTunStack(val);
                    handleUpdate({ tunStack: val });
                  }}
                  className="px-3.5 py-2 rounded-xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.08] dark:border-white/10 text-xs font-semibold text-inherit focus:outline-none cursor-pointer shrink-0"
                >
                  <option value="mixed">Mixed (推荐/混合均衡)</option>
                  <option value="gvisor">gVisor (用户态/高兼容)</option>
                  <option value="system">System (系统原生/高性能)</option>
                </select>
              </div>
            </div>
          </Card>
          {/* 下半部分: 软件版本与自动更新 (自动填充右侧下半空间并与左侧底部严格对齐) */}
          <Card className="flex-1 flex flex-col p-5 bg-white dark:bg-[#181c26] justify-between">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-white/5 shrink-0">
              <div className="flex items-center gap-2.5">
                <ArrowUpCircle className="w-4.5 h-4.5 text-blue-500 shrink-0" />
                <h3 className="text-sm lg:text-[15px] font-black text-slate-900 dark:text-slate-100 tracking-normal">
                  软件版本与自动更新
                </h3>
              </div>
              {appVersion && (
                <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 font-bold border border-blue-500/20 shrink-0">
                  v{appVersion}
                </span>
              )}
            </div>

            <div className="flex flex-col gap-3.5 flex-1 justify-center">
              {/* 1. 当前版本信息与检查更新按钮 */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-800 dark:text-slate-200">
                      NexLink 客户端
                    </span>
                  </div>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    {lastCheckUpdateAt
                      ? `上次检查: ${new Date(lastCheckUpdateAt).toLocaleString('zh-CN', { hour12: false })}`
                      : '上次检查: 从未检查'}
                  </span>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => handleCheckUpdate()}
                  disabled={isCheckingUpdate || isDownloading}
                  className="text-xs px-3 py-1.5 flex items-center gap-1.5 font-bold cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isCheckingUpdate ? 'animate-spin' : ''}`} />
                  {isCheckingUpdate ? '检查中...' : '检查更新'}
                </Button>
              </div>

              {/* 2. 自动更新开关 */}
              <div className="flex items-center justify-between py-1 border-t border-slate-100 dark:border-white/5 pt-3">
                <div>
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                    自动更新
                  </span>
                  <span className="text-xs text-slate-400 block mt-0.5">
                    后台自动检测并静默下载新版，完成后弹窗提示安装
                  </span>
                </div>
                <Switch
                  checked={autoUpdate}
                  onChange={(val) => {
                    setAutoUpdate(val);
                    handleUpdate({ autoUpdate: val, autoCheckUpdate: val });
                  }}
                  size="md"
                />
              </div>

              {/* 3. 检查状态展示区 */}
              {isCheckingUpdate && (
                <div className="p-2.5 rounded-xl bg-blue-500/5 border border-blue-500/15 text-xs text-blue-700 dark:text-blue-300 flex items-center gap-2 animate-pulse">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-500 shrink-0" />
                  <span>正在连接 GitHub 检查最新发布版本...</span>
                </div>
              )}

              {isDownloaded && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/20 text-xs text-emerald-700 dark:text-emerald-300 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-emerald-600 text-white font-bold shrink-0">
                            已下载新版
                          </span>
                          <span className="font-bold text-slate-900 dark:text-white font-mono">
                            v{downloadProgress?.updateInfo?.latestVersion || updateResult?.latestVersion || '最新版'}
                          </span>
                        </div>
                        <span className="text-[11px] text-emerald-700/80 dark:text-emerald-300/80 block mt-0.5">
                          安装包已下载并通过完整性校验，可随时安装
                        </span>
                      </div>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleInstallUpdate}
                      className="text-xs px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      立即安装
                    </Button>
                  </div>
                  {(downloadProgress?.updateInfo?.releaseNotes || updateResult?.releaseNotes) && (
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 max-h-20 overflow-y-auto leading-relaxed whitespace-pre-wrap bg-black/[0.03] dark:bg-black/20 p-2 rounded-lg font-sans">
                      {downloadProgress?.updateInfo?.releaseNotes || updateResult?.releaseNotes}
                    </div>
                  )}
                </div>
              )}

              {isDownloading && downloadProgress && (
                <div className="flex flex-col gap-1.5 p-3 rounded-xl bg-blue-500/10 border border-blue-500/20">
                  <div className="flex items-center justify-between text-xs font-bold text-blue-700 dark:text-blue-300">
                    <div className="flex items-center gap-2">
                      <span>正在后台下载更新... {downloadProgress.percent || 0}%</span>
                      <button
                        type="button"
                        onClick={handleCancelDownload}
                        className="text-[10px] text-rose-500 hover:underline cursor-pointer font-bold"
                      >
                        取消
                      </button>
                    </div>
                    <span className="font-mono text-[11px]">
                      {downloadProgress.speed
                        ? `${(downloadProgress.speed / 1024 / 1024).toFixed(1)} MB/s`
                        : ''}
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-blue-200/50 dark:bg-white/10 overflow-hidden">
                    <div
                      className="h-full bg-blue-600 transition-all duration-300 rounded-full"
                      style={{ width: `${downloadProgress.percent || 0}%` }}
                    />
                  </div>
                </div>
              )}

              {!isCheckingUpdate && !isDownloading && !isDownloaded && updateResult && !updateResult.hasUpdate && !updateError && (
                <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/20 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span className="font-medium">当前已是最新版本 (v{updateResult.currentVersion})</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleOpenUrl(updateResult.htmlUrl || 'https://github.com/hu-1029/NexLink/releases')}
                    className="text-[11px] text-emerald-600 dark:text-emerald-400 hover:underline flex items-center gap-1 font-bold cursor-pointer"
                  >
                    <span>发布页</span>
                    <ExternalLink className="w-3 h-3" />
                  </button>
                </div>
              )}

              {!isCheckingUpdate && updateError && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 text-xs text-amber-700 dark:text-amber-300 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span className="truncate">{updateError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleOpenUrl('https://github.com/hu-1029/NexLink/releases')}
                    className="text-[11px] text-amber-600 dark:text-amber-400 hover:underline shrink-0 flex items-center gap-1 font-bold cursor-pointer"
                  >
                    <span>GitHub</span>
                    <ExternalLink className="w-3 h-3" />
                  </button>
                </div>
              )}

              {!isCheckingUpdate && !isDownloading && !isDownloaded && updateResult?.hasUpdate && (
                <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-blue-600 text-white font-bold">
                        发现新版
                      </span>
                      <span className="text-xs font-bold text-slate-800 dark:text-white">
                        v{updateResult.latestVersion}
                      </span>
                    </div>
                    {updateResult.downloadUrl ? (
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => handleStartDownload()}
                        className="text-xs px-2.5 py-1 font-bold flex items-center gap-1 cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        立即下载
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => handleOpenUrl(updateResult.htmlUrl || 'https://github.com/hu-1029/NexLink/releases')}
                        className="text-xs px-2.5 py-1 font-bold flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" />
                        前往 Release 页面
                      </Button>
                    )}
                  </div>
                  {updateResult.releaseNotes && (
                    <div className="text-[11px] text-slate-600 dark:text-slate-300 max-h-20 overflow-y-auto leading-relaxed whitespace-pre-wrap bg-black/[0.03] dark:bg-black/20 p-2 rounded-lg font-sans">
                      {updateResult.releaseNotes}
                    </div>
                  )}
                </div>
              )}


            </div>
          </Card>
        </div>


        {/* 卡片 3: 代理核心与监听端口配置 (标题加大加黑，失焦即时保存) */}
        <Card className="flex flex-col gap-4 p-5 bg-white dark:bg-[#181c26]">
          <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100 dark:border-white/5">
            <Zap className="w-4.5 h-4.5 text-blue-500 shrink-0" />
            <h3 className="text-sm lg:text-[15px] font-black text-slate-900 dark:text-slate-100 tracking-normal">
              代理核心与监听端口配置
            </h3>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div className="p-3.5 rounded-2xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.06] dark:border-white/10">
              <span className="text-xs font-semibold text-slate-500 block mb-1">
                混合代理端口
              </span>
              <input
                type="number"
                min={1}
                max={65535}
                value={mixedPort}
                onChange={(e) => setMixedPort(Number(e.target.value))}
                onBlur={() => {
                  const fallbackMixedPort = settings?.mixedPort || 7890;
                  if (!Number.isInteger(mixedPort) || mixedPort < 1 || mixedPort > 65535) {
                    setMixedPort(fallbackMixedPort);
                    showToast({
                      type: 'error',
                      title: '端口无效',
                      message: '端口号必须在 1 - 65535 之间',
                    });
                    return;
                  }
                  if (mixedPort === apiPort) {
                    setMixedPort(fallbackMixedPort);
                    showToast({
                      type: 'error',
                      title: '端口冲突',
                      message: `混合代理端口与控制端口不能相同 (${mixedPort})`,
                    });
                    return;
                  }
                  handleUpdate({ mixedPort });
                }}
                className="w-full bg-black/[0.03] dark:bg-black/20 px-3 py-1.5 rounded-xl border border-black/10 dark:border-white/10 text-sm font-bold tabular-nums text-inherit focus:outline-none"
              />
            </div>

            <div className="p-3.5 rounded-2xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.06] dark:border-white/10">
              <span className="text-xs font-semibold text-slate-500 block mb-1">
                外部控制端口
              </span>
              <input
                type="number"
                min={1}
                max={65535}
                value={apiPort}
                onChange={(e) => setApiPort(Number(e.target.value))}
                onBlur={() => {
                  const fallbackApiPort = settings?.apiPort || 9097;
                  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
                    setApiPort(fallbackApiPort);
                    showToast({
                      type: 'error',
                      title: '端口无效',
                      message: '端口号必须在 1 - 65535 之间',
                    });
                    return;
                  }
                  if (apiPort === mixedPort) {
                    setApiPort(fallbackApiPort);
                    showToast({
                      type: 'error',
                      title: '端口冲突',
                      message: `控制端口与混合代理端口不能相同 (${apiPort})`,
                    });
                    return;
                  }
                  handleUpdate({ apiPort });
                }}
                className="w-full bg-black/[0.03] dark:bg-black/20 px-3 py-1.5 rounded-xl border border-black/10 dark:border-white/10 text-sm font-bold tabular-nums text-inherit focus:outline-none"
              />
            </div>

            <div className="p-3.5 rounded-2xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.06] dark:border-white/10">
              <span className="text-xs font-semibold text-slate-500 block mb-1">
                SOCKS5 独立端口
              </span>
              <div className="w-full bg-black/[0.03] dark:bg-black/20 px-3 py-1.5 rounded-xl border border-black/10 dark:border-white/10 text-sm font-bold tabular-nums text-inherit">
                {mixedPort + 2 <= 65535 && mixedPort + 2 !== apiPort ? mixedPort + 2 : '集成于混合端口'}
              </div>
            </div>

            <div className="p-3.5 rounded-2xl bg-black/[0.04] dark:bg-white/5 border border-black/[0.06] dark:border-white/10">
              <span className="text-xs font-semibold text-slate-500 block mb-1">
                HTTP 独立端口
              </span>
              <div className="w-full bg-black/[0.03] dark:bg-black/20 px-3 py-1.5 rounded-xl border border-black/10 dark:border-white/10 text-sm font-bold tabular-nums text-inherit">
                {mixedPort + 1 <= 65535 && mixedPort + 1 !== apiPort ? mixedPort + 1 : '集成于混合端口'}
              </div>
            </div>
          </div>

          <div className="border-t border-slate-100 dark:border-white/5 pt-3 flex items-center justify-between">
            <div className="pr-3 min-w-0">
              <span className="text-sm font-bold text-slate-800 dark:text-slate-200 block">
                IPv6 网络与 DNS 解析
              </span>
              <span className="text-xs text-slate-400 block mt-0.5">
                开启后将允许核心与 DNS 处理 IPv6 流量（默认关闭以避免无 v6 环境连接延迟）
              </span>
            </div>
            <Switch
              checked={ipv6Enabled}
              onChange={(val) => {
                setIpv6Enabled(val);
                handleUpdate({ ipv6: val });
              }}
              size="md"
            />
          </div>
        </Card>

        {/* 卡片 4: 核心运行控制与外观 (舒展大气排版，前背景色竖向排布，实时全局换肤) */}
        <Card className="flex flex-col gap-3.5 p-5 bg-white dark:bg-[#181c26]">
          <div>
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100 dark:border-white/5">
              <Cpu className="w-4.5 h-4.5 text-blue-500 shrink-0" />
              <h3 className="text-sm lg:text-[15px] font-black text-slate-900 dark:text-slate-100 tracking-normal">
                核心运行控制与外观
              </h3>
            </div>

            {/* 1. Mihomo 核心运行状态与重启 */}
            <div className="flex items-center justify-between py-2.5 border-b border-slate-100 dark:border-white/5">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-200">
                    Mihomo Meta 核心
                  </span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded-full font-semibold font-mono border ${coreStyles.softBadgeClass}`}
                  >
                    {coreMeta.settingsBadgeLabel}
                  </span>
                </div>
                <span className="text-xs font-mono text-slate-400 block mt-0.5">
                  {installedCoreVersion
                    ? `Mihomo Meta ${installedCoreVersion}`
                    : coreState.bundledVersion
                    ? `Mihomo Meta ${coreState.bundledVersion}`
                    : coreVersion || 'Mihomo Meta'}{' '}
                  with_gvisor
                </span>
              </div>
              <Button
                variant="secondary"
                size="md"
                disabled={coreMeta.isTransitioning}
                onClick={coreRunning && onRestartCore ? onRestartCore : onToggleCore}
                icon={<RefreshCw className={`w-3.5 h-3.5 ${coreMeta.isTransitioning ? 'animate-spin' : ''}`} />}
              >
                {resolvedCoreState === 'starting'
                  ? '启动中...'
                  : resolvedCoreState === 'stopping'
                    ? '关闭中...'
                    : coreRunning
                      ? '重启核心'
                      : '启动核心'}
              </Button>
            </div>

            {/* 2. 界面色彩主题切换 (删除冗余文字，左右舒展排列) */}
            <div className="flex items-center justify-between py-2.5 border-b border-slate-100 dark:border-white/5">
              <span className="text-sm font-bold text-slate-800 dark:text-slate-200">
                界面色彩主题
              </span>

              {/* 三段式切换控制器 */}
              <div className="inline-flex p-1 rounded-2xl bg-black/[0.05] dark:bg-white/5 border border-black/[0.08] dark:border-white/10 shrink-0 gap-1">
                <button
                  type="button"
                  onClick={() => handleSelectThemeMode('system')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs transition-all cursor-pointer ${
                    theme === 'system'
                      ? 'bg-blue-600 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-blue-600 font-semibold'
                  }`}
                  title="自动跟随 Windows 系统的深浅色模式"
                >
                  <Laptop className="w-3.5 h-3.5" />
                  <span>跟随系统</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSelectThemeMode('light')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs transition-all cursor-pointer ${
                    theme === 'light'
                      ? 'bg-blue-600 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-blue-600 font-semibold'
                  }`}
                  title="始终使用浅色明亮模式"
                >
                  <Sun className="w-3.5 h-3.5" />
                  <span>浅色</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSelectThemeMode('dark')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs transition-all cursor-pointer ${
                    theme === 'dark'
                      ? 'bg-blue-600 text-white shadow-xs font-bold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-blue-600 font-semibold'
                  }`}
                  title="始终使用深色暗夜模式"
                >
                  <Moon className="w-3.5 h-3.5" />
                  <span>深色</span>
                </button>
              </div>
            </div>
          </div>

          {/* 3. 外观色彩 (竖向上下排布，大气舒展，拒绝拥挤) */}
          <div className="rounded-2xl border border-black/[0.08] dark:border-white/10 bg-black/[0.03] dark:bg-black/20 divide-y divide-black/[0.05] dark:divide-white/5 overflow-hidden">
            {/* 背景色 (第一行) */}
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                背景色
              </span>
              <label className="flex items-center gap-2 px-3 py-1 rounded-full bg-black/[0.06] dark:bg-white/10 border border-black/10 dark:border-white/15 text-xs font-mono text-slate-700 dark:text-slate-200 cursor-pointer hover:bg-black/[0.09] transition-colors shadow-2xs">
                <span
                  className="w-4 h-4 rounded-[4px] border border-black/20 dark:border-white/20 shadow-2xs shrink-0"
                  style={{ backgroundColor: bgColor }}
                />
                <span className="font-semibold tracking-wider"># {bgColor.replace('#', '')}</span>
                <input
                  type="color"
                  value={bgColor}
                  onChange={(e) => handleBgChange(e.target.value.toUpperCase())}
                  className="sr-only"
                />
              </label>
            </div>

            {/* 前景色 (第二行) */}
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-sm font-medium text-slate-800 dark:text-slate-200">
                前景色
              </span>
              <label className="flex items-center gap-2 px-3 py-1 rounded-full bg-black/[0.06] dark:bg-white/10 border border-black/10 dark:border-white/15 text-xs font-mono text-slate-700 dark:text-slate-200 cursor-pointer hover:bg-black/[0.09] transition-colors shadow-2xs">
                <span
                  className="w-4 h-4 rounded-[4px] border border-black/20 dark:border-white/20 shadow-2xs shrink-0"
                  style={{ backgroundColor: fgColor }}
                />
                <span className="font-semibold tracking-wider"># {fgColor.replace('#', '')}</span>
                <input
                  type="color"
                  value={fgColor}
                  onChange={(e) => handleFgChange(e.target.value.toUpperCase())}
                  className="sr-only"
                />
              </label>
            </div>
          </div>
        </Card>
      </div>
      {/* Windows UWP 回环免流配置弹窗 */}
      <UwpExemptModal isOpen={isUwpModalOpen} onClose={() => setIsUwpModalOpen(false)} />

      {/* 未开启自动更新时，手动检查更新发现新版本的确认下载弹窗 */}
      <DownloadPromptModal
        isOpen={isDownloadPromptOpen}
        onClose={() => setIsDownloadPromptOpen(false)}
        pendingUpdateInfo={pendingUpdateInfo}
        updateResult={updateResult}
        appVersion={appVersion}
        onStartDownload={(url) => void handleStartDownload(url)}
        onOpenUrl={handleOpenUrl}
      />
    </div>
  );
};
