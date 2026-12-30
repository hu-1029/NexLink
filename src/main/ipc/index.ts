import * as Electron from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc-events';
import { resolveSelectedNodeName } from '../../shared/constants';
import type {
  AppInfo,
  AppSettings,
  CoreStatus,
  DownloadMode,
  DownloadResult,
  ProfileItem,
  ProxyNode,
  SubscriptionProgress,
  SystemProxyConfig,
  TrafficPeriodSummary,
} from '../../shared/types';
import { mihomoManager } from '../core/mihomo-process';
import { systemProxyManager } from '../network/system-proxy';
import { getPreferredPhysicalIPv4 } from '../network/interface-utils';
import { checkTunPrerequisites, isCurrentProcessAdmin, restartAsAdmin } from '../network/tun-checker';
import {
  backupUnverifiedMihomoBinary,
  installTunServiceWithFallback,
  tunServiceManager,
} from '../network/service-manager';
import { storageManager, subscriptionSummary, type AppPersistedState } from '../storage/store';
import { subscriptionManager } from '../subscription/manager';
import { DetectionBatch } from '../subscription/detection-batch';
import { resolveSafeLocalProfilePath } from '../subscription/fetcher';
import { buildMihomoConfig } from '../core/config-builder';
import { smartParse } from '../../services/importer/smart-importer';
import { validateIpImport } from '../../services/importer/ip-port';
import { isValidPort } from '../../services/node/node-utils';
import { NetworkTester } from '../services/network-tester';
import { downloadFailure, nodeSpeedTester } from '../services/speed-tester';
import { uwpToolService } from '../services/uwp-tool';
import { updateService } from '../services/updater';
import { coreUpdaterService } from '../services/core-updater';

const app = Electron.app;
const defaultIpcMain = Electron.ipcMain;
const networkTester = new NetworkTester(mihomoManager);

export interface IpcHandlerOptions {
  onSettingsUpdated?: (settings: Partial<AppSettings>) => void;
  onCoreStatusUpdated?: (status: CoreStatus) => void;
  ipcMainInstance?: Pick<Electron.IpcMain, 'handle' | 'removeHandler'>;
}

export const VALID_LOG_LEVELS = new Set(['debug', 'info', 'warning', 'error']);

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 校验并标准化 CORE_START / CORE_RESTART 传入载荷，拦截非法结构与越界端口
 */
export function resolveCoreLifecyclePayload(
  payload: unknown,
  persistedSettings: AppSettings,
  persistedNodes: ProxyNode[],
  state: AppPersistedState
): { nodes: ProxyNode[]; settings: AppSettings; selectedNodeName?: string } {
  if (payload !== undefined && payload !== null && !isPlainObject(payload)) {
    throw new Error('无效的核心启动参数载荷: 必须为对象');
  }

  const raw = isPlainObject(payload) ? payload : {};

  if (raw.selectedNodeName !== undefined && typeof raw.selectedNodeName !== 'string') {
    throw new Error('无效的核心启动参数: selectedNodeName 必须为字符串');
  }

  let nodes = persistedNodes;
  if (raw.nodes !== undefined) {
    if (!Array.isArray(raw.nodes)) {
      throw new Error('无效的核心启动参数: nodes 必须为数组');
    }
    for (const node of raw.nodes) {
      if (!isPlainObject(node)) {
        throw new Error('无效的核心启动参数: nodes 包含非法的节点对象');
      }
      if (node.port !== undefined && !isValidPort(node.port)) {
        throw new Error(`无效的核心启动参数: 节点端口非法 (${String(node.port)})`);
      }
    }
    nodes = raw.nodes as ProxyNode[];
  }

  let settings = persistedSettings;
  if (raw.settings !== undefined) {
    if (!isPlainObject(raw.settings)) {
      throw new Error('无效的核心启动参数: settings 必须为对象');
    }
    const inputSettings = raw.settings;
    if (inputSettings.mixedPort !== undefined && !isValidPort(inputSettings.mixedPort)) {
      throw new Error(`系统混合代理端口非法 (必须为 1-65535 整数): ${inputSettings.mixedPort}`);
    }
    if (inputSettings.apiPort !== undefined && !isValidPort(inputSettings.apiPort)) {
      throw new Error(`控制端口非法 (必须为 1-65535 整数): ${inputSettings.apiPort}`);
    }
    if (
      inputSettings.mode !== undefined &&
      !['rule', 'global', 'direct'].includes(inputSettings.mode)
    ) {
      throw new Error(`非法的代理运行模式: ${String(inputSettings.mode)}`);
    }
    if (
      inputSettings.logLevel !== undefined &&
      (typeof inputSettings.logLevel !== 'string' || !VALID_LOG_LEVELS.has(inputSettings.logLevel))
    ) {
      throw new Error(`非法的日志级别: ${String(inputSettings.logLevel)}`);
    }
    if (inputSettings.tunMode !== undefined && typeof inputSettings.tunMode !== 'boolean') {
      throw new Error('无效的核心启动参数: tunMode 必须为布尔值');
    }
    if (inputSettings.allowLan !== undefined && typeof inputSettings.allowLan !== 'boolean') {
      throw new Error('无效的核心启动参数: allowLan 必须为布尔值');
    }
    if (inputSettings.ipv6 !== undefined && typeof inputSettings.ipv6 !== 'boolean') {
      throw new Error('无效的核心启动参数: ipv6 必须为布尔值');
    }
    if (inputSettings.systemProxy !== undefined && typeof inputSettings.systemProxy !== 'boolean') {
      throw new Error('无效的核心启动参数: systemProxy 必须为布尔值');
    }
    if (inputSettings.dns !== undefined && !isPlainObject(inputSettings.dns)) {
      throw new Error('无效的核心启动参数: dns 必须为对象');
    }

    const targetMixedPort = Number(inputSettings.mixedPort ?? persistedSettings.mixedPort ?? 7890);
    const targetApiPort = Number(inputSettings.apiPort ?? persistedSettings.apiPort ?? 9097);
    if (targetMixedPort === targetApiPort) {
      throw new Error(`端口冲突: 混合代理端口与控制端口不能相同 (${targetMixedPort})`);
    }

    settings = {
      ...persistedSettings,
      ...inputSettings,
      ...(inputSettings.dns
        ? { dns: { ...(persistedSettings.dns || {}), ...inputSettings.dns } }
        : {}),
    } as AppSettings;
  }

  const selectedNodeName = resolveSelectedNodeName(nodes, state, settings.proxyChains, raw.selectedNodeName);

  return { nodes, settings, selectedNodeName };
}

