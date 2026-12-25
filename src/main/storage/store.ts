/**
 * NexLink 本地持久化存储管理器 (Atomic File-Based JSON Store)
 * 保证订阅列表、节点库、核心运行设置和选中状态在软件重启后 100% 完整保留与恢复
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import type {
  AppSettings,
  ProfileItem,
  ProxyNode,
  TrafficHistoryData,
  TrafficPeriodSummary,
} from '../../shared/types';
import {
  computeTrafficSummary,
  recordDailyTrafficDelta,
  sanitizeTrafficHistory,
} from './traffic-stats';
import { getConvertibleAutoCandidates, resolveScopedAutoNode } from '../../services/node/auto-select';
import {
  buildLegacyNodeIdMigration,
  aggregateNodes,
  migrateProxyChainsNodeIds,
} from '../../services/node/dedup';
import { findSelectedChain, formatChainOutboundName } from '../../shared/constants';
import { parseVmess } from '../../services/parser/protocol-uri';
import { createIpCountryLookup, fillMissingIpCountries } from '../subscription/ip-geo';
import { PrivateFiles, writeMirror, writeMirrorAsync, type KeyProtection } from './private-files';
import { redactLog } from '../core/log-buffer';

export interface AppPersistedState {
  activeNodeId?: string;
  activeChainId?: string;
  selectedNodeName?: string;
  activeSubscriptionId?: string;
  selectedGroupId?: string;
  outboundMode?: 'node' | 'chain' | 'auto';
  autoScopeSubId?: string;
}

export interface AppPersistedData {
  settings: AppSettings;
  subscriptions: ProfileItem[];
  nodes: ProxyNode[];
  state: AppPersistedState;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  systemProxy: false,
  tunMode: false,
  tunStack: 'mixed',
  autoLaunch: false,
  silentStart: false,
  autoUpdate: true,
  autoCheckUpdate: true,
  lastCheckUpdateAt: 0,
  mixedPort: 7890,
  apiPort: 9097,
  allowLan: false,
  ipv6: false,
  logLevel: 'info',
  logLevelMigrated: false,
  mode: 'rule',
  dns: {
    enable: true,
    nameservers: ['223.5.5.5', '119.29.29.29', 'https://dns.alidns.com/dns-query'],
    fallbacks: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
    enhancedMode: 'fake-ip',
  },
  customRules: [],
};

export function subscriptionSummary(sub: ProfileItem): ProfileItem {
  const summary = { ...sub };
  delete summary.nodes;
  delete summary.ipReview;
  delete summary.managedCache;
  delete summary.rawContent;
  delete summary.url;
  if (summary.errorMessage) summary.errorMessage = redactLog(summary.errorMessage);
  if (sub.url && sub.type === 'remote') {
    try { summary.url = new URL(sub.url).origin + '/…'; } catch { /* 旧地址可能不合法 */ }
  }
  if (sub.ipImport?.mode === 'proxy') {
    const { mode, protocol, auth } = sub.ipImport;
    summary.ipImport = { mode, protocol, auth };
  }
  return summary;
}

const SYNC_COMMIT_FILE = 'sync-commit.json';

interface SyncCommitMeta {
  expected: string;
  applied: string;
}

function hasSubscriptionNodesChanged(prev: ProfileItem[], next: ProfileItem[]): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a.id !== b.id || (a.enabled !== false) !== (b.enabled !== false)) return true;
    if (a.nodes === b.nodes) continue;
    if (Boolean(a.nodes) !== Boolean(b.nodes)) return true;
    if (JSON.stringify(a.nodes) !== JSON.stringify(b.nodes)) return true;
  }
  return false;
}

export class StorageManager {
  private privateFiles?: PrivateFiles;
  private baseDir: string = '';
  private memoryCache: AppPersistedData = {
    settings: { ...DEFAULT_SETTINGS },
    subscriptions: [],
    nodes: [],
    state: {},
  };
  private trafficHistory: TrafficHistoryData = {
    daily: {},
    totalUp: 0,
    totalDown: 0,
  };
  private trafficDirty = false;
  private trafficFlushRequested = false;
  private trafficChangeSeq = 0;
  private trafficSyncSeq = 0;
  private lastTrafficFlushAt = 0;
  private nodesDirty = false;
  private subscriptionProgressDirty = false;
  private nodesPendingDiskFlush = false;
  private readonly pendingIdReferences = new Set<'settings' | 'state'>();
  private nodesAsyncSeq = 0;
  private nodesSyncSeq = 0;
  private expectedCommit = '';
  private appliedCommit = '';
  private nodesCommitTarget = '';
  private activeFlushPromise: Promise<void> | null = null;
  private pendingNodesWaiters: Array<{
    seq: number;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];

