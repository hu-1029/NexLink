/**
 * 订阅全生命周期调度与聚合管理器 (Subscription LifeCycle & Aggregation Manager)
 * 职责：单源/批量更新、定时自动拉取、多源聚合去重、节点归属维护与当前选中节点失效安全兜底
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import type { IpImport, IpSourcePreview, ProfileItem, ProxyNode, SubscriptionProgress } from '../../shared/types';
import { resolveSelectedNodeName } from '../../shared/constants';
import {
  buildLegacyNodeIdMigration,
  aggregateNodes,
  migrateProxyChainsNodeIds,
  retainSubscriptionIds,
} from '../../services/node/dedup';
import { getScopedAutoCandidates } from '../../services/node/auto-select';
import { canConvertNodeToMihomo, getNodeConversionError } from '../core/config-builder';
import { StorageManager, storageManager } from '../storage/store';
import { fetchSubscription, readSubscriptionSource, type FetchSubscriptionResult } from './fetcher';
import { IP_PREVIEW_EXPIRED, readIpListAsync, summarizeIpList, type ParsedIpList } from '../../services/importer/ip-port';
import type { ImportProgress } from './ip-nodes';
import { MihomoProcessManager, mihomoManager } from '../core/mihomo-process';
import { redactLog } from '../core/log-buffer';

// 身份或内容时间戳变化时视为用户文件。跳过链接、替换文件及无法确认身份的文件。
function cacheStamp(file: string): string | undefined {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) return;
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':');
}

type UpdateResult = { success: boolean; error?: string; cancelled?: boolean };
type Candidate = Pick<ProfileItem,
  'nodes' | 'nodeCount' | 'userInfo' | 'skippedEndpoints' | 'retainedEndpoints' | 'ipReview' |
  'nodesSourceRevision' | 'updatedAt' | 'lastUpdateAt'
>;

export class SubscriptionManager {
  // 只缓存解析后的候选，不保存原始响应，也不让未确认的节点进入常用节点库。
  private candidates = new Map<string, Candidate>();
  private retryInFlight?: Promise<UpdateResult>;
  private timer: NodeJS.Timeout | null = null;
  private nextDueTimer: NodeJS.Timeout | null = null;
  private schedulerRunning = false;
  private scheduledRun?: { stopped: boolean };
  private inFlightUpdates = new Map<string, {
    revision: number;
    controller: AbortController;
    skipSync: boolean;
    scheduled: boolean;
    task: Promise<UpdateResult>;
  }>();
  private syncInFlightPromise: Promise<ProxyNode[]> | null = null;
  private syncPendingRerun = false;
  private onDataChangedCallback?: () => void;
  private onRefreshProgress?: (progress: SubscriptionProgress[]) => void;
  private storage: StorageManager;
  private mihomo: MihomoProcessManager;
  private fetcher: typeof fetchSubscription;
  private preview?: {
    id: string;
    key: string;
    source: FetchSubscriptionResult;
    list?: ParsedIpList;
    expires: NodeJS.Timeout;
  };

  constructor(
    storage: StorageManager = storageManager,
    mihomo: MihomoProcessManager = mihomoManager,
    fetcher: typeof fetchSubscription = fetchSubscription
  ) {
    this.storage = storage;
    this.mihomo = mihomo;
    this.fetcher = fetcher;
  }

  public setOnDataChanged(callback: () => void) {
    this.onDataChangedCallback = callback;
  }

  public setOnRefreshProgress(callback: (progress: SubscriptionProgress[]) => void) {
    this.onRefreshProgress = callback;
  }

  private reportProgress(subs: ProfileItem[]): void {
    this.onRefreshProgress?.(subs.map(({
      id, sourceRevision, status, lastCheckAt, failureStage, errorMessage, canRetryApply,
    }) => ({ id, sourceRevision, status, lastCheckAt, failureStage, errorMessage, canRetryApply })));
  }

  private scheduledDelay(sub: ProfileItem, now: number): number | null {
    if (!sub.enabled || sub.type === 'local' || !sub.autoUpdateInterval || sub.autoUpdateInterval <= 0) return null;
    const lastTs = sub.lastUpdateAt || Date.parse(sub.updatedAt) || 0;
    const retryAt = sub.status === 'error' && sub.lastCheckAt ? sub.lastCheckAt + 30 * 60 * 1000 : 0;
    return Math.max(0, retryAt - now, lastTs + sub.autoUpdateInterval * 60 * 1000 - now);
  }

  private getNextScheduledDelayMs(now: number = Date.now()): number | null {
    let minDelay: number | null = null;
    for (const sub of this.storage.getSubscriptions()) {
      const dueIn = this.scheduledDelay(sub, now);
      if (dueIn === null) continue;
      minDelay = minDelay === null ? dueIn : Math.min(minDelay, dueIn);
    }

    return minDelay;
  }

  private armNextDueTimer(minDelayFloorMs: number = 0): void {
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer);
      this.nextDueTimer = null;
    }
    if (!this.schedulerRunning) return;

    const rawDelay = this.getNextScheduledDelayMs();
    if (rawDelay === null) return;

    const clampedDelay = Math.min(Math.max(rawDelay, minDelayFloorMs), 24 * 60 * 60 * 1000);
    this.nextDueTimer = setTimeout(() => {
      this.nextDueTimer = null;
      this.checkScheduledUpdates().catch((err) => {
        console.warn('[SubscriptionScheduler] 定时更新检查异常:', err.message);
      });
    }, clampedDelay);
  }

  /**
   * 立即重置并按最新订阅周期重排定时器（无需重启软件）
   */
  public rescheduleScheduler(triggerImmediateIfDue: boolean = false): void {
    if (!this.schedulerRunning) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.checkScheduledUpdates().catch((err) => {
        console.warn('[SubscriptionScheduler] 定时更新检查异常:', err.message);
      });
    }, 5 * 60 * 1000);

    if (triggerImmediateIfDue) {
      const nextDelay = this.getNextScheduledDelayMs();
      if (nextDelay !== null && nextDelay <= 0) {
        if (this.nextDueTimer) {
          clearTimeout(this.nextDueTimer);
          this.nextDueTimer = null;
        }
        this.checkScheduledUpdates().catch((err) => {
          console.warn('[SubscriptionScheduler] 立即触发定时更新检查异常:', err.message);
        });
        return;
      }
    }

    this.armNextDueTimer(1000);
  }

  /**
   * 初始化定时自动更新轮询调度 (默认每 5 分钟检查一次，并精确对齐最早到期订阅时间)
   */
  public startScheduler(): void {
    this.schedulerRunning = true;
    this.rescheduleScheduler(false);
  }

  public stopScheduler(): void {
    this.schedulerRunning = false;
    if (this.scheduledRun) this.scheduledRun.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer);
      this.nextDueTimer = null;
    }
    for (const [id, task] of this.inFlightUpdates) {
      if (!task.scheduled) continue;
      try {
        this.cancelRefresh(id);
      } catch {
        // 退出时仍需继续回滚系统代理和停止内核。
        console.warn('[SubscriptionScheduler] 保存停止状态失败');
      }
    }
  }

  /**
   * 检查并执行到期的定时订阅更新
   */
  public async checkScheduledUpdates(): Promise<void> {
    if (this.scheduledRun) return;
    const run = this.scheduledRun = { stopped: false };
    try {
      const now = Date.now();
      const due = this.storage.getSubscriptions().filter(s => this.scheduledDelay(s, now) === 0);
      for (const snapshot of due) {
        if (run.stopped) break;
        // 前一份列表可能耗时较长。启动下一份前重新核对来源、启用状态和刷新周期。
        const sub = this.storage.getSubscriptions().find(s => s.id === snapshot.id);
        if (!sub || sub.sourceRevision !== snapshot.sourceRevision || this.scheduledDelay(sub, Date.now()) !== 0) continue;
        console.log(`[SubscriptionScheduler] 订阅 "${sub.name}" 触发定时自动更新...`);
        await this.updateSubscription(sub.id, { scheduled: true });
      }
    } finally {
      this.scheduledRun = undefined;
      if (this.schedulerRunning) {
        this.armNextDueTimer(1000);
      }
    }
  }

  private updateFetchStatus(
    id: string,
    batch: boolean,
    patch: Pick<SubscriptionProgress, 'status' | 'failureStage' | 'errorMessage' | 'lastCheckAt'>
  ): boolean {
    const subs = this.storage.getSubscriptions();
    const index = subs.findIndex(s => s.id === id);
    if (index < 0) return false;
    const next = [...subs];
    next[index] = { ...subs[index], canRetryApply: undefined, ...patch };
    if (batch) {
      this.storage.stageSubscriptionProgress(next);
      this.reportProgress([next[index]]);
    } else {
      this.storage.saveSubscriptions(next);
      this.onDataChangedCallback?.();
    }
    return true;
  }

  private fetchOptions(sub: Pick<ProfileItem, 'ipImport'>) {
    const status = this.mihomo.getStatus();
    const config = sub.ipImport;
    return {
      allowedBaseDir: this.storage.getBaseDir(),
      allowFakeIpRange: Boolean(status?.running && status?.tunActive &&
        (this.storage.getSettings().dns?.enhancedMode || 'fake-ip') === 'fake-ip'),
      template: config?.mode === 'template'
        ? this.storage.getNodes().find(node => node.id === config.templateId) : undefined,
    };
  }

  // 仅在用户确认后读取链接或文件。主进程短暂保留本次响应，避免添加动态代理池时二次拉取。
  public async previewSource(
    sub: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'>,
    signal?: AbortSignal,
    forceIp = false
  ): Promise<IpSourcePreview | null> {
    if (!sub.url && !sub.filePath) throw new Error('请指定远程订阅或本地文件');
    const source = await readSubscriptionSource({
      ...sub, id: 'preview', updatedAt: '', status: 'ok', nodeCount: 0,
    }, { ...this.fetchOptions(sub), signal });
    if (signal?.aborted) throw new Error('已停止读取订阅。');
    if (!source.success || !source.rawText?.trim()) throw new Error(redactLog(source.error || '订阅内容为空'));
    const list = await readIpListAsync(source.rawText, signal);
    if (!list || signal?.aborted) throw new Error('已停止读取订阅。');
    clearTimeout(this.preview?.expires);
    this.preview = {
      id: randomUUID(),
      key: JSON.stringify([sub.type, sub.url, sub.filePath]),
      source,
      list: list.detected || forceIp ? list : undefined,
      expires: setTimeout(() => { this.preview = undefined; }, 120000).unref(),
    };
    return list.detected || forceIp ? { ...list.summary, previewId: this.preview.id } : null;
  }

  // 只使用本次读取的内容。切换选项不重新访问文件、网络或探测代理。
  public previewIpOptions(previewId: string, options: IpImport) {
    const preview = this.preview;
    if (!preview?.list || preview.id !== previewId) return null;
    const template = options.mode === 'template'
      ? this.storage.getNodes().find(node => node.id === options.templateId) : undefined;
    if (options.mode === 'template' && !template) throw new Error('母节点已不可用，请重新选择。');
    return summarizeIpList(preview.list, options, template?.port);
  }

  public async updateSubscription(
    id: string,
    options?: { skipSync?: boolean; scheduled?: boolean; initialResult?: FetchSubscriptionResult }
  ): Promise<UpdateResult> {
    const initialTarget = this.storage.getSubscriptions().find(s => s.id === id);
    if (!initialTarget) {
      return { success: false, error: `未找到 ID 为 ${id} 的订阅配置` };
    }
    const revision = initialTarget.sourceRevision ?? 0;
    const existing = this.inFlightUpdates.get(id);
    if (existing?.revision === revision && !existing.controller.signal.aborted) {
      const existingRes = await existing.task;
      if (existing.skipSync && !options?.skipSync && existingRes.success && !existing.controller.signal.aborted) {
        return this.applyUpdates([id]);
      }
      return existingRes;
    }

    const skipSync = Boolean(options?.skipSync);
    const controller = new AbortController();

    const task = (async () => {
      const fetchSnapshot = { ...initialTarget };
      this.candidates.delete(id);
      this.updateFetchStatus(id, skipSync, {
        status: 'updating',
        failureStage: undefined,
        errorMessage: undefined,
      });

      let fetchResult: FetchSubscriptionResult;
      try {
        fetchResult = options?.initialResult ?? await this.fetcher(fetchSnapshot, {
          ...this.fetchOptions(fetchSnapshot), signal: controller.signal,
        });
      } catch (error) {
        fetchResult = { success: false, nodes: [], error: error instanceof Error ? error.message : '订阅拉取失败' };
      }

      // 取消后仍可能收到响应。成功、失败和超时都必须在同步写回前核对来源，覆盖 A → B → A。
      const current = this.storage.getSubscriptions().find(s => s.id === id);
      if (!current) return { success: false, error: '订阅在更新期间已被删除' };
      if ((current.sourceRevision ?? 0) !== revision || current.url !== fetchSnapshot.url) {
        return { success: false, error: '订阅地址已变更，已忽略旧请求' };
      }
      if (controller.signal.aborted) return { success: false, cancelled: true, error: '已停止本次刷新' };
      const now = Date.now();
      const dateObj = new Date(now);
      const pad = (n: number) => String(n).padStart(2, '0');
      const localTimeStr = `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())} ${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}`;

      // 重新读取最新订阅列表并只替换目标订阅，防止并发更新时互相覆写 (Lost Update)
      if (fetchResult.success && fetchResult.nodes.length > 0) {
        this.candidates.set(id, {
          nodeCount: fetchResult.nodes.length,
          skippedEndpoints: fetchResult.skippedEndpoints,
          retainedEndpoints: fetchResult.retainedEndpoints,
          ipReview: fetchResult.ipReview,
          nodesSourceRevision: revision,
          lastUpdateAt: now,
          updatedAt: localTimeStr,
          userInfo: fetchResult.userInfo,
          nodes: (current.nodesSourceRevision ?? 0) === revision
            ? retainSubscriptionIds(fetchResult.nodes, current.nodes)
            : fetchResult.nodes,
        });
        return skipSync ? { success: true } : this.applyUpdates([id]);
      } else {
        const message = redactLog(fetchResult.error || '没有可用的节点，保留上次的订阅结果');
        const saved = this.updateFetchStatus(id, skipSync, {
          lastCheckAt: now,
          status: 'error',
          failureStage: fetchResult.failureStage ?? 'fetch',
          errorMessage: message,
        });
        if (!saved) {
          return { success: false, error: '订阅在更新期间已被删除' };
        }
        return { success: false, error: message };
      }
    })();

    this.inFlightUpdates.set(id, { revision, controller, skipSync, task, scheduled: !!options?.scheduled });
    try {
      return await task;
    } finally {
      if (this.inFlightUpdates.get(id)?.task === task) this.inFlightUpdates.delete(id);
    }
  }

  /**
   * 批量更新所有启用的订阅源（受控 3 并发拉取，全部完成后统一执行 1 次聚合与热重载）
   */
  public async updateAllSubscriptions(): Promise<UpdateResult> {
    const targetIds = this.storage
      .getSubscriptions()
      .filter((s) => s.enabled !== false)
      .map((s) => s.id);
    if (targetIds.length === 0) return { success: true };

    const CONCURRENCY = 3;
    let cursor = 0;
    const ready: string[] = [];
    let failure: string | undefined;
    const workerCount = Math.min(CONCURRENCY, targetIds.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < targetIds.length) {
        const subId = targetIds[cursor++];
        try {
          if (!this.storage.getSubscriptions().some(s => s.id === subId && s.enabled !== false)) continue;
          const res = await this.updateSubscription(subId, { skipSync: true });
          if (res.success) ready.push(subId);
          else failure = res.error || '部分订阅更新失败';
        } catch (err: any) {
          failure = err?.message || '部分订阅更新异常';
          console.warn(`[SubscriptionManager] 批量更新订阅 ${subId} 异常:`, err?.message || err);
        }
      }
    });

    // 慢批次只额外保存一次拉取进度。短批次直接由应用前的保存合并，避免按源反复加密整库。
    const checkpoint = setTimeout(() => {
      try {
        this.storage.flushSubscriptionProgress();
      } catch {
        console.warn('[SubscriptionManager] 保存刷新进度失败，将在批次结束时重试');
      }
    }, 300);
    try {
      await Promise.all(workers);
    } finally {
      clearTimeout(checkpoint);
    }

    try {
      if (ready.length) {
        const result = await this.applyUpdates(ready, { batch: true });
        if (!result.success) return result;
      }
      return failure ? { success: false, error: failure } : { success: true };
    } finally {
      // 全部拉取失败或候选已失效时不会进入内核应用阶段，仍须提交失败原因与退避时间。
      this.storage.flushSubscriptionProgress();
      if (!ready.length) this.onDataChangedCallback?.();
    }
  }

  /**
   * 新增订阅并立即拉取
   */
  public async addSubscription(
    subData: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'>,
    progress?: ImportProgress,
    previewId?: string
  ): Promise<ProfileItem> {
    const id = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const key = JSON.stringify([subData.type, subData.url, subData.filePath]);
    const preview = this.preview?.key === key ? this.preview : undefined;
    if (previewId !== undefined && (!preview || preview.id !== previewId)) {
      throw new Error(IP_PREVIEW_EXPIRED);
    }
    const preparedSource = preview?.source;
    let initialResult: FetchSubscriptionResult | undefined;
    if (subData.ipImport || preparedSource) {
      initialResult = await this.fetcher({
        ...subData, id, nodeCount: 0, updatedAt: '', status: 'updating',
      }, { ...this.fetchOptions(subData), ...progress, preparedSource, preparedIpList: preview?.list });
      if (progress?.signal?.aborted) throw new Error('已停止识别，未添加订阅。');
      if (!initialResult.success) throw new Error(redactLog(initialResult.error || '未解析到有效节点'));
    }
    if (preview && this.preview === preview) {
      clearTimeout(preview.expires);
      this.preview = undefined;
    }

    const newSub: ProfileItem = {
      ...subData,
      id,
      sourceRevision: 0,
      failureStage: undefined,
      lastAppliedAt: undefined,
      canRetryApply: undefined,
      // 粘贴内容只在受保护的订阅库中保留一份供刷新，不再生成 profiles/*.txt。
      rawContent: subData.type === 'local' && !subData.filePath ? subData.rawContent : undefined,
      managedCache: undefined,
      nodeCount: 0,
      updatedAt: '从未更新',
      status: 'updating',
      enabled: true,
      active: false,
    };

    const subs = this.storage.getSubscriptions();
    this.storage.saveSubscriptions([newSub, ...subs]);
    this.onDataChangedCallback?.();

    // 立即拉取真实节点
    await this.updateSubscription(id, { initialResult });

    const updated = this.storage.getSubscriptions().find((s) => s.id === id);
    this.rescheduleScheduler(false);
    return updated || newSub;
  }

  /**
   * 编辑订阅名称、地址与自动更新周期（立即同步定时器，保留既有节点与激活状态）
   */
  public async editSubscription(payload: {
    id: string;
    name: string;
    url?: string;
    autoUpdateInterval?: number;
  }): Promise<ProfileItem> {
    const subs = this.storage.getSubscriptions();
    const idx = subs.findIndex((s) => s.id === payload.id);
    if (idx === -1) {
      throw new Error(`未找到 ID 为 ${payload.id} 的订阅配置`);
    }

    const current = subs[idx];
    const nextSub: ProfileItem = {
      ...current,
      name: payload.name,
    };

    if (current.type === 'remote') {
      if (payload.url !== undefined) {
        nextSub.url = payload.url;
      }
      if (payload.autoUpdateInterval !== undefined) {
        nextSub.autoUpdateInterval = payload.autoUpdateInterval;
      }
    }

    const sourceChanged = nextSub.url !== current.url;
    if (sourceChanged) {
      nextSub.sourceRevision = (current.sourceRevision ?? 0) + 1;
      nextSub.status = 'pending';
      nextSub.failureStage = undefined;
      nextSub.canRetryApply = undefined;
      nextSub.userInfo = undefined;
      nextSub.errorMessage = undefined;
      nextSub.lastCheckAt = undefined;
      nextSub.skippedEndpoints = undefined;
      nextSub.retainedEndpoints = undefined;
      nextSub.ipReview = undefined;
    }
    const stopScheduled = !sourceChanged && payload.autoUpdateInterval === 0 && this.inFlightUpdates.get(payload.id)?.scheduled;
    const updatedList = [...subs];
    updatedList[idx] = stopScheduled ? this.stopAutoRefresh(nextSub) : nextSub;
    this.storage.saveSubscriptions(updatedList);
    if (sourceChanged) {
      this.candidates.delete(payload.id);
      this.inFlightUpdates.get(payload.id)?.controller.abort();
    }
    this.onDataChangedCallback?.();

    if (current.type === 'remote' && payload.autoUpdateInterval !== undefined) {
      this.rescheduleScheduler(true);
    }

    return updatedList[idx];
  }

  // 只迁移可证明归属且有相同内联副本的独占旧缓存。数据库及镜像已加密后才执行。
  public migrateManagedCaches(): void {
    const subs = this.storage.getSubscriptions();
    let changed = false;
    const next = subs.map(sub => {
      if (sub.type !== 'local' || !sub.managedCache || !sub.filePath || !sub.rawContent) return sub;
      try {
        if (fs.existsSync(sub.filePath)) {
          const file = this.releaseCache(sub, subs.filter(other => other !== sub));
          if (!file || fs.readFileSync(file, 'utf8') !== sub.rawContent ||
              cacheStamp(file) !== sub.managedCache.stamp) return sub;
          fs.unlinkSync(file);
        }
        changed = true;
        return { ...sub, filePath: undefined, managedCache: undefined };
      } catch {
        console.warn('[SubscriptionManager] 旧缓存无法安全迁移，已保留原文件');
        return sub;
      }
    });
    if (changed) this.storage.saveSubscriptions(next);
  }

  private releaseCache(target: ProfileItem, remaining: ProfileItem[]): string | undefined {
    const cache = target.managedCache;
    const base = this.storage.getBaseDir();
    if (!cache?.stamp || !base || !target.filePath || !/^sub-\d+-[a-z0-9]+\.txt$/.test(cache.fileName)) return;
    const dir = path.resolve(base, 'profiles');
    const file = path.join(dir, cache.fileName);
    if (path.relative(file, target.filePath) || fs.lstatSync(dir).isSymbolicLink() ||
        cacheStamp(file) !== cache.stamp) return;

    const real = fs.realpathSync(file);
    for (let i = 0; i < remaining.length; i++) {
      const sub = remaining[i];
      if (!sub.filePath) continue;
      const ref = path.resolve(sub.filePath.trim());
      if (!path.relative(file, ref)) {
        // 原创建者先移除时，将缓存归属交给下一个引用者，停用的订阅也算引用。
        remaining[i] = { ...sub, managedCache: cache };
        return;
      }
      if (fs.existsSync(ref) && !path.relative(real, fs.realpathSync(ref))) return;
    }
    return file;
  }

  public async deleteSubscription(id: string): Promise<void> {
    const subs = this.storage.getSubscriptions();
    const target = subs.find(s => s.id === id);
    const remaining = subs.filter(s => s.id !== id);
    let cacheFile: string | undefined;
    try {
      if (target) cacheFile = this.releaseCache(target, remaining);
    } catch {
      console.warn('[SubscriptionManager] 无法确认缓存归属，已保留文件');
    }
    // 先提交订阅变更。落盘失败时原订阅仍能读取文件。
    this.storage.saveSubscriptions(remaining);
    this.candidates.delete(id);
    this.inFlightUpdates.get(id)?.controller.abort();
    if (cacheFile) {
      try {
        if (cacheStamp(cacheFile) === target?.managedCache?.stamp) fs.unlinkSync(cacheFile);
      } catch {
        console.warn('[SubscriptionManager] 清理订阅缓存失败，已保留文件');
      }
    }

    await this.reaggregateAndSyncCore();
    this.rescheduleScheduler(false);
    this.onDataChangedCallback?.();
  }

  // 只在拉取或等待批量应用时允许停止，不能撤销正在提交给内核的配置。
  private stopAutoRefresh(sub: ProfileItem): ProfileItem {
    if (sub.status !== 'updating' || sub.ipImport?.mode !== 'proxy' || sub.ipImport.protocol !== 'auto') return sub;
    this.inFlightUpdates.get(sub.id)?.controller.abort();
    this.candidates.delete(sub.id);
    return {
      ...sub, status: 'error', failureStage: 'cancelled', lastCheckAt: Date.now(), canRetryApply: undefined,
      errorMessage: '本次刷新已停止，未应用本轮结果。',
    };
  }

  public cancelRefresh(id: string): boolean {
    const subs = this.storage.getSubscriptions();
    const index = subs.findIndex(s => s.id === id);
    if (index < 0) return false;
    const stopped = this.stopAutoRefresh(subs[index]);
    if (stopped === subs[index]) return false;
    const next = [...subs];
    next[index] = stopped;
    this.storage.saveSubscriptions(next);
    this.onDataChangedCallback?.();
    return true;
  }

  public async toggleSubscription(id: string): Promise<void> {
    const subs = this.storage.getSubscriptions().map(s => {
      if (s.id !== id) return s;
      const enabled = s.enabled === false;
      return { ...(enabled ? s : this.stopAutoRefresh(s)), enabled };
    });
    this.storage.saveSubscriptions(subs);
    await this.reaggregateAndSyncCore();
    this.rescheduleScheduler(false);
    this.onDataChangedCallback?.();
  }

  public retryApply(): Promise<UpdateResult> {
    if (this.retryInFlight) return this.retryInFlight;
    const ids = this.storage.getSubscriptions()
      .filter(s => s.enabled !== false && s.canRetryApply && this.candidates.has(s.id))
      .map(s => s.id);
    if (!ids.length) return Promise.resolve({ success: false, error: '没有可重试的更新，请重新刷新订阅。' });
    if (!this.mihomo.getStatus().running) {
      return Promise.resolve({ success: false, error: '请先启动代理核心，再重试应用。' });
    }
    this.retryInFlight = this.applyUpdates(ids, { retry: true }).finally(() => { this.retryInFlight = undefined; });
    return this.retryInFlight;
  }

  private async applyUpdates(ids: string[], { retry = false, batch = false } = {}): Promise<UpdateResult> {
    const targets = new Set(ids);
    const subs = this.storage.getSubscriptions();
    // 单条与批量刷新可能共享同一次下载。失败的候选只能由显式重试重新提交。
    const ready = subs.filter(s => targets.has(s.id) && this.candidates.has(s.id) &&
      (retry ? s.canRetryApply : s.status === 'updating'));
    if (ready.length) {
      const selected = new Set(ready);
      const next: ProfileItem[] = subs.map(s => selected.has(s) ? {
        ...s, lastCheckAt: Date.now(), status: 'applying', errorMessage: undefined,
        failureStage: undefined, canRetryApply: undefined,
      } : s);
      this.storage.saveSubscriptions(next);
      if (batch) this.reportProgress(next.filter((_, index) => selected.has(subs[index])));
      else this.onDataChangedCallback?.();
      await this.reaggregateAndSyncCore();
    } else if (this.syncInFlightPromise) {
      await this.syncInFlightPromise;
    }
    const latest = this.storage.getSubscriptions().filter(s => targets.has(s.id));
    const failed = latest.find(s => s.status !== 'ok' && s.status !== 'partial');
    if (failed || latest.length !== targets.size) {
      return { success: false, error: failed?.errorMessage || '订阅已变更，本次更新未应用' };
    }
    return { success: true };
  }

  /**
   * 重新计算聚合节点池，处理去重与当前选中节点失效兜底。
   * 通过单飞锁 + 脏标记合并串行化并发刷新，确保并发调用按序收敛至最新存储态，不会后发先至写入旧配置。
   */
  public reaggregateAndSyncCore(): Promise<ProxyNode[]> {
    if (this.syncInFlightPromise) {
      this.syncPendingRerun = true;
      return this.syncInFlightPromise;
    }

    this.syncInFlightPromise = this.runReaggregateSyncLoop().finally(() => {
      this.syncInFlightPromise = null;
    });
    return this.syncInFlightPromise;
  }

  private async runReaggregateSyncLoop(): Promise<ProxyNode[]> {
    let latestNodes: ProxyNode[] = [];
    do {
      this.syncPendingRerun = false;
      latestNodes = await this.performReaggregateAndSyncOnce();
    } while (this.syncPendingRerun);
    return latestNodes;
  }

  private async performReaggregateAndSyncOnce(): Promise<ProxyNode[]> {
    const subs = this.storage.getSubscriptions();
    const applying = new Map<string, Candidate>();
    for (const sub of subs) {
      const candidate = this.candidates.get(sub.id);
      if (sub.status === 'applying' && candidate) applying.set(sub.id, candidate);
    }
    const enabledSubs = subs.filter((s) => s.enabled !== false);

    // 收集所有启用订阅的原始节点
    const subNodes: ProxyNode[] = [];
    for (const sub of enabledSubs) {
      const nodes = applying.get(sub.id)?.nodes ?? sub.nodes;
      if (Array.isArray(nodes)) subNodes.push(...nodes);
    }

    // 加上手动独立导入的节点 (无 subscriptionId)
    const existingNodes = this.storage.getNodes();
    const manualNodes = existingNodes.filter((n) => !n.subscriptionId);

    // 基于指纹算法进行节点去重，并识别旧版因重名编号改写生成的历史 ID
    const previous = new Map(existingNodes.map(node => [node.id, node]));
    const rawAggregated = aggregateNodes([...subNodes, ...manualNodes]);
    const idMigration = buildLegacyNodeIdMigration(existingNodes, rawAggregated);
    const reverseMigration = new Map<string, ProxyNode>();
    if (idMigration.size > 0) {
      for (const [oldId, newId] of idMigration) {
        const oldNode = previous.get(oldId);
        if (oldNode) reverseMigration.set(newId, oldNode);
      }
    }
    const aggregated = rawAggregated.map(node => {
      const old = previous.get(node.id) ?? reverseMigration.get(node.id);
      if (!old || old.server !== node.server || old.port !== node.port ||
          JSON.stringify(old.protocolConfig) !== JSON.stringify(node.protocolConfig)) return node;
      return { ...node, delay: old.delay, delayMethod: old.delayMethod,
        delayTestedAt: old.delayTestedAt, downloadSpeed: old.downloadSpeed,
        downloadTest: old.downloadTest, isAlive: old.isAlive };
    });
    // 先在候选节点上计算出站。内核确认之前，节点库、订阅快照、代理链和已选节点都保持原样。
    const state = this.storage.getState();
    const settings = this.storage.getSettings();
    const migratedChains = migrateProxyChainsNodeIds(settings.proxyChains, idMigration);
    const effectiveSettings = migratedChains.changed
      ? { ...settings, proxyChains: migratedChains.chains }
      : settings;
    const migratedState = state.activeNodeId && idMigration.has(state.activeNodeId)
      ? { ...state, activeNodeId: idMigration.get(state.activeNodeId)! }
      : state;
    const oldActive = existingNodes.find(n => n.id === state.activeNodeId);
    const scope = migratedState.autoScopeSubId || 'all';
    const isAuto = migratedState.outboundMode === 'auto' || (!migratedState.outboundMode && migratedState.selectedNodeName === '⚡ 自动选择');
    let nextState = this.storage.normalizeAutoSelection(migratedState, oldActive, aggregated);
    let selectedNodeName: string | undefined;
    let selection: { activeNodeId: string; selectedNodeName: string } | undefined;
    let preflightError: string | undefined;
    if (isAuto) {
      const rawCandidates = getScopedAutoCandidates(aggregated, subs, scope);
      const convertibleCandidates = rawCandidates.filter(canConvertNodeToMihomo);
      const scopeBeingApplied = scope === 'all' ? applying.size > 0 : applying.has(scope);
      if (scopeBeingApplied && rawCandidates.length > 0 && convertibleCandidates.length === 0) {
        const reason = getNodeConversionError(rawCandidates[0]);
        selectedNodeName = rawCandidates[0].name;
        nextState = state;
        preflightError = `新订阅中没有可生成代理出站的有效节点${reason ? `：${reason}` : ''}`;
      } else {
        selectedNodeName = resolveSelectedNodeName(aggregated, nextState, effectiveSettings.proxyChains);
      }
    } else if (nextState.outboundMode === 'chain') {
      selectedNodeName = resolveSelectedNodeName(aggregated, nextState, effectiveSettings.proxyChains);
    } else {
      const active = aggregated.find(n => n.id === migratedState.activeNodeId)
        ?? (oldActive && aggregated.find(n => n.name === oldActive.name && n.type === oldActive.type))
        ?? aggregated[0];
      selectedNodeName = active?.name || '';
      if (active?.id !== state.activeNodeId || selectedNodeName !== state.selectedNodeName) {
        selection = { activeNodeId: active?.id || '', selectedNodeName };
      }
    }

    const running = this.mihomo.getStatus().running;
    let error: string | undefined = preflightError;
    if (running && !error) {
      try {
        const result = await this.mihomo.hotReloadOrRestart({
          nodes: aggregated, settings: effectiveSettings, selectedNodeName, preserveRunning: applying.size > 0,
        });
        if (!result.success) error = result.error || '内核拒绝了新配置';
      } catch (err) {
        error = err instanceof Error && err.message ? err.message : '内核热重载异常';
      }
    }

    if (error) error = redactLog(error);
    // 等待内核期间可能发生编辑、移除或新一轮刷新。旧版本不再提交，必要时重新同步。
    if ([...applying].some(([id, candidate]) => this.candidates.get(id) !== candidate)) {
      this.syncPendingRerun = true;
      return existingNodes;
    }
    if (applying.size) {
      const confirmedAt = Date.now();
      this.storage.saveSubscriptions(this.storage.getSubscriptions().map(sub => {
        const candidate = applying.get(sub.id);
        if (!candidate) return sub;
        if (error) return {
          ...sub, status: 'error', failureStage: 'apply', canRetryApply: true,
          errorMessage: '已下载，应用失败：' + error,
        };
        return {
          ...sub, ...candidate, status: candidate.ipReview ? 'partial' : 'ok', failureStage: undefined, errorMessage: undefined,
          canRetryApply: undefined, lastAppliedAt: running && sub.enabled !== false ? confirmedAt : undefined,
        };
      }));
      if (!error) for (const id of applying.keys()) this.candidates.delete(id);
    }
    if (error && applying.size) {
      this.onDataChangedCallback?.();
      return existingNodes;
    }
    if (error) console.warn('[SubscriptionManager] 订阅列表变动后内核同步失败:', error);

    // 若本次聚合迁移了旧版编号 ID，先提交代理链引用再落盘新节点库，避免中断后失配
    if (idMigration.size > 0) {
      const currentSettings = this.storage.getSettings();
      const latestChains = currentSettings.proxyChains === settings.proxyChains
        ? migratedChains
        : migrateProxyChainsNodeIds(currentSettings.proxyChains, idMigration);
      if (latestChains.changed && latestChains.chains) {
        this.storage.saveSettings({ proxyChains: latestChains.chains });
      }
      // 保存选中项时使用即将提交的节点列表，防止自动优选重新选回旧 ID。
      if (this.storage.getState() === state && migratedState.activeNodeId !== state.activeNodeId) {
        this.storage.saveState(selection ?? {
          activeNodeId: nextState.activeNodeId,
          selectedNodeName: nextState.selectedNodeName,
        }, aggregated);
      }
    }
    const saved = this.storage.saveNodesAsync(aggregated, this.storage.getExpectedCommit());
    if (this.storage.getState() === state) {
      if (nextState !== state) this.storage.syncAutoSelection(oldActive);
      else if (selection) this.storage.saveState(selection);
    }
    await saved;
    this.onDataChangedCallback?.();

    return aggregated;
  }
}

export const subscriptionManager = new SubscriptionManager();