export const SUB_NAME_MAX_LENGTH = 100;
export const SUB_URL_MAX_LENGTH = 4096;
export const SUB_AUTO_UPDATE_MIN_MINUTES = 30;
export const SUB_AUTO_UPDATE_MAX_MINUTES = 43200; // 上限 30 天

function validateSubName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new Error('订阅名称必须为字符串');
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('订阅名称不能为空');
  }
  if (trimmed.length > SUB_NAME_MAX_LENGTH) {
    throw new Error(`订阅名称长度不能超过 ${SUB_NAME_MAX_LENGTH} 个字符`);
  }
  return trimmed;
}

function validateSubAutoUpdateInterval(interval: unknown): number | undefined {
  if (interval === undefined || interval === null) {
    return undefined;
  }
  if (typeof interval !== 'number' || !Number.isFinite(interval) || !Number.isInteger(interval)) {
    throw new Error('自动更新周期必须为整数（分钟）');
  }
  if (interval === 0) {
    return 0;
  }
  if (interval < SUB_AUTO_UPDATE_MIN_MINUTES || interval > SUB_AUTO_UPDATE_MAX_MINUTES) {
    throw new Error(
      `自动更新周期必须为 0（关闭）或 ${SUB_AUTO_UPDATE_MIN_MINUTES} - ${SUB_AUTO_UPDATE_MAX_MINUTES} 分钟之间的整数`
    );
  }
  return interval;
}

function validateRemoteSubUrl(url: unknown): string {
  if (typeof url !== 'string') {
    throw new Error('远程订阅地址必须为字符串');
  }
  const urlStr = url.trim();
  if (!urlStr || urlStr.length > SUB_URL_MAX_LENGTH) {
    throw new Error(`远程订阅地址不能为空且长度不能超过 ${SUB_URL_MAX_LENGTH} 个字符`);
  }
  if (!/^https?:\/\//i.test(urlStr)) {
    throw new Error('远程订阅必须提供有效的 http:// 或 https:// 地址');
  }
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('远程订阅地址格式无效，请检查 http:// 或 https:// 链接');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('远程订阅必须提供有效的 http:// 或 https:// 地址');
  }
  return urlStr;
}

/**
 * 校验并清洗 SUB_ADD 入参：严禁本地订阅经 url 读取文件，并强制通过 realpathSync 锁定在 profiles/ 目录内
 */
export function sanitizeAndValidateSubAddPayload(subData: unknown, baseDir: string): any {
  if (!isPlainObject(subData)) {
    throw new Error('无效的订阅参数');
  }

  const safeSubData: Record<string, any> = { ...subData };
  delete safeSubData.managedCache;
  delete safeSubData.nodes;
  delete safeSubData.nodesSourceRevision;
  delete safeSubData.ipReview;
  delete safeSubData.retainedEndpoints;
  delete safeSubData.skippedEndpoints;
  const subType =
    safeSubData.type === 'local' ? 'local' : safeSubData.type === 'remote' ? 'remote' : null;
  if (!subType) {
    throw new Error(`无效的订阅类型: ${String(safeSubData.type)}`);
  }

  if (subType === 'local') {
    if (
      safeSubData.url !== undefined &&
      safeSubData.url !== null &&
      String(safeSubData.url).trim() !== ''
    ) {
      throw new Error('安全拦截: 本地订阅不允许传入 url 参数');
    }
    delete safeSubData.url;

    if (safeSubData.filePath !== undefined && safeSubData.filePath !== null) {
      if (typeof safeSubData.filePath !== 'string') {
        throw new Error('无效的本地订阅 filePath 参数');
      }
      if (safeSubData.filePath.trim() !== '') {
        const pathCheck = resolveSafeLocalProfilePath(safeSubData.filePath, baseDir);
        if (!pathCheck.ok) {
          throw new Error(pathCheck.error);
        }
        safeSubData.filePath = pathCheck.realPath;
      } else {
        delete safeSubData.filePath;
      }
    }

    if (safeSubData.rawContent !== undefined && typeof safeSubData.rawContent !== 'string') {
      throw new Error('无效的本地订阅 rawContent 参数');
    }

    const interval = validateSubAutoUpdateInterval(safeSubData.autoUpdateInterval);
    if (interval !== undefined && interval !== 0) {
      throw new Error('本地订阅不支持设置自动更新周期');
    }
    delete safeSubData.autoUpdateInterval;
  } else {
    if (
      safeSubData.filePath !== undefined &&
      safeSubData.filePath !== null &&
      String(safeSubData.filePath).trim() !== ''
    ) {
      throw new Error('安全拦截: 远程订阅不允许传入本地 filePath 参数');
    }
    delete safeSubData.filePath;

    safeSubData.url = validateRemoteSubUrl(safeSubData.url);

    const interval = validateSubAutoUpdateInterval(safeSubData.autoUpdateInterval);
    if (interval !== undefined) {
      safeSubData.autoUpdateInterval = interval;
    } else {
      delete safeSubData.autoUpdateInterval;
    }
  }

  safeSubData.name = validateSubName(safeSubData.name);
  if (safeSubData.ipImport !== undefined) {
    safeSubData.ipImport = validateIpImport(safeSubData.ipImport);
  }
  if (typeof safeSubData.rawContent === 'string' && Buffer.byteLength(safeSubData.rawContent) > MAX_SUB_PREVIEW_BYTES) {
    throw new Error('订阅内容超过 10MB 安全上限');
  }

  return safeSubData;
}

/**
 * 校验并清洗 SUB_EDIT 入参：验证订阅 ID 存在性、名称长度、远程 URL 协议及自动更新周期范围
 */