  constructor(storageDir?: string) {
    if (storageDir) {
      this.initialize(storageDir);
    }
  }

  public async initializeProtected(storageDir: string, protection: KeyProtection): Promise<void> {
    this.initialize(storageDir, await PrivateFiles.open(storageDir, protection));
  }

  public initialize(storageDir: string, files?: PrivateFiles): void {
    if (!files && (process.versions.electron || ['credentials.key', 'credentials.key.bak']
      .some(name => fs.existsSync(path.join(storageDir, name))))) {
      throw new Error('受保护的数据库必须先解锁');
    }
    this.privateFiles = files;
    this.baseDir = storageDir;
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.loadAll();
  }

  private getFilePath(filename: string): string {
    return path.join(this.baseDir, filename);
  }

  private safeReadJSON<T>(filename: string, fallback: T): T {
    if (this.privateFiles && PrivateFiles.handles(filename)) return (this.privateFiles.read(filename)?.data ?? fallback) as T;
    const filePath = this.getFilePath(filename);
    const bakPath = `${filePath}.bak`;

    if (!fs.existsSync(filePath)) {
      if (fs.existsSync(bakPath)) {
        try {
          const bakContent = fs.readFileSync(bakPath, 'utf8');
          if (bakContent.trim()) {
            console.log(`[Storage] 原文件 ${filename} 不存在，成功从备份恢复`);
            return JSON.parse(bakContent) as T;
          }
        } catch (_e) {
          void _e;
        }
      }
      return fallback;
    }

    try {
      const content = fs.readFileSync(filePath, 'utf8');
      if (!content.trim()) {
        throw new Error('文件内容为空（可能因断电截断为 0 字节）');
      }
      return JSON.parse(content) as T;
    } catch (err: any) {
      console.error(`[Storage CRITICAL] 文件 ${filename} 发生解析损坏! 错误:`, err.message);

      // 1. 紧急保存损坏文件副本，绝不允许悄悄覆盖导致用户资产永久灭失
      try {
        const corruptPath = `${filePath}.corrupted_${Date.now()}`;
        fs.copyFileSync(filePath, corruptPath);
        console.warn(`[Storage] 已紧急留存损坏现场至: ${corruptPath}`);
      } catch (_e) {
        void _e;
      }

      // 2. 尝试从上一版本完好的 .bak 备份中救回数据
      if (fs.existsSync(bakPath)) {
        try {
          const bakContent = fs.readFileSync(bakPath, 'utf8');
          if (bakContent.trim()) {
            const recovered = JSON.parse(bakContent) as T;
            console.log(`[Storage] 成功从 .bak 备份中救回 ${filename} 的历史有效数据！`);
            return recovered;
          }
        } catch (bakErr: any) {
          console.error(`[Storage] 读取备份文件 ${bakPath} 亦失败:`, bakErr.message);
        }
      }

      return fallback;
    }
  }

