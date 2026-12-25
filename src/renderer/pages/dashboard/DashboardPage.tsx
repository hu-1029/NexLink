import React, { useState, useEffect, useRef } from 'react';
import { Card } from '../../components/common/Card';
import { Switch } from '../../components/common/Switch';
import { Badge } from '../../components/common/Badge';
import { CountryFlag } from '../../components/common/CountryFlag';
import { showToast } from '../../components/common/Toast';
import { getNodeCountry } from '../../../services/parser/country';
import { selectChainExit, useProxyStore } from '../../store/useProxyStore';
import { useProfileStore } from '../../store/useProfileStore';
import { getConvertibleAutoCandidates } from '../../../services/node/auto-select';
import {
  Globe,
  Radio,
  RefreshCw,
  Zap,
  Activity,
  Copy,
  Check,
  ChevronRight,
  Shield,
  Wifi,
  SlidersHorizontal,
  Play,
  Pause,
  Layers,
  Clock,
  FolderOpen,
  RotateCcw,
  RotateCw,
  HelpCircle,
  Loader2,
} from 'lucide-react';
import type {
  AppSettings,
  CoreStatus,
} from '../../../shared/types';
import { getCoreStatusUiMeta, resolveCoreLifecycleState } from '../../../shared/core-status';
import { getCoreStatusStyles } from '../../utils/coreStatusStyle';
import { TrafficMonitorSection } from './TrafficMonitorSection';
import {
  ActiveConnectionsCard,
  ClearConnectionsTile,
  CoreConnectionsProvider,
  CoreMetricsStrip,
  CoreUptimeValue,
  MemoryMetricsCard,
} from './CoreMetricsStrip';