export function sanitizeAndValidateSubEditPayload(
  payload: unknown,
  existingSubs: ProfileItem[]
): { id: string; name: string; url?: string; autoUpdateInterval?: number } {
  if (!isPlainObject(payload)) {
    throw new Error('无效的编辑订阅参数');
  }

  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id || id.length > 128) {
    throw new Error('无效的订阅 ID');
  }

  const target = existingSubs.find((s) => s.id === id);
  if (!target) {
    throw new Error(`未找到 ID 为 ${id} 的订阅配置`);
  }

  const name = validateSubName(payload.name);

  if (target.type === 'local') {
    if (
      payload.url !== undefined &&
      payload.url !== null &&
      String(payload.url).trim() !== ''
    ) {
      throw new Error('安全拦截: 本地订阅不允许设置远程 url 参数');
    }
    if (
      payload.filePath !== undefined &&
      payload.filePath !== null &&
      String(payload.filePath).trim() !== ''
    ) {
      throw new Error('安全拦截: 不允许通过编辑入口修改本地 filePath 参数');
    }
    const interval = validateSubAutoUpdateInterval(payload.autoUpdateInterval);
    if (interval !== undefined && interval !== 0) {
      throw new Error('本地订阅不支持设置自动更新周期');
    }
    return { id, name };
  }

  const validatedUrl =
    payload.url !== undefined ? validateRemoteSubUrl(payload.url) : undefined;
  const validatedInterval = validateSubAutoUpdateInterval(payload.autoUpdateInterval);

  return {
    id,
    name,
    ...(validatedUrl !== undefined ? { url: validatedUrl } : {}),
    ...(validatedInterval !== undefined ? { autoUpdateInterval: validatedInterval } : {}),
  };
}

const MAX_SUB_PREVIEW_BYTES = 10 * 1024 * 1024;

export interface SubscriptionPreviewSummary {
  format: string;
  count: number;
  protocols: string[];
  firstNodeName?: string;
}

/**
 * 校验并预览解析用户粘贴的订阅配置文本（仅返回轻量摘要，限制 10MB 防止超大载荷阻塞）
 */
export function previewParseSubscriptionContent(content: unknown): SubscriptionPreviewSummary {
  if (typeof content !== 'string') {
    throw new Error('订阅预览内容必须为字符串');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_SUB_PREVIEW_BYTES) {
    throw new Error('订阅预览内容超过 10MB 安全上限');
  }
  const trimmed = content.trim();
  if (!trimmed) {
    return { format: 'unknown', count: 0, protocols: [] };
  }
  const res = smartParse(trimmed);
  const protocols = Array.from(
    new Set(
      res.nodes
        .map((n) => String(n.type || '').trim().toUpperCase())
        .filter(Boolean)
    )
  );
  return {
    format: res.format,
    count: res.nodes.length,
    protocols,
    firstNodeName: res.nodes[0]?.name || undefined,
  };
}

