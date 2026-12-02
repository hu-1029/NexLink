import type { CoreLifecycleState, CoreStatus } from './types';

/**
 * 规范化解析核心生命周期状态（兼容未显式携带 state 字段的历史状态对象）
 */
export function resolveCoreLifecycleState(
  status?: Pick<CoreStatus, 'running' | 'state'> | null,
  fallbackRunning = false
): CoreLifecycleState {
  if (
    status?.state === 'stopped' ||
    status?.state === 'starting' ||
    status?.state === 'running' ||
    status?.state === 'stopping'
  ) {
    return status.state;
  }
  const isRunning = status ? status.running : fallbackRunning;
  return isRunning ? 'running' : 'stopped';
}

export function isCoreTransitioningState(state: CoreLifecycleState): boolean {
  return state === 'starting' || state === 'stopping';
}

export interface CoreStatusUiMeta {
  state: CoreLifecycleState;
  isTransitioning: boolean;
  titlebarLabel: string;
  dashboardBadgeLabel: string;
  cardStatusLabel: string;
  sidebarStatusLabel: string;
  sidebarTooltipStatus: string;
  settingsBadgeLabel: string;
  trayMenuLabel: string;
  connectionsSubtitle: string;
  connectionsBadgeLabel: string;
  actionButtonTitle: string;
}

/**
 * 统一映射核心四态（已停止 / 启动中 / 运行中 / 关闭中）在各界面区域的展示文案与过渡标记
 */
export function getCoreStatusUiMeta(
  state: CoreLifecycleState,
  version?: string
): CoreStatusUiMeta {
  switch (state) {
    case 'starting':
      return {
        state,
        isTransitioning: true,
        titlebarLabel: '核心启动中',
        dashboardBadgeLabel: '核心启动中',
        cardStatusLabel: '启动中',
        sidebarStatusLabel: '启动中',
        sidebarTooltipStatus: '启动中',
        settingsBadgeLabel: '启动中',
        trayMenuLabel: '代理内核：启动中',
        connectionsSubtitle: '正在启动核心并建立代理监听...',
        connectionsBadgeLabel: '启动中',
        actionButtonTitle: '核心启动中...',
      };
    case 'running':
      return {
        state,
        isTransitioning: false,
        titlebarLabel: '核心运行中',
        dashboardBadgeLabel: version ? `核心正常运行 (${version})` : '核心正常运行',
        cardStatusLabel: '运行中',
        sidebarStatusLabel: '在线',
        sidebarTooltipStatus: '运行中',
        settingsBadgeLabel: '运行中',
        trayMenuLabel: '代理内核：运行中',
        connectionsSubtitle: '实时捕获当前网络出站请求流',
        connectionsBadgeLabel: '规则分流中',
        actionButtonTitle: '点击暂停核心',
      };
    case 'stopping':
      return {
        state,
        isTransitioning: true,
        titlebarLabel: '核心关闭中',
        dashboardBadgeLabel: '核心关闭中',
        cardStatusLabel: '关闭中',
        sidebarStatusLabel: '关闭中',
        sidebarTooltipStatus: '关闭中',
        settingsBadgeLabel: '关闭中',
        trayMenuLabel: '代理内核：关闭中',
        connectionsSubtitle: '正在停止核心并安全恢复系统代理...',
        connectionsBadgeLabel: '关闭中',
        actionButtonTitle: '核心关闭中...',
      };
    case 'stopped':
    default:
      return {
        state: 'stopped',
        isTransitioning: false,
        titlebarLabel: '未连接',
        dashboardBadgeLabel: '核心已停止',
        cardStatusLabel: '已停止',
        sidebarStatusLabel: '离线',
        sidebarTooltipStatus: '已停止',
        settingsBadgeLabel: '已停止',
        trayMenuLabel: '代理内核：未启动',
        connectionsSubtitle: '核心未启动，暂无活动连接',
        connectionsBadgeLabel: '未连接',
        actionButtonTitle: '点击启动核心',
      };
  }
}