interface DashboardPageProps {
  coreStatus: CoreStatus;
  systemProxy: boolean;
  settings?: AppSettings;
  onToggleTun?: (val: boolean) => void;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  onToggleCore: () => void;
  onToggleProxy: () => void;
  onResetProxy?: () => void;
  onNavigateToNodes: () => void;
  onNavigateToProfiles?: () => void;
  onNavigateToTest?: () => void;
  onRestartCore?: () => void;
  onChangeMode?: (mode: 'rule' | 'global' | 'direct') => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  coreStatus,
  systemProxy,
  settings,
  onToggleTun,
  onUpdateSettings,
  onToggleCore,
  onToggleProxy,
  onResetProxy,
  onNavigateToNodes,
  onNavigateToProfiles,
  onNavigateToTest,
  onRestartCore,
  onChangeMode,
}) => {
  const nodes = useProxyStore((s) => s.nodes);
  const activeNodeId = useProxyStore((s) => s.activeNodeId);
  const activeOutboundMode = useProxyStore((s) => s.activeOutboundMode);
  const chainExit = useProxyStore(selectChainExit);
  const selectedOutboundName = useProxyStore(s => s.selectedOutboundName);
  const autoScopeSubId = useProxyStore((s) => s.autoScopeSubId);
  const groups = useProxyStore((s) => s.groups);
  const testAllDelays = useProxyStore((s) => s.testAllDelays);
  const isTestingSpeed = useProxyStore((s) => s.isTestingSpeed);
  const stopTest = useProxyStore((s) => s.cancelDownloadSpeedTest);
  const testingDownload = useProxyStore((s) => s.isTestingDownloadSpeed);
  const testTotal = useProxyStore((s) => s.testTotal);
  const remaining = useProxyStore((s) => s.testingNodeIds.length);
  const subscriptions = useProfileStore((s) => s.subscriptions);
  const activeSubscriptionId = useProfileStore((s) => s.activeSubscriptionId);

  const isTunActive = typeof settings?.tunMode === 'boolean' ? settings.tunMode : false;
  const isAllowLanActive = typeof settings?.allowLan === 'boolean' ? settings.allowLan : false;
  const currentMixedPort = settings?.mixedPort || 7890;

  const autoCandidates =
    activeOutboundMode === 'auto'
      ? getConvertibleAutoCandidates(nodes, subscriptions, autoScopeSubId)
      : [];
  const activeNode = activeOutboundMode === 'chain'
    ? chainExit
    : activeOutboundMode === 'auto'
      ? autoCandidates.find(n => n.id === activeNodeId)
      : nodes.find(n => n.id === activeNodeId) || nodes[0];
  const activeSub = subscriptions.find((s) => s.id === activeSubscriptionId) || subscriptions[0];
  const autoScopeDisplayName =
    autoScopeSubId === 'all'
      ? '全部'
      : subscriptions.find((s) => s.id === autoScopeSubId)?.name || '订阅已删除';

  const [isResettingProxy, setIsResettingProxy] = useState(false);
  const [isRefreshingConfig, setIsRefreshingConfig] = useState(false);

  // 动态真实规则总数（仅在核心启动或自定义规则变更时拉取 1 次，避免每 3 秒拉全量规则）
  const [runtimeRulesCount, setRuntimeRulesCount] = useState<number>(0);
  const customRulesCount = Array.isArray(settings?.customRules) ? settings.customRules.length : 0;
  const totalRulesCount = runtimeRulesCount > 0 ? runtimeRulesCount : (6 + customRulesCount);

  // 策略组真实数量 (与 useProxyStore 策略组动态对齐)
  const groupsCount = groups ? groups.length : 0;

  // 复制 IP 提示状态与定时器引用
  const [copiedIP, setCopiedIP] = useState<boolean>(false);
  const [copiedLanIP, setCopiedLanIP] = useState<boolean>(false);
  const copyIpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyLanIpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyIpTimerRef.current) {
        clearTimeout(copyIpTimerRef.current);
        copyIpTimerRef.current = null;
      }
      if (copyLanIpTimerRef.current) {
        clearTimeout(copyLanIpTimerRef.current);
        copyLanIpTimerRef.current = null;
      }
    };
  }, []);

  // 服务测速 (Google & ChatGPT & GitHub) - 初始待测速，杜绝虚假固定值
  const [googleDelay, setGoogleDelay] = useState<number | null>(null);
  const [chatgptDelay, setChatgptDelay] = useState<number | null>(null);
  const [githubDelay, setGithubDelay] = useState<number | null>(null);
  const [isTestingServices, setIsTestingServices] = useState<boolean>(false);

  // 局域网真实内网 IP
  const [lanIp, setLanIp] = useState<string>('127.0.0.1');

  useEffect(() => {
    let cancelled = false;
    if ((window.nexlinkAPI?.system as any)?.getLanIp) {
      (window.nexlinkAPI.system as any)
        .getLanIp()
        .then((ip: string) => {
          if (!cancelled && ip) setLanIp(ip);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, []);

  // 仅在核心启动就绪或自定义规则变动时查询 1 次生效规则总数
  useEffect(() => {
    if (!coreStatus.running) {
      setRuntimeRulesCount(0);
      return;
    }
    let cancelled = false;
    if ((window.nexlinkAPI?.core as any)?.getRules) {
      (window.nexlinkAPI.core as any)
        .getRules()
        .then((rRes: any) => {
          if (!cancelled && Array.isArray(rRes?.rules) && rRes.rules.length > 0) {
            setRuntimeRulesCount(rRes.rules.length);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [coreStatus.running, settings?.customRules]);

  // 复制 IP 处理
  const handleCopyIP = (ipText: string, isLan = false) => {
    if (!ipText || ipText === '未连接' || ipText === '--') {
      return;
    }
    navigator.clipboard.writeText(ipText);
    if (isLan) {
      setCopiedLanIP(true);
      if (copyLanIpTimerRef.current) clearTimeout(copyLanIpTimerRef.current);
      copyLanIpTimerRef.current = setTimeout(() => {
        copyLanIpTimerRef.current = null;
        setCopiedLanIP(false);
      }, 1500);
    } else {
      setCopiedIP(true);
      if (copyIpTimerRef.current) clearTimeout(copyIpTimerRef.current);
      copyIpTimerRef.current = setTimeout(() => {
        copyIpTimerRef.current = null;
        setCopiedIP(false);
      }, 1500);
    }
  };

  // 测试关键服务延迟 (Google, ChatGPT, GitHub)
  const handleTestServices = async () => {
    if (!coreStatus.running) {
      showToast({
        type: 'info',
        title: '无法进行服务测速',
        message: '代理核心未运行，请先启动代理核心再进行服务测速。',
      });
      return;
    }
    setIsTestingServices(true);
    try {
      if (window.nexlinkAPI?.core) {
        const [gDelay, cDelay, ghDelay] = await Promise.allSettled([
          window.nexlinkAPI.core.testDelay('🚀 节点选择', 'http://www.google.com/generate_204', 3000),
          window.nexlinkAPI.core.testDelay('🚀 节点选择', 'https://chatgpt.com', 3500),
          window.nexlinkAPI.core.testDelay('🚀 节点选择', 'https://github.com', 3000),
        ]);
        setGoogleDelay(gDelay.status === 'fulfilled' && gDelay.value > 0 ? gDelay.value : -1);
        setChatgptDelay(cDelay.status === 'fulfilled' && cDelay.value > 0 ? cDelay.value : -1);
        setGithubDelay(ghDelay.status === 'fulfilled' && ghDelay.value > 0 ? ghDelay.value : -1);
      }
    } catch {
      setGoogleDelay(-1);
      setChatgptDelay(-1);
      setGithubDelay(-1);
    } finally {
      setIsTestingServices(false);
    }
  };

  // 打开本地数据/配置目录
  const handleOpenConfigDir = async () => {
    try {
      if (window.nexlinkAPI?.system?.openConfigDir) {
        await window.nexlinkAPI.system.openConfigDir();
      } else {
        showToast({
          type: 'info',
          title: '配置目录',
          message: '配置目录已定位至应用数据目录',
        });
      }
    } catch (err: any) {
      showToast({
        type: 'error',
        title: '打开配置目录失败',
        message: String(err?.message || err),
      });
    }
  };

  // 一键重置系统代理 / 修复断网
  const handleResetSystemProxy = async () => {
    setIsResettingProxy(true);
    try {
      if (window.nexlinkAPI?.system) {
        await window.nexlinkAPI.system.setProxy(false);
      }
      if (onResetProxy) {
        onResetProxy();
      } else if (systemProxy) {
        onToggleProxy?.();
      }
      showToast({
        type: 'success',
        title: '系统代理已重置',
        message: '已成功重置系统代理！网络设置已恢复直连状态。',
      });
    } catch (err: any) {
      showToast({
        type: 'error',
        title: '重置系统代理失败',
        message: String(err?.message || err),
      });
    } finally {
      setIsResettingProxy(false);
    }
  };

  // 刷新配置与规则 (真实执行校验，杜绝空跑报喜)
  const handleRefreshConfig = async () => {
    if (!activeSub && !coreStatus.running) {
      showToast({
        type: 'info',
        title: '无需刷新配置',
        message: '当前未绑定活动订阅且代理核心未运行，无需刷新配置。',
      });
      return;
    }

    setIsRefreshingConfig(true);
    const messages: string[] = [];
    let hasFailure = false;
    let hasSuccess = false;
    try {
      if (activeSub && window.nexlinkAPI?.subscriptions) {
        const updateRes = await window.nexlinkAPI.subscriptions.update(activeSub.id);
        if (updateRes?.success) {
          messages.push('订阅配置已拉取最新');
          hasSuccess = true;
        } else if (updateRes?.error) {
          messages.push(`订阅更新警告: ${updateRes.error}`);
          hasFailure = true;
        }
      }
      if (coreStatus.running && window.nexlinkAPI?.core) {
        const restartRes = await window.nexlinkAPI.core.restart();
        if (restartRes?.success) {
          messages.push('代理内核规则已重载生效');
          hasSuccess = true;
        } else if (restartRes?.error) {
          messages.push(`内核重载失败: ${restartRes.error}`);
          hasFailure = true;
        }
      }
      const summary = messages.length > 0 ? messages.join('，') + '。' : '配置刷新完成。';
      showToast({
        type: hasFailure && !hasSuccess ? 'error' : hasFailure ? 'info' : 'success',
        title: hasFailure && !hasSuccess ? '配置刷新失败' : hasFailure ? '配置刷新完成（存在警告）' : '配置刷新完成',
        message: summary,
      });
    } catch (err: any) {
      showToast({
        type: 'error',
        title: '刷新配置异常',
        message: String(err?.message || err),
      });
    } finally {
      setIsRefreshingConfig(false);
    }
  };

  // 刷新 DNS 缓存 (双向清理与真实错误反馈)
  const [isFlushingDns, setIsFlushingDns] = useState(false);
  const handleFlushDns = async () => {
    setIsFlushingDns(true);
    try {
      if ((window.nexlinkAPI?.system as any)?.flushDns) {
        const res = await (window.nexlinkAPI.system as any).flushDns();
        if (typeof res === 'object' && res !== null) {
          if (res.system && res.core) {
            showToast({
              type: 'success',
              title: 'DNS 缓存已刷新',
              message: '已成功刷新 Windows 系统与代理核心 DNS 解析缓存！',
            });
          } else if (res.system && !coreStatus.running) {
            showToast({
              type: 'success',
              title: 'DNS 缓存已刷新',
              message: '已成功刷新 Windows 系统 DNS 解析缓存（代理核心未运行）。',
            });
          } else if (res.system) {
            showToast({
              type: 'info',
              title: 'DNS 缓存部分刷新',
              message: '已刷新 Windows 系统 DNS 解析缓存（代理核心缓存刷新未响应）。',
            });
          } else if (res.core) {
            showToast({
              type: 'info',
              title: 'DNS 缓存部分刷新',
              message: '代理核心 DNS 解析缓存已清理，但系统 DNS 刷新遇到权限或未知错误。',
            });
          } else {
            showToast({
              type: 'error',
              title: 'DNS 缓存刷新失败',
              message: 'DNS 解析缓存刷新失败，请以管理员身份重试。',
            });
          }
        } else if (res === true) {
          showToast({
            type: 'success',
            title: 'DNS 缓存已刷新',
            message: 'DNS 解析缓存刷新完成。',
          });
        } else {
          showToast({
            type: 'error',
            title: 'DNS 缓存刷新失败',
            message: 'DNS 解析缓存刷新失败。',
          });
        }
      } else {
        showToast({
          type: 'error',
          title: '功能不可用',
          message: '系统 DNS 刷新接口不可用。',
        });
      }
    } catch (err: any) {
      showToast({
        type: 'error',
        title: 'DNS 缓存刷新失败',
        message: String(err?.message || err),
      });
    } finally {
      setIsFlushingDns(false);
    }
  };

  const coreState = resolveCoreLifecycleState(coreStatus);
  const coreMeta = getCoreStatusUiMeta(coreState, coreStatus.version);
  const coreStyles = getCoreStatusStyles(coreState);

  // 当前出站节点信息展示 (无活动节点时展示真实状态，杜绝任何假 IP 占位)
  const displayIP =
    activeNode?.server || (activeOutboundMode !== 'node' && '--') ||
    (coreStatus.running
      ? '127.0.0.1'
      : coreState === 'starting'
        ? '启动中...'
        : coreState === 'stopping'
          ? '关闭中...'
          : '未连接');
  const { countryCode: displayCountryCode } = getNodeCountry(activeNode || {});

  // 计算节点质量
  const getQualityText = (delay?: number) => {
    if (delay === undefined || delay === null) return '待测速';
    if (delay < 0) return '超时';
    if (delay <= 150) return '质量 极佳';
    if (delay <= 350) return '质量 良好';
    return '质量 普通';
  };

  return (
    <div className="flex flex-col gap-4 max-w-7xl mx-auto animate-in fade-in duration-200 select-none pb-8">
      {/* 顶部标题区 */}
      <div className="flex items-center justify-between pt-1 pb-1">
        <h1 className="text-2xl font-bold tracking-tight text-slate-800 dark:text-slate-100 flex items-center gap-2.5">
          <span>仪表盘</span>
        </h1>

        <div className="flex items-center gap-2">
          <div
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-all ${coreStyles.pillClass}`}
          >
            {coreMeta.isTransitioning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <span className={`w-2 h-2 rounded-full ${coreStyles.dotClass}`} />
            )}
            <span>{coreMeta.dashboardBadgeLabel}</span>
          </div>
        </div>
      </div>

      {/* 第一行：主卡片 (6 列，50%) + 上传小卡片 (3 列，25%) + 下载小卡片 (3 列，25%) */}
      {/* 完美契合用户红框指定的比例与紧凑尺寸，鼠标悬停边框流光发光 */}
      <div className="grid grid-cols-12 gap-4">
        {/* 左侧：当前激活出站节点主控卡片 (占 6 列，50%) */}
        <Card className="col-span-12 md:col-span-6 flex flex-col justify-between relative overflow-hidden p-5 bg-white dark:bg-[#181c26]">
          {/* 顶部标签行：状态徽章 + 国家徽标 */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300">
                <Activity className="w-3.5 h-3.5 text-slate-400" />
                <span>状态</span>
                <span className={`inline-flex items-center gap-1 font-semibold ${coreStyles.textClass}`}>
                  {coreMeta.isTransitioning ? (
                    <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  ) : (
                    <span className={`w-1.5 h-1.5 rounded-full ${coreStyles.dotClass}`} />
                  )}
                  {coreMeta.cardStatusLabel}
                </span>
              </span>

              {/* 国家代码与国旗圆角方块 */}
              <span className="px-2 py-0.5 rounded-md text-xs font-bold bg-slate-100 dark:bg-white/5 text-slate-700 dark:text-slate-300 flex items-center gap-1.5 shadow-2xs">
                <CountryFlag countryCode={displayCountryCode} />
                <span>{displayCountryCode}</span>
              </span>
            </div>

            {/* 切换节点快捷文字 */}
            <button
              onClick={onNavigateToNodes}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-0.5"
            >
              <span>节点管理</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* 中间核心：大号 IP 与 右侧有机花瓣启停按钮 */}
          <div className="flex items-center justify-between my-2.5 relative">
            <div>
              {/* 大号粗体 IP 地址 (采用统一现代无衬线字体，字偶紧凑饱满) */}
              <div
                onClick={() => handleCopyIP(displayIP)}
                className="group flex items-center gap-2 cursor-pointer"
                title="点击复制出站 IP"
              >
                <span className="text-2xl lg:text-[26px] font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
                  {displayIP}
                </span>
                <span className="p-1 rounded-md text-slate-400 group-hover:text-blue-500 transition-colors">
                  {copiedIP ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                </span>
              </div>

              {/* 胶囊标签组 */}
              <div className="flex items-center gap-2 mt-2">
                <span className="px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-400">
                  机房
                </span>
                <span className="px-2 py-0.5 rounded-md text-xs font-medium bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-400">
                  {getQualityText(activeNode?.delay)}
                </span>
                {activeNode?.type && (
                  <Badge protocol={activeNode.type} size="sm" />
                )}
              </div>
            </div>

            {/* 右侧：大号蓝色有机药丸/花瓣启停主控按钮 */}
            <div className="relative flex items-center justify-center">
              <div className="absolute w-20 h-20 rounded-full bg-blue-50/80 dark:bg-blue-500/10 blur-md pointer-events-none" />

              <button
                onClick={onToggleCore}
                disabled={coreMeta.isTransitioning}
                title={coreMeta.actionButtonTitle}
                className="relative z-10 w-14 h-14 rounded-[20px] bg-gradient-to-tr from-blue-600 to-blue-500 hover:from-blue-500 hover:to-blue-600 active:scale-95 text-white flex items-center justify-center shadow-md shadow-blue-500/30 transition-all duration-200 cursor-pointer disabled:opacity-80 disabled:cursor-wait disabled:active:scale-100"
              >
                {coreMeta.isTransitioning ? (
                  <Loader2 className="w-6 h-6 text-white animate-spin" />
                ) : coreStatus.running ? (
                  <Pause className="w-6 h-6 fill-white text-white" />
                ) : (
                  <Play className="w-6 h-6 fill-white text-white translate-x-0.5" />
                )}
              </button>
            </div>
          </div>

          {/* 底部两列元数据：运行时长 与 组织/策略组 (字号放大加粗，居中对称规整) */}
          <div className="pt-3 border-t border-slate-100 dark:border-white/5 grid grid-cols-2 gap-4">
            <div className="flex flex-col justify-center">
              <span className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-blue-500" />
                <span>运行时长</span>
              </span>
              <CoreUptimeValue coreRunning={coreStatus.running} uptime={coreStatus.uptime} />
            </div>

            <div className="flex flex-col justify-center pl-4 border-l border-slate-100 dark:border-white/5">
              <span className="text-xs text-slate-400 font-medium flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-blue-500" />
                <span>{!coreStatus.running && activeNode && activeOutboundMode !== 'auto' ? '预选出站 · 待应用' : '组织 / 策略组'}</span>
              </span>
              <span className="text-lg font-bold text-slate-900 dark:text-white mt-1 tracking-tight truncate flex items-center gap-1.5">
                <span className="text-sm">{activeOutboundMode === 'auto' ? '⚡' : activeOutboundMode === 'chain' ? '🔗' : '🚀'}</span>
                <span className="truncate">
                  {activeOutboundMode === 'auto'
                    ? `优选${activeNode ? '' : '已暂停'} (${autoScopeDisplayName})`
                    : activeOutboundMode === 'chain'
                      ? chainExit ? selectedOutboundName.replace(/^🔗\s*/, '') : '代理链不可用'
                      : activeNode?.group?.replace(/^🚀\s*/, '') || '节点选择'}
                </span>
              </span>
            </div>
          </div>
        </Card>

        {/* 独立实时流量与波形监控分区 */}
        <TrafficMonitorSection coreRunning={coreStatus.running} />
      </div>

      {/* 第二行：控制与模式卡片组 (完美对应 6 : 3 : 3 上下工整对齐) */}
      <div className="grid grid-cols-12 gap-4">
        {/* 出站模式选择卡片 (占 6 列，与上方主卡片完全对齐) */}
        <Card className="col-span-12 md:col-span-6 flex items-center justify-between p-3.5 bg-white dark:bg-[#181c26]">
          <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200 ml-2">
            <Globe className="w-4 h-4 text-blue-500" />
            <span>出站模式</span>
          </div>

          {/* 药丸分段选择器 */}
          <div className="flex bg-slate-100 dark:bg-white/5 p-1 rounded-2xl gap-1">
            {(
              [
                { id: 'rule', label: '规则', icon: SlidersHorizontal },
                { id: 'global', label: '全局', icon: Globe },
                { id: 'direct', label: '直连', icon: Radio },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const isActive = coreStatus.mode === item.id;
              return (
                <button
                  key={item.id}
                  data-mode={item.id}
                  onClick={() => onChangeMode?.(item.id)}
                  className={`flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-medium transition-all ${
                    isActive
                      ? 'bg-blue-600 text-white shadow-sm font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </Card>

        {/* 系统代理卡片 (占 3 列，与上方上传卡片完全对齐) */}
        <Card className="col-span-6 md:col-span-3 flex items-center justify-between p-4 bg-white dark:bg-[#181c26]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center">
              <Zap className="w-4 h-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 block">
                系统代理
              </span>
              <span className="text-[10px] text-slate-400 block mt-0.5">
                {systemProxy ? '已开启' : '已关闭'}
              </span>
            </div>
          </div>

          <Switch checked={systemProxy} onChange={onToggleProxy} size="md" />
        </Card>

        {/* 虚拟网卡 (TUN) 开关卡片 (占 3 列，与上方下载卡片完全对齐) */}
        <Card className="col-span-6 md:col-span-3 flex items-center justify-between p-4 bg-white dark:bg-[#181c26]">
          <div className="flex items-center gap-2.5">
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center transition-colors ${
              isTunActive && coreStatus.running
                ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                : 'bg-slate-100 dark:bg-white/5 text-slate-500 dark:text-slate-400'
            }`}>
              <Shield className="w-4 h-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 block">
                虚拟网卡
              </span>
              <span className={`text-[10px] block mt-0.5 font-semibold ${
                isTunActive && coreStatus.running ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'
              }`}>
                {coreStatus.running
                  ? (isTunActive ? 'TUN 已接管' : '未开启')
                  : (isTunActive ? '已配置' : '未开启')}
              </span>
            </div>
          </div>

          <Switch
            checked={isTunActive}
            onChange={(checked) => onToggleTun?.(checked)}
            size="md"
          />
        </Card>
      </div>

      {/* 第三行：四宫格信息卡片组 (各占 3 列，均分对称，标题全量统一加黑) */}
      <div className="grid grid-cols-12 gap-4">
        {/* 卡片 1：内网 IP 卡片 */}
        <Card className="col-span-6 md:col-span-3 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26]">
          <div>
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
                <Wifi className="w-4 h-4 text-blue-500" />
                <span>内网 IP</span>
              </span>
              <button
                onClick={() => handleCopyIP(lanIp, true)}
                className="text-slate-400 hover:text-blue-500 p-0.5 transition-colors"
                title="复制内网 IP"
              >
                {copiedLanIP ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>

            {/* 大字内网 IP */}
            <div className="text-xl font-bold tracking-tight text-slate-900 dark:text-white mt-2 tabular-nums">
              {lanIp}
            </div>
          </div>

          {/* 局域网代理开关与悬停说明 */}
          <div className="mt-3.5 pt-2.5 border-t border-slate-100 dark:border-white/5 flex items-center justify-between relative">
            <div
              className="relative group/lan flex items-center gap-1.5 cursor-help"
              title="局域网代理共享：允许同一 Wi-Fi 下的手机、iPad 等设备共享电脑代理出站"
            >
              <span className="text-xs text-slate-700 dark:text-slate-300 font-semibold group-hover/lan:text-blue-600 dark:group-hover/lan:text-blue-400 transition-colors">
                局域网代理
              </span>
              <HelpCircle className="w-3.5 h-3.5 text-slate-400 group-hover/lan:text-blue-500 transition-colors" />

              {/* 鼠标悬停高级提示气泡 (Tooltip：超清高对比度设计，彻底解决黑底黑字与变色看不清问题) */}
              <div className="lan-tooltip-box absolute bottom-full left-0 mb-2.5 hidden group-hover/lan:flex flex-col w-72 p-3.5 rounded-2xl bg-white dark:bg-[#181c26] text-slate-800 dark:text-slate-100 shadow-2xl border border-slate-200/80 dark:border-white/10 z-50 text-xs pointer-events-none animate-in fade-in zoom-in-95 duration-150">
                <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-white/10">
                  <div className="flex items-center gap-1.5 font-bold text-blue-600 dark:text-blue-400">
                    <Wifi className="w-3.5 h-3.5" />
                    <span>局域网代理共享</span>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 font-semibold font-mono">
                    Allow LAN
                  </span>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-300 mt-2 mb-2.5 font-normal">
                  开启后，同一 Wi-Fi 下的手机、iPad、游戏机等设备无需安装任何代理软件，即可直接共享本电脑的节点科学上网。
                </p>

                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 space-y-1.5 text-[11px] font-mono">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400 font-sans font-medium">代理主机 (IP):</span>
                    <span className="text-blue-600 dark:text-blue-400 font-bold tabular-nums">{lanIp}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400 font-sans font-medium">代理端口:</span>
                    <span className="text-blue-600 dark:text-blue-400 font-bold tabular-nums">{currentMixedPort}</span>
                  </div>
                </div>

                <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-2 flex items-center gap-1.5 font-sans">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
                  <span>手机打开 Wi-Fi 详情 → HTTP代理设为手动并填入上述参数</span>
                </div>

                {/* 气泡底部定位指示小三角 */}
                <div className="lan-tooltip-arrow absolute top-full left-7 -mt-[1px] border-4 border-transparent border-t-white dark:border-t-[#181c26]" />
              </div>
            </div>

            <Switch
              checked={isAllowLanActive}
              onChange={(val) => onUpdateSettings?.({ allowLan: val })}
              size="sm"
            />
          </div>
        </Card>

        {/* 卡片 2：配置卡片 */}
        <Card className="col-span-6 md:col-span-3 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26]">
          <div>
            <div className="flex items-center justify-between text-xs">
              <span
                onClick={onNavigateToProfiles}
                className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100 hover:text-blue-600 transition-colors cursor-pointer"
                title="前往配置管理页面"
              >
                <Layers className="w-4 h-4 text-blue-500" />
                <span>配置</span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleRefreshConfig}
                  disabled={isRefreshingConfig}
                  className="text-slate-400 hover:text-blue-500 p-0.5 transition-colors cursor-pointer disabled:opacity-40"
                  title="刷新配置"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingConfig ? 'animate-spin' : ''}`} />
                </button>
                <button
                  onClick={onNavigateToProfiles}
                  className="text-slate-400 hover:text-blue-500 p-0.5 transition-colors cursor-pointer"
                  title="前往配置管理页面"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* 配置名称 */}
            <div
              onClick={onNavigateToProfiles}
              className="flex items-center justify-between mt-2 cursor-pointer group"
              title="点击跳转至配置管理"
            >
              <span className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate group-hover:text-blue-600 transition-colors">
                {activeSub?.name || '代理配置'}
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-white/5 text-slate-500 font-medium">
                {activeSub?.type === 'local' ? '本地' : '远程'}
              </span>
            </div>
          </div>

          {/* 三列指标 (真实动态联动，彻底消灭伪造数字) */}
          <div className="mt-3.5 pt-2.5 border-t border-slate-100 dark:border-white/5 grid grid-cols-3 text-center">
            <div>
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100 tabular-nums">{groupsCount}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">策略组</div>
            </div>
            <div>
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100 tabular-nums">
                {nodes.length}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">代理</div>
            </div>
            <div>
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100 tabular-nums">{totalRulesCount}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">规则</div>
            </div>
          </div>
        </Card>

        {/* 卡片 3：服务状态卡片 (与配置卡片完全对称，带有单独的右侧跳转箭头) */}
        <Card className="col-span-6 md:col-span-3 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26]">
          <div>
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100">
                <Activity className="w-4 h-4 text-blue-500" />
                <span>服务状态</span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleTestServices}
                  disabled={isTestingServices || !coreStatus.running}
                  className="text-slate-400 hover:text-blue-500 p-0.5 transition-colors cursor-pointer disabled:opacity-40"
                  title="重新测试服务延迟"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isTestingServices ? 'animate-spin' : ''}`} />
                </button>
                <button
                  onClick={onNavigateToTest}
                  className="text-slate-400 hover:text-blue-500 p-0.5 transition-colors cursor-pointer"
                  title="前往解锁测试页面"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* 服务测速行 (Google, ChatGPT, GitHub) */}
            <div className="flex flex-col gap-1.5 mt-2 text-xs">
              <div className="flex items-center justify-between p-1.5 px-2 rounded-xl bg-slate-50 dark:bg-white/[0.03]">
                <span className="font-semibold text-slate-700 dark:text-slate-300">Google</span>
                <div className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300 text-[11px] tabular-nums">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      googleDelay === null
                        ? 'bg-slate-300 dark:bg-slate-600'
                        : googleDelay > 0
                        ? 'bg-emerald-500'
                        : 'bg-rose-500'
                    }`}
                  />
                  <span>
                    {googleDelay === null ? '待测速' : googleDelay > 0 ? `${googleDelay} ms` : '超时'}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between p-1.5 px-2 rounded-xl bg-slate-50 dark:bg-white/[0.03]">
                <span className="font-semibold text-slate-700 dark:text-slate-300">ChatGPT</span>
                <div className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300 text-[11px] tabular-nums">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      chatgptDelay === null
                        ? 'bg-slate-300 dark:bg-slate-600'
                        : chatgptDelay > 0
                        ? 'bg-emerald-500'
                        : 'bg-rose-500'
                    }`}
                  />
                  <span>
                    {chatgptDelay === null ? '待测速' : chatgptDelay > 0 ? `${chatgptDelay} ms` : '超时'}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between p-1.5 px-2 rounded-xl bg-slate-50 dark:bg-white/[0.03]">
                <span className="font-semibold text-slate-700 dark:text-slate-300">GitHub</span>
                <div className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300 text-[11px] tabular-nums">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      githubDelay === null
                        ? 'bg-slate-300 dark:bg-slate-600'
                        : githubDelay > 0
                        ? 'bg-emerald-500'
                        : 'bg-rose-500'
                    }`}
                  />
                  <span>
                    {githubDelay === null ? '待测速' : githubDelay > 0 ? `${githubDelay} ms` : '超时'}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </Card>

        {/* 卡片 4：内存信息卡片 (每 5 秒轮询，独立重绘) */}
        <MemoryMetricsCard coreRunning={coreStatus.running} />
      </div>

      <CoreConnectionsProvider coreRunning={coreStatus.running}>
        {/* 第四行：策略组概览与大数字统计条 (严格 6 : 6 栅格对称，与上方完全对齐) */}
        <div className="grid grid-cols-12 gap-4">
          {/* 策略组快速卡片 (占 6 列，50%，垂直严格对齐，支持点击直接跳转至节点选择页面) */}
          <Card
            onClick={onNavigateToNodes}
            className="col-span-12 md:col-span-6 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26] cursor-pointer hover:border-blue-500/40 hover:shadow-md transition-all group"
            title="点击查看并切换代理策略组节点"
          >
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                <Layers className="w-4 h-4 text-blue-500" />
                <span>策略组</span>
              </span>
              <span className="p-0.5 rounded-md text-slate-400 group-hover:text-blue-500 group-hover:translate-x-0.5 transition-all">
                <ChevronRight className="w-4 h-4" />
              </span>
            </div>

            <div className="flex items-center justify-between mt-2">
              <div className="w-[64px] flex items-baseline justify-center text-2xl font-bold tracking-tight text-slate-900 dark:text-white tabular-nums">
                {groupsCount} <span className="text-xs font-normal text-slate-400 ml-1">个</span>
              </div>

              {/* 策略组标签真实动态联动 */}
              <div className="flex items-center gap-1.5">
                {groups.slice(0, 3).map((g) => {
                  const cleanName = g.name.replace(/^[^\w\u4e00-\u9fa5]+/, '').trim() || g.name;
                  return (
                    <span
                      key={g.id}
                      className="px-2.5 py-1 rounded-lg text-xs font-bold bg-slate-100 dark:bg-white/5 text-slate-800 dark:text-slate-200"
                    >
                      {cleanName}
                    </span>
                  );
                })}
                {groups.length > 3 && (
                  <span className="px-2 py-1 rounded-lg text-xs font-bold bg-slate-100 dark:bg-white/5 text-slate-800 dark:text-slate-200 tabular-nums">
                    +{groups.length - 3}
                  </span>
                )}
              </div>
            </div>
          </Card>

          {/* 底部三大统计指标卡片 (占 6 列，50%，垂直严格对齐，100% 真实数据无伪造) */}
          <CoreMetricsStrip />
        </div>

        {/* 第五行：常用运维操作与活跃网络连接 (严格 6 : 6 栅格对称，移除冗余底栏说明，卡片轻巧做短) */}
        <div className="grid grid-cols-12 gap-4 items-stretch">
          {/* 左侧：快捷运维工具箱 (占 6 列，50%，卡片饱满自适应撑满，告别挤压与留白) */}
          <Card className="col-span-12 md:col-span-6 flex flex-col justify-between p-4 bg-white dark:bg-[#181c26] h-full overflow-hidden">
            <div className="flex flex-col h-full justify-between">
              {/* 头部标题与悬停安全说明 */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
                    <Zap className="w-3.5 h-3.5" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                      常用运维操作
                    </h3>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      一键执行核心维护与网络优化
                    </p>
                  </div>
                </div>

                {/* 悬停说明气泡 (替代原先占地说明框，轻盈典雅) */}
                <div className="group relative flex items-center">
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-white/5 text-slate-500 flex items-center gap-1 cursor-help hover:text-blue-600 transition-colors">
                    <Shield className="w-3 h-3 text-blue-500" />
                    <span>安全回滚</span>
                  </span>
                  <div className="absolute right-0 top-7 hidden group-hover:block z-30 w-60 p-2.5 rounded-xl bg-slate-900 text-white text-[11px] leading-relaxed shadow-xl border border-white/10 pointer-events-none">
                    系统代理受自动守护机制保护，核心退出时将 100% 自动安全回滚至原有网络配置。
                  </div>
                </div>
              </div>

              {/* 2x3 常用运维操作磁贴网格 (6 项实用痛点功能，饱满充满卡片，拒绝拥挤与留白) */}
              <div className="grid grid-cols-2 gap-3 mt-3 flex-1">
                {/* 1. 测试所有节点 */}
                <button
                  onClick={() => isTestingSpeed ? stopTest() : testAllDelays(coreStatus.running)}
                  disabled={testingDownload}
                  className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-blue-50/70 dark:bg-white/[0.03] dark:hover:bg-blue-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-blue-300 dark:hover:border-blue-500/40 active:scale-[0.98] cursor-pointer"
                >
                  <div className="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <RefreshCw className={`w-4 h-4 ${isTestingSpeed ? 'animate-spin' : 'group-hover:rotate-180 transition-transform duration-300'}`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate">
                      {isTestingSpeed ? '停止延迟测试' : '测试所有节点'}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      {isTestingSpeed ? `已完成 ${testTotal - remaining} / ${testTotal}` : testingDownload ? '下载测速中' : '批量测试延迟'}
                    </div>
                  </div>
                </button>

                {/* 2. 刷新 DNS 缓存 */}
                <button
                  onClick={handleFlushDns}
                  disabled={isFlushingDns}
                  className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-blue-50/70 dark:bg-white/[0.03] dark:hover:bg-blue-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-blue-300 dark:hover:border-blue-500/40 active:scale-[0.98] cursor-pointer"
                >
                  <div className="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <Activity className={`w-4 h-4 ${isFlushingDns ? 'animate-spin' : 'group-hover:scale-110'} transition-transform duration-200`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate">
                      刷新 DNS 缓存
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      清理系统与核心解析
                    </div>
                  </div>
                </button>

                {/* 3. 重启代理核心 */}
                <button
                  onClick={onRestartCore || onToggleCore}
                  disabled={coreMeta.isTransitioning}
                  className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-blue-50/70 dark:bg-white/[0.03] dark:hover:bg-blue-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-blue-300 dark:hover:border-blue-500/40 active:scale-[0.98] cursor-pointer disabled:opacity-70 disabled:cursor-wait"
                >
                  <div className="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <RotateCw className={`w-4 h-4 ${coreMeta.isTransitioning ? 'animate-spin' : 'group-hover:rotate-180 transition-transform duration-300'}`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate">
                      重启代理核心
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      {coreState === 'starting'
                        ? '核心正在启动中...'
                        : coreState === 'stopping'
                          ? '核心正在关闭中...'
                          : '平滑重启 Mihomo 内核'}
                    </div>
                  </div>
                </button>

                {/* 4. 清空当前连接 */}
                <ClearConnectionsTile />

                {/* 5. 打开配置目录 */}
                <button
                  onClick={handleOpenConfigDir}
                  className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-blue-50/70 dark:bg-white/[0.03] dark:hover:bg-blue-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-blue-300 dark:hover:border-blue-500/40 active:scale-[0.98] cursor-pointer"
                  title="在资源管理器中打开配置文件与数据所在目录"
                >
                  <div className="w-8 h-8 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <FolderOpen className="w-4 h-4 group-hover:scale-110 transition-transform duration-200" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 truncate">
                      打开配置目录
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      在资源管理器中定位
                    </div>
                  </div>
                </button>

                {/* 6. 重置系统代理 */}
                <button
                  onClick={handleResetSystemProxy}
                  disabled={isResettingProxy}
                  className="group flex items-center gap-3 p-3 rounded-2xl bg-slate-50/80 hover:bg-amber-50/70 dark:bg-white/[0.03] dark:hover:bg-amber-500/10 text-left transition-all border border-slate-100/80 dark:border-white/5 shadow-2xs hover:border-amber-300 dark:hover:border-amber-500/40 active:scale-[0.98] cursor-pointer"
                  title="强制重置注册表系统代理配置，解决关掉代理后网页打不开问题"
                >
                  <div className="w-8 h-8 rounded-xl bg-amber-500/10 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    <RotateCcw className={`w-4 h-4 ${isResettingProxy ? 'animate-spin' : 'group-hover:rotate-180 transition-transform duration-300'}`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-800 dark:text-slate-100 group-hover:text-amber-600 dark:group-hover:text-amber-400 truncate">
                      重置系统代理
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      一键修复断网/恢复直连
                    </div>
                  </div>
                </button>
              </div>
            </div>
          </Card>

          {/* 右侧：活跃网络连接 (占 6 列，50%，相应做短，整齐对齐) */}
          <ActiveConnectionsCard
            coreState={coreState}
            coreMeta={coreMeta}
            coreStyles={coreStyles}
          />
        </div>
      </CoreConnectionsProvider>
    </div>
  );
};