export function registerIpcHandlers(
  mainWindow: Electron.BrowserWindow,
  options?: IpcHandlerOptions
): void {
  const ipcMain = options?.ipcMainInstance || defaultIpcMain;
  // 防止窗口重建时重复注册 ipcMain.handle 抛出致命异常
  for (const ch of Object.values(IPC_CHANNELS)) {
    ipcMain.removeHandler(ch);
  }
  // 绑定 Mihomo 进程管理器的事件推送给前端渲染进程
  mihomoManager.setCallbacks(
    (trafficData) => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CORE_TRAFFIC_DATA, trafficData);
      }
    },
    (status) => {
      options?.onCoreStatusUpdated?.(status);
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CORE_GET_STATUS, status);
      }
    },
    (logItem) => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CORE_LOG_DATA, logItem);
      }
    }
  );

  // 同一窗口内只发送每个订阅的最新状态。完整快照已经包含这些变更，不能再补发旧进度。
  const pendingProgress = new Map<string, SubscriptionProgress>();
  let progressTimer: NodeJS.Timeout | undefined;
  subscriptionManager.setOnRefreshProgress(changes => {
    for (const change of changes) pendingProgress.set(change.id, change);
    progressTimer ??= setTimeout(() => {
      progressTimer = undefined;
      const progress = [...pendingProgress.values()];
      pendingProgress.clear();
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send(IPC_CHANNELS.SUB_REFRESH_PROGRESS, progress);
    }, 40);
  });
  subscriptionManager.setOnDataChanged(() => {
    clearTimeout(progressTimer);
    progressTimer = undefined;
    pendingProgress.clear();
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.DATA_SYNC, storageManager.getRendererData());
    }
  });

  // 窗口管理
  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    mainWindow.minimize();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_MAXIMIZE, () => {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
    return mainWindow.isMaximized();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, () => {
    mainWindow.close();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, () => {
    return mainWindow.isMaximized();
  });

  // 应用信息与目录
  ipcMain.handle(IPC_CHANNELS.APP_GET_INFO, (): AppInfo => {
    return {
      name: 'NexLink',
      version: app.getVersion() || '0.1.0',
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      platform: process.platform,
    };
  });

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_DIR, async (): Promise<string> => {
    const dir = app.getPath('userData');
    await Electron.shell.openPath(dir);
    return dir;
  });

  // 核心管理
  ipcMain.handle(IPC_CHANNELS.CORE_GET_STATUS, (): CoreStatus => {
    return mihomoManager.getStatus();
  });

  ipcMain.handle(
    IPC_CHANNELS.CORE_START,
    async (
      _,
      payload: { nodes?: ProxyNode[]; settings?: AppSettings; selectedNodeName?: string }
    ): Promise<{ success: boolean; error?: string; warning?: string; tunDowngraded?: boolean }> => {
      const startOptions = resolveCoreLifecyclePayload(
        payload,
        storageManager.getSettings(),
        storageManager.getNodes(),
        storageManager.getState()
      );
      return await mihomoManager.start(startOptions);
    }
  );

  ipcMain.handle(IPC_CHANNELS.CORE_STOP, async (): Promise<boolean> => {
    return await mihomoManager.stop();
  });

  ipcMain.handle(
    IPC_CHANNELS.CORE_RESTART,
    async (
      _,
      payload: { nodes?: ProxyNode[]; settings?: AppSettings; selectedNodeName?: string }
    ): Promise<{ success: boolean; error?: string; warning?: string; tunDowngraded?: boolean }> => {
      const restartOptions = resolveCoreLifecyclePayload(
        payload,
        storageManager.getSettings(),
        storageManager.getNodes(),
        storageManager.getState()
      );
      return await mihomoManager.restart(restartOptions);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.CORE_HOT_RELOAD,
    async (
      _,
      payload: { nodes?: ProxyNode[]; settings?: AppSettings; selectedNodeName?: string }
    ): Promise<{ success: boolean; error?: string; warning?: string; tunDowngraded?: boolean }> => {
      const reloadOptions = resolveCoreLifecyclePayload(
        payload,
        storageManager.getSettings(),
        storageManager.getNodes(),
        storageManager.getState()
      );
      return await mihomoManager.hotReloadOrRestart(reloadOptions);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.CORE_SET_MODE,
    async (_, mode: 'rule' | 'global' | 'direct'): Promise<boolean> => {
      storageManager.saveSettings({ mode });
      options?.onSettingsUpdated?.({ mode });
      return await mihomoManager.setMode(mode);
    }
  );

  ipcMain.handle(IPC_CHANNELS.CORE_GET_CONFIG, (): string => {
    let content = mihomoManager.getRuntimeConfig();
    if (!content) {
      const state = storageManager.getState();
      const nodes = storageManager.getNodes();
      const selectedNodeName = resolveSelectedNodeName(nodes, state, storageManager.getSettings().proxyChains);

      content = buildMihomoConfig({
        nodes,
        settings: storageManager.getSettings(),
        apiSecret: 'nexlink-runtime-secret',
        selectedNodeName,
      });
    }
    return content.replace(/^(\s*secret:\s*).*$/gm, "$1'********'");
  });

  ipcMain.handle(IPC_CHANNELS.CORE_GET_VERSION, (): string => {
    return mihomoManager.getInstalledCoreVersion();
  });

  ipcMain.handle(IPC_CHANNELS.CORE_GET_STATE, () => {
    return coreUpdaterService.getCoreState();
  });

  ipcMain.handle(
    IPC_CHANNELS.CORE_UPDATE,
    async (event, options?: { force?: boolean }) => {
      return await coreUpdaterService.checkAndUpdateCore({
        force: Boolean(options?.force),
        onProgress: (msg: string) => {
          try {
            if (!event.sender.isDestroyed()) {
              event.sender.send(IPC_CHANNELS.CORE_UPDATE_PROGRESS, msg);
            }
          } catch {
            // ignore
          }
        },
      });
    }
  );

  ipcMain.handle(IPC_CHANNELS.CORE_ROLLBACK, async () => {
    return await coreUpdaterService.rollbackCore();
  });

  ipcMain.handle(IPC_CHANNELS.CORE_UPDATE_GEO, async () => {
    return await coreUpdaterService.updateGeoDatabases();
  });

  // 节点与代理组 API 交互
  ipcMain.handle(IPC_CHANNELS.CORE_GET_PROXIES, async () => {
    if (!mihomoManager.getStatus().running) {
      return { proxies: {} };
    }
    try {
      return await mihomoManager.getApiClient().getProxies();
    } catch (err: any) {
      console.warn('[IPC] 获取核心节点列表失败:', err.message);
      return { proxies: {} };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.CORE_SELECT_NODE,
    (_, groupName: string, nodeName: string, options?: unknown) => {
      const rollbackTo =
        isPlainObject(options) && typeof options.rollbackTo === 'string' && options.rollbackTo.trim()
          ? options.rollbackTo
          : undefined;
      return mihomoManager.selectOutbound(groupName, nodeName, rollbackTo ? { rollbackTo } : undefined);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.CORE_TEST_DELAY,
    async (
      _,
      nodeName: string,
      url: string = 'http://www.gstatic.com/generate_204',
      timeout: number = 3000
    ): Promise<number> => {
      if (!mihomoManager.getStatus().running) {
        throw new Error('代理核心尚未启动，无法进行真实握手测速');
      }
      return await mihomoManager.getApiClient().getProxyDelay(nodeName, url, timeout);
    }
  );

  let manualDelayController = new AbortController();
  ipcMain.handle(
    IPC_CHANNELS.CORE_TEST_NODE_DELAY,
    async (
      _,
      node: { name: string; server: string; port: number; type?: string },
      method: 'TCP' | 'ICMP' | 'CONNECT' = 'TCP',
      timeout: number = 2500,
      manual = false
    ): Promise<number> => {
      return networkTester.testDelay(node, method, timeout, manual ? manualDelayController.signal : undefined);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.CORE_TEST_NODE_SPEED,
    async (_, node: ProxyNode, mode: DownloadMode): Promise<DownloadResult | undefined> => {
      if (!isPlainObject(node) || !node.id || !node.server || !isValidPort(node.port)) {
        return downloadFailure('invalid', mode === 'light' ? 'light' : 'standard');
      }
      const exePath = mihomoManager.getMihomoExePath() || mihomoManager.getBundledMihomoExePath();
      const res = await nodeSpeedTester.testNodes([node], exePath, undefined, mode);
      return res[node.id];
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.CORE_TEST_BATCH_SPEED,
    async (event, nodes: ProxyNode[], runId?: number, mode?: DownloadMode): Promise<Record<string, DownloadResult>> => {
      if (!Array.isArray(nodes) || nodes.length === 0) {
        return {};
      }
      const validNodes = nodes.filter(
        (n): n is ProxyNode => isPlainObject(n) && typeof n.id === 'string' && !!n.id
      );
      const exePath = mihomoManager.getMihomoExePath() || mihomoManager.getBundledMihomoExePath();
      return await nodeSpeedTester.testNodes(validNodes, exePath, (progress) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.CORE_SPEED_TEST_PROGRESS, { ...progress, runId });
          }
        } catch {
          // ignore
        }
      }, mode);
    }
  );

  ipcMain.handle(IPC_CHANNELS.CORE_CANCEL_SPEED_TEST, (): boolean => {
    manualDelayController.abort();
    manualDelayController = new AbortController();
    nodeSpeedTester.cancel();
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.CORE_GET_CONNECTIONS, async () => {
    if (!mihomoManager.getStatus().running) {
      return { downloadTotal: 0, uploadTotal: 0, memory: 0, connections: [] };
    }
    try {
      return await mihomoManager.getApiClient().getConnections();
    } catch (err: any) {
      console.warn('[IPC] 获取连接列表失败:', err.message);
      return { downloadTotal: 0, uploadTotal: 0, memory: 0, connections: [] };
    }
  });

  ipcMain.handle(IPC_CHANNELS.CORE_CLOSE_CONNECTION, async (_, id: string): Promise<boolean> => {
    if (!mihomoManager.getStatus().running) return false;
    if (!id) {
      return await mihomoManager.getApiClient().closeAllConnections();
    }
    return await mihomoManager.getApiClient().closeConnection(id);
  });

  ipcMain.handle(IPC_CHANNELS.CORE_GET_RULES, async () => {
    if (!mihomoManager.getStatus().running) {
      return { rules: [] };
    }
    try {
      return await mihomoManager.getApiClient().getRules();
    } catch {
      return { rules: [] };
    }
  });

  // 订阅管理联动
  ipcMain.handle(IPC_CHANNELS.SUB_UPDATE, async (_, id: string) => {
    return await subscriptionManager.updateSubscription(id);
  });

  ipcMain.handle(IPC_CHANNELS.SUB_UPDATE_ALL, async () => {
    return (await subscriptionManager.updateAllSubscriptions()).success;
  });
  ipcMain.handle(IPC_CHANNELS.SUB_RETRY_APPLY, () => subscriptionManager.retryApply());
  ipcMain.handle(IPC_CHANNELS.SUB_IP_REVIEW, (_, id: string, version: number, page: number) => {
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isFinite(version)) return;
    const sub = storageManager.getSubscriptions().find(s => s.id === id);
    if (!sub?.ipReview || sub.status !== 'partial' || sub.lastUpdateAt !== version) return;
    const { entries, previousCount, previousUpdatedAt } = sub.ipReview;
    const size = 20;
    const start = page * size;
    if (start >= entries.length) return;
    return {
      previousCount, previousUpdatedAt, page, pages: Math.ceil(entries.length / size),
      entries: entries.slice(start, start + size).map(({ address, retainedProtocol }) => ({ address, retainedProtocol })),
    };
  });

  ipcMain.handle(IPC_CHANNELS.SUB_CANCEL_REFRESH, (_, id: string) => subscriptionManager.cancelRefresh(id));
  const imports = new Map<number, { controller: AbortController; batch: DetectionBatch }>();
  async function runImport<T>(sender: Electron.WebContents, run: (signal: AbortSignal, batch: DetectionBatch) => Promise<T>) {
    const id = sender.id;
    if (imports.has(id)) throw new Error('已有正在处理的订阅。');
    const controller = new AbortController();
    const batch = new DetectionBatch();
    imports.set(id, { controller, batch });
    const abort = () => controller.abort();
    sender.once('destroyed', abort);
    try {
      return await run(controller.signal, batch);
    } finally {
      sender.removeListener('destroyed', abort);
      imports.delete(id);
    }
  }
  ipcMain.handle(IPC_CHANNELS.SUB_CANCEL_IMPORT, ({ sender }) => {
    imports.get(sender.id)?.controller.abort();
  });
  ipcMain.handle(IPC_CHANNELS.SUB_PAUSE_IMPORT, ({ sender }, paused: boolean) => {
    return typeof paused === 'boolean' && !!imports.get(sender.id)?.batch.setPaused(paused);
  });
  ipcMain.handle(IPC_CHANNELS.SUB_PREVIEW_SOURCE, async ({ sender }, data: unknown, forceIp?: boolean) => {
    const sub = sanitizeAndValidateSubAddPayload(data, storageManager.getBaseDir());
    return runImport(sender, signal => subscriptionManager.previewSource(sub, signal, forceIp === true));
  });
  ipcMain.handle(IPC_CHANNELS.SUB_PREVIEW_IP_OPTIONS, (_, previewId: string, options: unknown) =>
    subscriptionManager.previewIpOptions(previewId, validateIpImport(options))
  );
  ipcMain.handle(IPC_CHANNELS.SUB_ADD, async ({ sender }, subData: unknown, previewId?: string) => {
    const safeSubData = sanitizeAndValidateSubAddPayload(subData, storageManager.getBaseDir());
    if (!safeSubData.ipImport) return subscriptionSummary(await subscriptionManager.addSubscription(safeSubData));
    let last = 0;
    return subscriptionSummary(await runImport(sender, (signal, batch) => subscriptionManager.addSubscription(safeSubData, {
      signal, batch,
      onProgress: safeSubData.ipImport.protocol !== 'auto' ? undefined : (done, total) => {
        if (sender.isDestroyed() || (done !== total && Date.now() - last < 100)) return;
        last = Date.now();
        sender.send(IPC_CHANNELS.SUB_IMPORT_PROGRESS, done, total);
      },
    }, previewId)));
  });

  ipcMain.handle(IPC_CHANNELS.SUB_GET_SOURCE, (_, id: string) => {
    const sub = storageManager.getSubscriptions().find(s => s.id === id);
    if (!sub) throw new Error('订阅不存在');
    return sub.type === 'remote' ? sub.url : sub.filePath || sub.rawContent;
  });

  ipcMain.handle(IPC_CHANNELS.SUB_EDIT, async (_, payload: unknown) => {
    const safePayload = sanitizeAndValidateSubEditPayload(
      payload,
      storageManager.getSubscriptions()
    );
    return subscriptionSummary(await subscriptionManager.editSubscription(safePayload));
  });

  ipcMain.handle(IPC_CHANNELS.SUB_DELETE, async (_, id: string) => {
    await subscriptionManager.deleteSubscription(id);
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.SUB_TOGGLE, async (_, id: string) => {
    await subscriptionManager.toggleSubscription(id);
    return true;
  });

  ipcMain.handle(
    IPC_CHANNELS.SUB_PREVIEW_PARSE,
    (_, content: unknown): SubscriptionPreviewSummary => {
      return previewParseSubscriptionContent(content);
    }
  );

  // 持久化数据接口
  ipcMain.handle(IPC_CHANNELS.DATA_LOAD_ALL, () => {
    return storageManager.getRendererData();
  });

  ipcMain.handle(IPC_CHANNELS.DATA_SAVE_NODES, async (_, nodes: ProxyNode[]) => {
    await storageManager.saveNodesAsync(nodes);
    // 从节点页移除当前优选节点时，同样按原范围重选或暂停。普通测速回写不触发重载。
    const state = storageManager.getState();
    const current = storageManager.getNodes();
    if (state.outboundMode === 'auto' && state.activeNodeId &&
        !current.some(n => n.id === state.activeNodeId) && storageManager.syncAutoSelection()) {
      const data = storageManager.getRendererData();
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send(IPC_CHANNELS.DATA_SYNC, data);
      if (mihomoManager.getStatus().running) {
        const selectedNodeName = resolveSelectedNodeName(current, data.state, data.settings.proxyChains);
        const result = await mihomoManager.hotReloadOrRestart({ nodes: current, settings: data.settings, selectedNodeName });
        if (!result.success) throw new Error(result.error || '优选出站更新失败');
      }
    }
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.DATA_SAVE_STATE, (_, state: any) => {
    storageManager.saveState(state);
    return true;
  });

  // 系统代理与设置
  ipcMain.handle(IPC_CHANNELS.SYS_GET_PROXY, async (): Promise<SystemProxyConfig> => {
    return await systemProxyManager.getCurrentProxy();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_SET_PROXY, async (_, enabled: boolean): Promise<boolean> => {
    const currentSettings = storageManager.getSettings();
    const activePort = mihomoManager.getStatus().mixedPort || currentSettings.mixedPort || 7890;
    storageManager.saveSettings({ systemProxy: enabled });
    options?.onSettingsUpdated?.({ systemProxy: enabled });
    if (enabled) {
      if (!mihomoManager.getStatus().running) {
        console.log('[IPC] 核心未运行，已保存系统代理设置但暂不调用 enableProxy');
        return false;
      }
      return await systemProxyManager.enableProxy(
        activePort,
        currentSettings.bypassList,
        mihomoManager.getPid(),
        mihomoManager.getMihomoExePath()
      );
    } else {
      return await systemProxyManager.restoreProxy(activePort);
    }
  });

  ipcMain.handle(IPC_CHANNELS.SYS_GET_SETTINGS, (): AppSettings => {
    return storageManager.getSettings();
  });

  ipcMain.handle(
    IPC_CHANNELS.SYS_UPDATE_SETTINGS,
    async (_, newSettings: Partial<AppSettings>): Promise<AppSettings> => {
      const prevSettings = storageManager.getSettings();
      const targetMixedPort = newSettings.mixedPort ?? prevSettings.mixedPort ?? 7890;
      const targetApiPort = newSettings.apiPort ?? prevSettings.apiPort ?? 9097;

      if (newSettings.mixedPort !== undefined && !isValidPort(newSettings.mixedPort)) {
        throw new Error(`系统混合代理端口非法 (必须为 1-65535 整数): ${newSettings.mixedPort}`);
      }
      if (newSettings.apiPort !== undefined && !isValidPort(newSettings.apiPort)) {
        throw new Error(`控制端口非法 (必须为 1-65535 整数): ${newSettings.apiPort}`);
      }
      if (targetMixedPort === targetApiPort) {
        throw new Error(`端口冲突: 混合代理端口与控制端口不能相同 (${targetMixedPort})`);
      }
      if (newSettings.ipv6 !== undefined && typeof newSettings.ipv6 !== 'boolean') {
        throw new Error('无效的设置参数: ipv6 必须为布尔值');
      }
      if (
        newSettings.logLevel !== undefined &&
        (typeof newSettings.logLevel !== 'string' || !VALID_LOG_LEVELS.has(newSettings.logLevel))
      ) {
        throw new Error(
          `非法的日志级别: ${String(newSettings.logLevel)}，仅允许 debug / info / warning / error`
        );
      }

      // 安全守卫（对标 Clash Verge 服务模式）：服务模式就绪或管理员身份均可直接开启 TUN，否则安全拦截
      if (newSettings.tunMode === true) {
        const prereq = await checkTunPrerequisites();
        if (!prereq.canEnableTun) {
          console.warn('[IPC] 虚拟网卡服务未就绪且非管理员权限，已拦截 TUN 激活指令，等待用户安装服务');
          newSettings.tunMode = false;
        } else {
          const driverRes = await mihomoManager.ensureWintunReady();
          if (!driverRes.ok) {
            console.warn('[IPC] wintun.dll 驱动未就绪，已拦截 TUN 激活:', driverRes.error);
            newSettings.tunMode = false;
          }
        }
      }

      if (app?.isPackaged && 'githubRepo' in newSettings) {
        delete (newSettings as any).githubRepo;
      }

      const candidateSettings: AppSettings = {
        ...prevSettings,
        ...newSettings,
        ...(newSettings.dns
          ? { dns: { ...(prevSettings.dns || {}), ...newSettings.dns } as any }
          : {}),
      };

      // TUN 模式变更、TUN 协议栈变更、网络端口、控制端口、DNS、日志级别、分流规则、允许局域网或链式代理变更时，若核心正在运行，先校验并应用到核心，失败则直接中止（绝不残留已应用的系统代理/自启/托盘副作用）
      const tunChanged =
        typeof newSettings.tunMode === 'boolean' && newSettings.tunMode !== prevSettings.tunMode;
      const tunStackChanged =
        Boolean(newSettings.tunStack) && newSettings.tunStack !== prevSettings.tunStack;
      const portChanged =
        Boolean(newSettings.mixedPort) && newSettings.mixedPort !== prevSettings.mixedPort;
      const apiPortChanged =
        Boolean(newSettings.apiPort) && newSettings.apiPort !== prevSettings.apiPort;
      const dnsChanged =
        newSettings.dns !== undefined && JSON.stringify(newSettings.dns) !== JSON.stringify(prevSettings.dns);
      const logLevelChanged =
        Boolean(newSettings.logLevel) && newSettings.logLevel !== prevSettings.logLevel;
      const customRulesChanged =
        Array.isArray(newSettings.customRules) &&
        JSON.stringify(newSettings.customRules) !== JSON.stringify(prevSettings.customRules);
      const lanChanged =
        typeof newSettings.allowLan === 'boolean' && newSettings.allowLan !== prevSettings.allowLan;
      const ipv6Changed =
        typeof newSettings.ipv6 === 'boolean' && Boolean(newSettings.ipv6) !== Boolean(prevSettings.ipv6);
      const chainsChanged =
        Array.isArray(newSettings.proxyChains) &&
        JSON.stringify(newSettings.proxyChains) !== JSON.stringify(prevSettings.proxyChains);

      const needHardRestart = portChanged || apiPortChanged;
      const shouldUpdateCore =
        tunChanged ||
        tunStackChanged ||
        portChanged ||
        apiPortChanged ||
        dnsChanged ||
        customRulesChanged ||
        lanChanged ||
        ipv6Changed ||
        chainsChanged;

      const isCoreRunning = mihomoManager.getStatus().running;
      if (shouldUpdateCore && isCoreRunning) {
        const nodes = storageManager.getNodes();
        const state = storageManager.getState();
        const selectedNodeName = resolveSelectedNodeName(nodes, state, candidateSettings.proxyChains);

        if (needHardRestart) {
          console.log('[IPC] 检测到核心监听端口变更，执行安全重启核心...');
          const restartRes = await mihomoManager.restart({
            nodes,
            settings: candidateSettings,
            selectedNodeName,
          });
          if (!restartRes.success) {
            options?.onSettingsUpdated?.(prevSettings);
            throw new Error(restartRes.error || '核心重启应用新配置失败，已回滚设置');
          }
        } else {
          // 核心与 TUN 彻底解耦：开/关 TUN、DNS 或规则变更，使用平滑热重载，严禁杀死核心
          console.log('[IPC] 检测到 TUN/DNS/规则配置变更，正在平滑热重载核心配置 (核心持续运行，系统代理无缝保持)...');
          const reloadRes = await mihomoManager.hotReloadOrRestart({
            nodes,
            settings: candidateSettings,
            selectedNodeName,
          });
          if (!reloadRes.success) {
            options?.onSettingsUpdated?.(prevSettings);
            throw new Error(reloadRes.error || '配置热重载校验失败，已回滚设置');
          }
        }
      } else if (logLevelChanged && isCoreRunning) {
        const patched = await mihomoManager.setLogLevel(candidateSettings.logLevel);
        if (!patched) {
          options?.onSettingsUpdated?.(prevSettings);
          throw new Error('通过 PATCH /configs 实时更新内核日志级别失败，已回滚设置');
        }
      }

      // 代理模式切换（放在落盘前校验，失败不污染持久化与外部副作用）
      let modeApplied = false;
      if (newSettings.mode && newSettings.mode !== prevSettings.mode) {
        const modeOk = await mihomoManager.setMode(newSettings.mode);
        if (!modeOk) {
          options?.onSettingsUpdated?.(prevSettings);
          throw new Error('切换代理分流模式失败，已回滚设置');
        }
        modeApplied = true;
      }

      let updated: AppSettings;
      try {
        updated = storageManager.saveSettings(newSettings);
      } catch (saveErr: any) {
        if (modeApplied && prevSettings.mode) {
          await mihomoManager.setMode(prevSettings.mode).catch(() => {});
        }
        options?.onSettingsUpdated?.(prevSettings);
        throw saveErr;
      }

      const wasAutoUpdateEnabled =
        prevSettings.autoUpdate !== false && prevSettings.autoCheckUpdate !== false;
      const isNowAutoUpdateEnabled =
        updated.autoUpdate !== false && updated.autoCheckUpdate !== false;
      if (!wasAutoUpdateEnabled && isNowAutoUpdateEnabled && !mainWindow.isDestroyed()) {
        updateService.startAutoCheck(mainWindow, 500);
      } else if (wasAutoUpdateEnabled && !isNowAutoUpdateEnabled) {
        updateService.stopAutoCheck();
      }

      // 开机自启动与静默启动系统级联动生效
      if (
        typeof newSettings.autoLaunch === 'boolean' ||
        typeof newSettings.silentStart === 'boolean'
      ) {
        try {
          app.setLoginItemSettings({
            openAtLogin: Boolean(updated.autoLaunch),
            path: process.execPath,
            args: updated.silentStart ? ['--hidden'] : [],
          });
          console.log(
            `[IPC] 开机自启配置已生效: openAtLogin=${updated.autoLaunch}, silentStart=${updated.silentStart}`
          );
        } catch (err: any) {
          console.warn('[IPC] 设置开机自启警告:', err.message);
        }
      }

      // 系统代理联动（完整携带 bypassList 与真实端口，修复自定义端口无法关闭代理和白名单不生效问题）
      const activePort = mihomoManager.getStatus().mixedPort || prevSettings.mixedPort || 7890;
      if (typeof newSettings.systemProxy === 'boolean') {
        if (newSettings.systemProxy) {
          if (mihomoManager.getStatus().running) {
            await systemProxyManager.enableProxy(
              mihomoManager.getStatus().mixedPort || updated.mixedPort || 7890,
              updated.bypassList,
              mihomoManager.getPid(),
              mihomoManager.getMihomoExePath()
            );
          } else {
            console.log('[IPC] 核心未运行，系统代理设置已保存但暂不调用 enableProxy');
          }
        } else {
          await systemProxyManager.restoreProxy(activePort);
        }
      } else if (
        newSettings.bypassList !== undefined &&
        !newSettings.mixedPort &&
        updated.systemProxy
      ) {
        if (mihomoManager.getStatus().running) {
          await systemProxyManager.enableProxy(
            mihomoManager.getStatus().mixedPort || updated.mixedPort || 7890,
            updated.bypassList,
            mihomoManager.getPid(),
            mihomoManager.getMihomoExePath()
          );
        }
      }

      options?.onSettingsUpdated?.(newSettings);
      return updated;
    }
  );

  ipcMain.handle(IPC_CHANNELS.SYS_CHECK_ADMIN, async () => {
    return await checkTunPrerequisites();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_RESTART_AS_ADMIN, async () => {
    return await restartAsAdmin();
  });

  // 虚拟网卡特权服务模式 (Service Mode) 与 Wintun 驱动管理
  ipcMain.handle(IPC_CHANNELS.SYS_TUN_SERVICE_STATUS, async () => {
    return await tunServiceManager.getServiceStatus();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_TUN_SERVICE_INSTALL, async () => {
    // 旧服务升级时会停止托管核心，安装期间看门狗可能已将其标记为停止。
    const before = mihomoManager.getStatus();
    const upgradingActiveCore = before.running && before.coreRunMode === 'service';
    const res = await installTunServiceWithFallback(
      isCurrentProcessAdmin(),
      mihomoManager,
      tunServiceManager
    );
    if (res.success && (upgradingActiveCore || mihomoManager.getStatus().running)) {
      // 服务安装完成后若核心正在运行，平滑迁移到服务模式，使后续开关 TUN 零重启秒开
      const nodes = storageManager.getNodes();
      const state = storageManager.getState();
      const selectedNodeName = resolveSelectedNodeName(nodes, state, storageManager.getSettings().proxyChains);
      const restartRes = await mihomoManager.restart({
        nodes,
        settings: storageManager.getSettings(),
        selectedNodeName,
      });
      if (!restartRes.success) {
        return {
          success: false,
          error: `特权服务已安装，但切换到服务模式启动核心失败：${restartRes.error || '未知错误'}`,
          usedBundledFallback: res.usedBundledFallback,
        };
      }
      if (res.usedBundledFallback && res.fallbackFromPath) {
        backupUnverifiedMihomoBinary(res.fallbackFromPath);
      }
    }
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.SYS_TUN_SERVICE_UNINSTALL, async () => {
    const settings = storageManager.getSettings();
    if (settings.tunMode && !isCurrentProcessAdmin()) {
      storageManager.saveSettings({ tunMode: false });
      options?.onSettingsUpdated?.({ tunMode: false });
    }
    const wasRunning = mihomoManager.getStatus().running;
    if (wasRunning) {
      await mihomoManager.stop();
    }
    const res = await tunServiceManager.uninstallService(isCurrentProcessAdmin());
    if (wasRunning) {
      const nodes = storageManager.getNodes();
      const state = storageManager.getState();
      const selectedNodeName = resolveSelectedNodeName(nodes, state, storageManager.getSettings().proxyChains);
      await mihomoManager.start({
        nodes,
        settings: storageManager.getSettings(),
        selectedNodeName,
      });
    }
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.SYS_WINTUN_STATUS, () => {
    return mihomoManager.getWintunStatus();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_WINTUN_DOWNLOAD, async () => {
    return await mihomoManager.ensureWintunReady();
  });

  ipcMain.handle(
    IPC_CHANNELS.SYS_FLUSH_DNS,
    async (): Promise<{ system: boolean; core: boolean }> => {
      let systemOk = false;
      let coreOk = false;

      // 1. 清理 Windows 系统 DNS 缓存，严格校验错误码
      try {
        if (process.platform === 'win32') {
          const { execFile } = await import('child_process');
          systemOk = await new Promise<boolean>((resolve) => {
            execFile('ipconfig.exe', ['/flushdns'], { windowsHide: true, timeout: 3000 }, (error) => {
              if (error) {
                console.error('[DNS Flush] ipconfig /flushdns 执行失败:', error);
                resolve(false);
              } else {
                resolve(true);
              }
            });
          });
        }
      } catch (err: any) {
        console.error('[DNS Flush] 系统缓存清理异常:', err);
        systemOk = false;
      }

      // 2. 清理代理内核（Mihomo）内部 FakeIP / DNS 解析缓存
      if (mihomoManager.getStatus().running) {
        try {
          const apiClient = mihomoManager.getApiClient();
          coreOk = await apiClient.flushDns();
        } catch (err: any) {
          console.error('[DNS Flush] 代理核心缓存清理异常:', err);
          coreOk = false;
        }
      }

      return { system: systemOk, core: coreOk };
    }
  );

  ipcMain.handle(IPC_CHANNELS.SYS_GET_LAN_IP, async (): Promise<string> => {
    return getPreferredPhysicalIPv4()?.address || '127.0.0.1';
  });

  ipcMain.handle(
    IPC_CHANNELS.SYS_GET_MEMORY,
    async (): Promise<{ appBytes: number; coreBytes: number; totalBytes: number }> => {
      let appBytes = 0;
      try {
        const metrics = app.getAppMetrics();
        for (const m of metrics) {
          appBytes += (m.memory?.workingSetSize || 0) * 1024;
        }
      } catch {
        appBytes = process.memoryUsage().rss;
      }

      if (appBytes <= 0) {
        appBytes = process.memoryUsage().rss;
      }

      let coreBytes = 0;
      if (mihomoManager.getStatus().running) {
        try {
          coreBytes = await mihomoManager.getApiClient().getMemory();
        } catch {
          coreBytes = 0;
        }
      }

      return {
        appBytes,
        coreBytes,
        totalBytes: appBytes + coreBytes,
      };
    }
  );
  // 日志管理
  ipcMain.handle(IPC_CHANNELS.CORE_GET_LOGS, () => {
    return mihomoManager.getLogs();
  });

  ipcMain.handle(IPC_CHANNELS.CORE_GET_TRAFFIC_SUMMARY, (): TrafficPeriodSummary => {
    return storageManager.getTrafficSummary();
  });

  ipcMain.handle(IPC_CHANNELS.CORE_CLEAR_LOGS, () => {
    mihomoManager.clearLogs();
    return true;
  });

  // Windows UWP 回环豁免
  ipcMain.handle(IPC_CHANNELS.SYS_GET_UWP_APPS, async () => {
    return await uwpToolService.getUwpApps();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_SAVE_UWP_APPS, async (_, sids: string[]) => {
    return await uwpToolService.saveExemptions(sids);
  });

  ipcMain.handle(IPC_CHANNELS.SYS_EXEMPT_ALL_UWP, async () => {
    return await uwpToolService.exemptAll();
  });

  ipcMain.handle(IPC_CHANNELS.SYS_CLEAR_ALL_UWP, async () => {
    return await uwpToolService.clearAll();
  });

  // 软件更新管理 (收拢权限至主进程，强校验域名白名单与完整性，杜绝任意执行漏洞)
  ipcMain.handle(
    IPC_CHANNELS.APP_CHECK_UPDATE,
    async (_, options?: { repo?: string; mockUpdate?: boolean; mockVersion?: string }) => {
      const currentSettings = storageManager.getSettings();
      // 生产环境安全兜底，始终以本地配置或默认官方仓库为准
      const safeRepo = options?.mockUpdate ? options.repo : currentSettings.githubRepo || 'hu-1029/NexLink';
      return await updateService.checkUpdate({
        ...options,
        repo: safeRepo,
      });
    }
  );

  ipcMain.handle(IPC_CHANNELS.APP_GET_UPDATE_STATE, () => {
    return updateService.getState();
  });

  ipcMain.handle(
    IPC_CHANNELS.APP_DOWNLOAD_UPDATE,
    async () => {
      return await updateService.downloadUpdate(undefined, (progress) => {
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.APP_UPDATE_STATUS, progress);
        }
      });
    }
  );

  ipcMain.handle(IPC_CHANNELS.APP_CANCEL_UPDATE, () => {
    return updateService.cancelDownload();
  });

  ipcMain.handle(IPC_CHANNELS.APP_INSTALL_UPDATE, async () => {
    // 强制只安装主进程自身通过完整性校验的文件，忽略外界传入的任意路径
    return await updateService.installUpdate();
  });

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_URL, async (_, url: string) => {
    return await updateService.openUrl(url);
  });
}