  private atomicWriteJSON(filename: string, data: any): void {
    if (!this.baseDir) {
      throw new Error(`StorageManager 尚未初始化存储目录，无法持久化写入 ${filename}`);
    }
    const filePath = this.getFilePath(filename);
    if (PrivateFiles.handles(filename)) {
      if (this.privateFiles) return this.privateFiles.write(filename, JSON.stringify(data));
      return writeMirror(filePath, JSON.stringify(data));
    }
    const uniq = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    const tempPath = `${filePath}.tmp_${uniq}`;
    const bakPath = `${filePath}.bak`;
    const bakTmpPath = `${bakPath}.tmp_${uniq}`;
    try {
      const jsonStr = JSON.stringify(data, null, 2);
      const fd = fs.openSync(tempPath, 'w');
      try {
        fs.writeSync(fd, jsonStr, 0, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      // 先将上一版完好主文件原子留存到 .bak
      if (fs.existsSync(filePath)) {
        try {
          const prevStat = fs.statSync(filePath);
          if (prevStat.size > 0) {
            fs.copyFileSync(filePath, bakTmpPath);
            fs.renameSync(bakTmpPath, bakPath);
          }
        } catch (_e) {
          void _e;
          try { if (fs.existsSync(bakTmpPath)) fs.unlinkSync(bakTmpPath); } catch { /* ignore */ }
        }
      }

      try {
        fs.renameSync(tempPath, filePath);
      } catch (_renameErr) {
        void _renameErr;
        fs.copyFileSync(tempPath, filePath);
        try {
          fs.unlinkSync(tempPath);
        } catch (_unlinkErr) {
          void _unlinkErr;
        }
      }
    } catch (err: any) {
      console.error(`[Storage] 原子写入 ${filename} 异常:`, err?.message || err);
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (cleanErr: any) {
        console.warn(`[Storage] 清理临时文件失败:`, cleanErr?.message || cleanErr);
      }
      try {
        if (fs.existsSync(bakTmpPath)) fs.unlinkSync(bakTmpPath);
      } catch {
        // 忽略备份临时文件清理失败
      }
      throw err;
    }
  }

  private async atomicWriteRawAsync(
    filename: string,
    jsonStr: string,
    isSuperseded: () => boolean
  ): Promise<{ written: boolean; superseded: boolean }> {
    if (!this.baseDir) {
      throw new Error(`StorageManager 尚未初始化存储目录，无法持久化写入 ${filename}`);
    }
    const filePath = this.getFilePath(filename);
    if (PrivateFiles.handles(filename)) {
      if (this.privateFiles) return this.privateFiles.writeAsync(filename, jsonStr, isSuperseded);
      return writeMirrorAsync(filePath, jsonStr, isSuperseded);
    }
    const uniq = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    const tempPath = `${filePath}.tmp_${uniq}`;
    const bakPath = `${filePath}.bak`;
    const bakTmpPath = `${bakPath}.tmp_${uniq}`;
    try {
      const handle = await fs.promises.open(tempPath, 'w');
      try {
        await handle.writeFile(jsonStr, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }

      if (isSuperseded()) {
        await fs.promises.unlink(tempPath).catch(() => {});
        return { written: false, superseded: true };
      }

      // 先将上一版完好主文件原子留存到 .bak
      try {
        const prevStat = await fs.promises.stat(filePath);
        if (prevStat.size > 0) {
          await fs.promises.copyFile(filePath, bakTmpPath);
          if (isSuperseded()) {
            await fs.promises.unlink(bakTmpPath).catch(() => {});
            await fs.promises.unlink(tempPath).catch(() => {});
            return { written: false, superseded: true };
          }
          await fs.promises.rename(bakTmpPath, bakPath);
        }
      } catch (_e) {
        void _e;
        await fs.promises.unlink(bakTmpPath).catch(() => {});
      }

      if (isSuperseded()) {
        await fs.promises.unlink(tempPath).catch(() => {});
        return { written: false, superseded: true };
      }

      try {
        await fs.promises.rename(tempPath, filePath);
      } catch (_renameErr) {
        void _renameErr;
        if (isSuperseded()) {
          await fs.promises.unlink(tempPath).catch(() => {});
          return { written: false, superseded: true };
        }
        await fs.promises.copyFile(tempPath, filePath);
        await fs.promises.unlink(tempPath).catch(() => {});
      }
      return { written: true, superseded: false };
    } catch (err: any) {
      console.error(`[Storage] 异步原子写入 ${filename} 异常:`, err?.message || err);
      await fs.promises.unlink(tempPath).catch(() => {});
      await fs.promises.unlink(bakTmpPath).catch(() => {});
      throw err;
    }
  }

  private ensureFlushLoop(): void {
    if (this.activeFlushPromise) {
      return;
    }
    this.activeFlushPromise = this.drainWriteQueue().finally(() => {
      this.activeFlushPromise = null;
      // 防止尾部极短时间窗口内新入队任务未被调度
      if (this.nodesDirty || (this.trafficFlushRequested && this.trafficDirty)) {
        this.ensureFlushLoop();
      }
    });
  }

  private async drainWriteQueue(): Promise<void> {
    while (this.nodesDirty || (this.trafficFlushRequested && this.trafficDirty)) {
      if (this.nodesDirty) {
        const syncSeq = this.nodesSyncSeq;
        const maxAsyncSeq = this.nodesAsyncSeq;
        const targetCommit = this.nodesCommitTarget;
        const jsonStr = JSON.stringify(this.memoryCache.nodes, null, 2);
        this.nodesDirty = false;
        try {
          this.flushIdReferences();
          const result = await this.atomicWriteRawAsync('nodes.json', jsonStr, () => syncSeq !== this.nodesSyncSeq);
          if (result.written && syncSeq === this.nodesSyncSeq && targetCommit && targetCommit !== this.appliedCommit) {
            this.writeCommitMeta(this.expectedCommit, targetCommit);
            this.appliedCommit = targetCommit;
          }
          if (syncSeq === this.nodesSyncSeq && maxAsyncSeq === this.nodesAsyncSeq) {
            this.nodesPendingDiskFlush = false;
          }
          this.resolveNodesWaiters(maxAsyncSeq);
        } catch (err) {
          if (syncSeq === this.nodesSyncSeq) {
            // 保留 nodesPendingDiskFlush 供下次写入或退出 flushAllSync 兜底，绝不重置 nodesDirty 避免失败时无限自旋重试
            this.nodesPendingDiskFlush = true;
          }
          this.rejectNodesWaiters(maxAsyncSeq, err);
          break;
        }
      }

      if (this.trafficFlushRequested && this.trafficDirty) {
        const syncSeq = this.trafficSyncSeq;
        const changeSeq = this.trafficChangeSeq;
        const jsonStr = JSON.stringify(this.trafficHistory, null, 2);
        this.trafficFlushRequested = false;
        this.lastTrafficFlushAt = Date.now();
        try {
          await this.atomicWriteRawAsync(
            'traffic.json',
            jsonStr,
            () => syncSeq !== this.trafficSyncSeq
          );
          if (syncSeq === this.trafficSyncSeq && changeSeq === this.trafficChangeSeq) {
            this.trafficDirty = false;
          }
        } catch {
          break;
        }
      }
    }
  }

  private resolveNodesWaiters(upToSeq: number): void {
    const remaining: typeof this.pendingNodesWaiters = [];
    for (const w of this.pendingNodesWaiters) {
      if (w.seq <= upToSeq) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    this.pendingNodesWaiters = remaining;
  }

  private rejectNodesWaiters(upToSeq: number, err: unknown): void {
    const remaining: typeof this.pendingNodesWaiters = [];
    for (const w of this.pendingNodesWaiters) {
      if (w.seq <= upToSeq) {
        w.reject(err);
      } else {
        remaining.push(w);
      }
    }
    this.pendingNodesWaiters = remaining;
  }

  // 删除订阅后可能仍收到旧测速结果。若旧版安装缺少整个订阅库，保留节点供恢复。
  private filterOrphans(nodes: ProxyNode[], subscriptions = this.memoryCache.subscriptions): ProxyNode[] {
    if (!this.privateFiles || !fs.existsSync(this.getFilePath('subscriptions.json'))) return nodes;
    const validIds = new Set(subscriptions.map(s => s.id));
    return nodes.filter(n => !n.subscriptionId || validIds.has(n.subscriptionId));
  }

  private readCommitMeta(): SyncCommitMeta {
    const raw = this.safeReadJSON<Partial<SyncCommitMeta>>(SYNC_COMMIT_FILE, {});
    return {
      expected: typeof raw?.expected === 'string' ? raw.expected : '',
      applied: typeof raw?.applied === 'string' ? raw.applied : '',
    };
  }

  private writeCommitMeta(expected: string, applied: string): void {
    if (!this.baseDir) return;
    this.atomicWriteJSON(SYNC_COMMIT_FILE, { expected, applied });
  }

  public getExpectedCommit(): string {
    return this.expectedCommit;
  }

  private reaggregateFromSubscriptions(subscriptions: ProfileItem[], storedNodes: ProxyNode[]): ProxyNode[] {
    const subNodes: ProxyNode[] = [];
    for (const sub of subscriptions) {
      if (sub.enabled === false) continue;
      if (Array.isArray(sub.nodes)) {
        subNodes.push(...sub.nodes);
      } else {
        subNodes.push(...storedNodes.filter(n => n.subscriptionId === sub.id));
      }
    }
    const manualNodes = storedNodes.filter(n => !n.subscriptionId);
    const previous = new Map(storedNodes.map(node => [node.id, node]));
    return aggregateNodes([...subNodes, ...manualNodes]).map(node => {
      const old = previous.get(node.id);
      if (
        !old ||
        old.server !== node.server ||
        old.port !== node.port ||
        JSON.stringify(old.protocolConfig) !== JSON.stringify(node.protocolConfig)
      ) {
        return node;
      }
      return {
        ...node,
        delay: old.delay,
        delayMethod: old.delayMethod,
        delayTestedAt: old.delayTestedAt,
        downloadSpeed: old.downloadSpeed,
        downloadTest: old.downloadTest,
        isAlive: old.isAlive,
      };
    });
  }

  // 旧节点库是重启后重建 ID 映射的依据。引用未落盘时禁止覆盖它，重试使用最新内存值。
  private flushIdReferences(): void {
    for (const key of this.pendingIdReferences) {
      this.atomicWriteJSON(`${key}.json`, this.memoryCache[key]);
      this.pendingIdReferences.delete(key);
    }
  }

  public loadAll(): AppPersistedData {
    const settings = this.safeReadJSON<AppSettings>('settings.json', DEFAULT_SETTINGS);
    const subscriptions = this.safeReadJSON<ProfileItem[]>('subscriptions.json', []);
    const storedNodes = this.safeReadJSON<ProxyNode[]>('nodes.json', []);
    const commit = this.readCommitMeta();
    const hasSubsFile = Boolean(this.baseDir) && fs.existsSync(this.getFilePath('subscriptions.json'));
    const commitMismatch = hasSubsFile && commit.expected !== commit.applied;
    this.expectedCommit = commit.expected;
    this.appliedCommit = commit.applied;
    this.nodesCommitTarget = commit.applied;
    // 删除订阅已提交但节点异步落盘前崩溃，不将孤立的订阅节点带回内核；两库提交版本不一致时从已确认快照重聚合。
    const nodes = commitMismatch
      ? this.reaggregateFromSubscriptions(subscriptions, storedNodes)
      : this.filterOrphans(storedNodes, subscriptions);
    const state = this.safeReadJSON<AppPersistedState>('state.json', {});
    const rawTraffic = this.safeReadJSON<TrafficHistoryData>('traffic.json', {
      daily: {},
      totalUp: 0,
      totalDown: 0,
    });
    this.trafficHistory = sanitizeTrafficHistory(rawTraffic);
    this.trafficDirty = false;
    this.trafficFlushRequested = false;
    this.trafficChangeSeq++;
    this.trafficSyncSeq++;
    this.nodesDirty = false;
    this.nodesPendingDiskFlush = false;
    this.nodesSyncSeq++;
    this.lastTrafficFlushAt = Date.now();

    const mergedSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...settings,
      dns: {
        ...(DEFAULT_SETTINGS.dns || {}),
        ...(settings.dns || {}),
      } as any,
    };
    // 恢复正常实时连接与分流日志显示：若此前旧版本将日志级别自动迁移为 warning，执行一次性平滑恢复为 info
    // 恢复后将 logLevelMigrated 置为 false，后续若用户主动手动设为 warning 不再覆盖
    if (settings.logLevelMigrated && mergedSettings.logLevel === 'warning') {
      mergedSettings.logLevel = 'info';
      mergedSettings.logLevelMigrated = false;
      try {
        this.atomicWriteJSON('settings.json', mergedSettings);
      } catch (err: any) {
        console.warn('[Storage] 日志级别迁移写盘失败:', err?.message || err);
      }
    }

    // 修复历史版本误解析的 Shadowrocket Query 形式 VMess 节点（例如 uuid 含 cipher 前缀或丢失 obfs=websocket）
    let subsChanged = false;
    const lookup = createIpCountryLookup(this.baseDir);
    const ipSubscriptions = new Set<string>();
    for (const sub of subscriptions) {
      // 待应用节点仅在主进程内存中保留，重启后仍使用上次确认的节点。
      delete sub.canRetryApply;
      if (sub.status === 'applying' || sub.status === 'updating') {
        sub.failureStage = sub.status === 'applying' ? 'apply' : 'fetch';
        sub.status = 'error';
        sub.errorMessage = '上次更新中断，请重新刷新订阅。';
      }
      if (sub.ipImport) {
        ipSubscriptions.add(sub.id);
        if (Array.isArray(sub.nodes) && fillMissingIpCountries(sub.nodes, lookup)) subsChanged = true;
      }
      if (Array.isArray(sub.nodes) && this.repairBrokenShadowrocketVmessNodes(sub.nodes)) {
        subsChanged = true;
      }
    }
    const effectiveNodes = commitMismatch && subsChanged
      ? this.reaggregateFromSubscriptions(subscriptions, storedNodes)
      : nodes;
    let nodesChanged = commitMismatch || this.repairBrokenShadowrocketVmessNodes(effectiveNodes) || effectiveNodes.length !== storedNodes.length;
    // 同步修复订阅快照和节点列表，避免下次聚合时丢失国旗。无需重新下载或探测代理。
    if (ipSubscriptions.size) {
      const ipNodes = effectiveNodes.filter(node => node?.subscriptionId && ipSubscriptions.has(node.subscriptionId));
      if (fillMissingIpCountries(ipNodes, lookup)) nodesChanged = true;
    }

    // 迁移旧版因重名编号改写的节点 ID，确保升级后首次启动或刷新不破坏既有代理链与当前选中状态
    let finalNodes = effectiveNodes;
    this.pendingIdReferences.clear();
    if (hasSubsFile && subscriptions.length > 0) {
      const referenceNodes = commitMismatch
        ? effectiveNodes
        : this.reaggregateFromSubscriptions(subscriptions, effectiveNodes);
      const idMigration = buildLegacyNodeIdMigration(
        commitMismatch ? storedNodes : effectiveNodes,
        referenceNodes
      );
      if (idMigration.size > 0) {
        const migratedChains = migrateProxyChainsNodeIds(mergedSettings.proxyChains, idMigration);
        if (migratedChains.changed) {
          mergedSettings.proxyChains = migratedChains.chains;
          this.pendingIdReferences.add('settings');
        }
        if (state.activeNodeId && idMigration.has(state.activeNodeId)) {
          state.activeNodeId = idMigration.get(state.activeNodeId)!;
          this.pendingIdReferences.add('state');
        }
        if (!commitMismatch) {
          finalNodes = effectiveNodes.map(n => {
            const nextId = n.id ? idMigration.get(n.id) : undefined;
            return nextId && nextId !== n.id ? { ...n, id: nextId } : n;
          });
          nodesChanged = true;
        }
      }
    }

    this.memoryCache = { settings: mergedSettings, subscriptions, nodes: finalNodes, state };
    if (this.baseDir && nodesChanged) {
      if (commitMismatch) this.nodesCommitTarget = this.expectedCommit;
      try {
        this.flushIdReferences();
        this.atomicWriteJSON('nodes.json', finalNodes);
        if (commitMismatch) {
          this.writeCommitMeta(this.expectedCommit, this.expectedCommit);
          this.appliedCommit = this.expectedCommit;
        }
      } catch (err: any) {
        this.nodesPendingDiskFlush = true;
        console.warn('[Storage] 节点或引用写盘失败，将在下次保存时重试:', err?.message || err);
      }
    }
    if (this.baseDir && subsChanged) {
      try {
        this.atomicWriteJSON('subscriptions.json', subscriptions);
      } catch (err: any) {
        console.warn('[Storage] 订阅节点自动修复写盘失败:', err?.message || err);
      }
    }

    this.syncChainSelection();
    this.syncAutoSelection();
    return this.memoryCache;
  }

  /**
   * 检测并原地修复历史存储中损坏的 Shadowrocket VMess 节点配置，返回是否有节点被修复
   */
  private repairBrokenShadowrocketVmessNodes(nodes: ProxyNode[]): boolean {
    let changed = false;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node || node.type !== 'vmess' || !node.rawUri || !node.rawUri.startsWith('vmess://')) {
        continue;
      }
      const cfg = node.protocolConfig as any;
      const hasBadUuid = typeof cfg?.uuid === 'string' && cfg.uuid.includes(':');
      const hasLostWs =
        cfg?.network === 'tcp' &&
        /[?&](obfs=(websocket|ws)|obfsParam=|type=ws|net=ws)/i.test(node.rawUri);
      if (!hasBadUuid && !hasLostWs) {
        continue;
      }
      try {
        const reparsed = parseVmess(node.rawUri, node.subscriptionId || '');
        nodes[i] = {
          ...reparsed,
          id: node.id,
          delay: node.delay,
          isAlive: node.isAlive,
          downloadSpeed: node.downloadSpeed === -1 ? undefined : node.downloadSpeed,
          subscriptionId: node.subscriptionId,
        };
        changed = true;
        console.log(`[Storage] 已自动修复损坏的 VMess 节点配置: ${node.name}`);
      } catch (err: any) {
        console.warn(`[Storage] 自动修复 VMess 节点 "${node.name}" 失败:`, err?.message || err);
      }
    }
    return changed;
  }

  public getData(): AppPersistedData {
    return this.memoryCache;
  }

  public getRendererData(): AppPersistedData {
    return { ...this.memoryCache, subscriptions: this.memoryCache.subscriptions.map(subscriptionSummary) };
  }

  public getSettings(): AppSettings {
    return this.memoryCache.settings;
  }

  public saveSettings(newSettings: Partial<AppSettings>): AppSettings {
    const nextSettings: AppSettings = {
      ...this.memoryCache.settings,
      ...newSettings,
      ...(newSettings.dns
        ? { dns: { ...(this.memoryCache.settings.dns || {}), ...newSettings.dns } as any }
        : {}),
    };
    this.atomicWriteJSON('settings.json', nextSettings);
    this.memoryCache.settings = nextSettings;
    if (newSettings.proxyChains) this.syncChainSelection();
    return this.memoryCache.settings;
  }

  public getSubscriptions(): ProfileItem[] {
    return this.memoryCache.subscriptions;
  }

  public saveSubscriptions(subs: ProfileItem[]): void {
    // 仅在订阅成员、启用状态或节点快照变化时提前递增提交版本，确保在写节点库前中断也能被启动逻辑检出并重聚合。
    const nodesChanged = hasSubscriptionNodesChanged(this.memoryCache.subscriptions, subs);
    if (nodesChanged && this.baseDir) {
      this.flushIdReferences();
      const nextCommit = randomUUID();
      this.writeCommitMeta(nextCommit, this.appliedCommit);
      this.expectedCommit = nextCommit;
    }
    this.atomicWriteJSON('subscriptions.json', subs);
    this.memoryCache.subscriptions = subs;
    this.subscriptionProgressDirty = false;
  }

  // 批量拉取仅暂存状态。编辑、删除和正式提交始终基于最新内存，并立即保存。
  public stageSubscriptionProgress(subs: ProfileItem[]): void {
    this.memoryCache.subscriptions = subs;
    this.subscriptionProgressDirty = true;
  }

  public flushSubscriptionProgress(): void {
    if (this.subscriptionProgressDirty) this.saveSubscriptions(this.memoryCache.subscriptions);
  }

  public getNodes(): ProxyNode[] {
    return this.memoryCache.nodes;
  }

  public saveNodes(nodes: ProxyNode[]): void {
    nodes = this.filterOrphans(nodes);
    this.flushIdReferences();
    this.atomicWriteJSON('nodes.json', nodes);
    this.memoryCache.nodes = nodes;
    this.nodesDirty = false;
    this.nodesPendingDiskFlush = false;
    this.nodesSyncSeq++;
    if (this.expectedCommit && this.expectedCommit !== this.appliedCommit) {
      this.writeCommitMeta(this.expectedCommit, this.expectedCommit);
      this.appliedCommit = this.expectedCommit;
      this.nodesCommitTarget = this.expectedCommit;
    }
    this.resolveNodesWaiters(this.nodesAsyncSeq);
  }

  /**
   * 异步串行合并落盘 nodes.json（用于测速回写、批量节点聚合等高频场景，避免阻塞主进程事件循环）
   */
  public saveNodesAsync(nodes: ProxyNode[], commitId?: string): Promise<void> {
    if (!this.baseDir) {
      return Promise.reject(new Error('StorageManager 尚未初始化存储目录，无法持久化写入 nodes.json'));
    }
    this.memoryCache.nodes = this.filterOrphans(nodes);
    if (commitId !== undefined) {
      this.nodesCommitTarget = commitId;
    }
    this.nodesDirty = true;
    this.nodesPendingDiskFlush = true;
    const mySeq = ++this.nodesAsyncSeq;
    return new Promise<void>((resolve, reject) => {
      this.pendingNodesWaiters.push({ seq: mySeq, resolve, reject });
      this.ensureFlushLoop();
    });
  }

  public getState(): AppPersistedState {
    return this.memoryCache.state;
  }

  // 状态文件保存链 ID 和可读名称。运行时的暂停目标不写回，便于缺失节点恢复后继续使用原链。
  private normalizeChainSelection(state: AppPersistedState): AppPersistedState {
    const chain = findSelectedChain(this.memoryCache.settings.proxyChains, state);
    if (!chain && state.outboundMode !== 'chain') return state;
    const id = chain?.id || state.activeChainId;
    const name = chain ? formatChainOutboundName(chain.name) : state.selectedNodeName;
    if (state.outboundMode === 'chain' && state.activeChainId === id &&
        state.selectedNodeName === name && !state.activeNodeId) return state;
    return { ...state, outboundMode: 'chain', activeChainId: id, activeNodeId: '', selectedNodeName: name };
  }

  private syncChainSelection(): void {
    const { state } = this.memoryCache;
    const normalized = this.normalizeChainSelection(state);
    if (normalized !== state) {
      this.atomicWriteJSON('state.json', normalized);
      this.memoryCache.state = normalized;
    }
  }

  // 已停用或删除的订阅可能仍有旧节点快照，启动和聚合后都要按当前订阅重新校验。
  public normalizeAutoSelection(state: AppPersistedState, previous?: ProxyNode, nodes = this.memoryCache.nodes): AppPersistedState {
    const { subscriptions } = this.memoryCache;
    const auto = state.outboundMode === 'auto' || (!state.outboundMode && state.selectedNodeName === '⚡ 自动选择');
    if (!auto) return state;
    const scope = state.autoScopeSubId || 'all';
    const candidates = getConvertibleAutoCandidates(nodes, subscriptions, scope);
    const picked = resolveScopedAutoNode(candidates, state.activeNodeId, state.selectedNodeName, previous);
    const activeNodeId = picked?.id || '';
    const selectedNodeName = picked?.name || '';
    if (state.outboundMode === 'auto' && state.autoScopeSubId === scope &&
        state.activeNodeId === activeNodeId && state.selectedNodeName === selectedNodeName) return state;
    return { ...state, outboundMode: 'auto', autoScopeSubId: scope, activeNodeId, selectedNodeName };
  }

  public syncAutoSelection(previous?: ProxyNode): boolean {
    const { state } = this.memoryCache;
    const normalized = this.normalizeAutoSelection(state, previous);
    if (normalized === state) return false;
    this.atomicWriteJSON('state.json', normalized);
    this.memoryCache.state = normalized;
    return true;
  }

  public saveState(partialState: Partial<AppPersistedState>, nodes = this.memoryCache.nodes): void {
    const merged = { ...this.memoryCache.state, ...partialState };
    const nextState = merged.outboundMode === 'auto'
      ? this.normalizeAutoSelection(merged, undefined, nodes)
      : this.normalizeChainSelection(merged);
    if (nextState.outboundMode !== 'chain') delete nextState.activeChainId;
    this.atomicWriteJSON('state.json', nextState);
    this.memoryCache.state = nextState;
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  /**
   * 累加实时上下行流量并按节流周期持久化到 traffic.json
   */
  public recordTraffic(
    upDelta: number,
    downDelta: number,
    now: Date = new Date(),
    flushIntervalMs: number = 30000
  ): TrafficPeriodSummary {
    const changed = recordDailyTrafficDelta(this.trafficHistory, upDelta, downDelta, now);
    if (changed) {
      this.trafficDirty = true;
      this.trafficChangeSeq++;
      const elapsed = now.getTime() - this.lastTrafficFlushAt;
      if (this.baseDir && (this.lastTrafficFlushAt === 0 || elapsed >= flushIntervalMs)) {
        this.lastTrafficFlushAt = now.getTime();
        this.trafficFlushRequested = true;
        this.ensureFlushLoop();
      }
    }
    return computeTrafficSummary(this.trafficHistory, now);
  }

  /**
   * 获取今日 / 7日 / 30日 / 历史累计流量汇总 (字节)
   */
  public getTrafficSummary(now: Date = new Date()): TrafficPeriodSummary {
    return computeTrafficSummary(this.trafficHistory, now);
  }

  /**
   * 立即将待落盘流量统计原子写入 traffic.json
   */
  public flushTrafficHistory(): void {
    if (!this.trafficDirty || !this.baseDir) {
      return;
    }
    this.atomicWriteJSON('traffic.json', this.trafficHistory);
    this.trafficDirty = false;
    this.trafficFlushRequested = false;
    this.trafficSyncSeq++;
    this.lastTrafficFlushAt = Date.now();
  }

  /**
   * 同步刷盘所有挂起的脏数据（供 before-quit / 信号退出 / 紧急清理兜底使用，确保数据不丢）
   */
  public flushAllSync(): void {
    if (!this.baseDir) {
      return;
    }
    if (this.nodesDirty || this.nodesPendingDiskFlush) {
      this.flushIdReferences();
      this.atomicWriteJSON('nodes.json', this.memoryCache.nodes);
      this.nodesDirty = false;
      this.nodesPendingDiskFlush = false;
      this.nodesSyncSeq++;
      if (this.nodesCommitTarget && this.nodesCommitTarget !== this.appliedCommit) {
        this.writeCommitMeta(this.expectedCommit, this.nodesCommitTarget);
        this.appliedCommit = this.nodesCommitTarget;
      }
      this.resolveNodesWaiters(this.nodesAsyncSeq);
    }
    this.flushTrafficHistory();
    this.flushSubscriptionProgress();
  }

  /**
   * 异步等待队列写盘完成，并执行一次同步兜底校验
   */
  public async flushAllAsync(): Promise<void> {
    if (!this.baseDir) {
      return;
    }
    if (this.nodesPendingDiskFlush) {
      this.nodesDirty = true;
    }
    if (this.trafficDirty) {
      this.trafficFlushRequested = true;
    }
    if (this.nodesDirty || this.trafficFlushRequested || this.activeFlushPromise) {
      this.ensureFlushLoop();
      if (this.activeFlushPromise) {
        await this.activeFlushPromise.catch(() => {});
      }
    }
    this.flushAllSync();
  }
}

export const storageManager = new StorageManager();
