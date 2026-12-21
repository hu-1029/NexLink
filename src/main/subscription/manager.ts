/**
 * 订阅全生命周期调度与聚合管理器 (Subscription LifeCycle & Aggregation Manager)
 * 职责：单源/批量更新、定时自动拉取、多源聚合去重、节点归属维护与当前选中节点失效安全兜底
 */

import fs from 'fs';
import path from 'path';
import type { ProfileItem, ProxyNode } from '../../shared/types';
import { deduplicateNodes } from '../../services/node/dedup';
import { evaluateAutoSelectCandidate, getScopedAutoCandidates } from '../../services/node/auto-select';
import { StorageManager, storageManager } from '../storage/store';
import { fetchSubscription, readSubscriptionSource, type FetchSubscriptionResult } from './fetcher';
import { readIpList } from '../../services/importer/ip-port';
import type { ImportProgress } from './ip-nodes';
import { MihomoProcessManager, mihomoManager } from '../core/mihomo-process';

export class SubscriptionManager {
  private timer: NodeJS.Timeout | null = null;
  private nextDueTimer: NodeJS.Timeout | null = null;
  private schedulerRunning = false;
  private isCheckingScheduled = false;
  private inFlightUpdates = new Map<string, Promise<{ success: boolean; error?: string }>>();
  private syncInFlightPromise: Promise<ProxyNode[]> | null = null;
  private syncPendingRerun = false;
  private onDataChangedCallback?: () => void;
  private storage: StorageManager;
  private mihomo: MihomoProcessManager;
  private fetcher: typeof fetchSubscription;
  private preview?: { key: string; source: FetchSubscriptionResult; expires: NodeJS.Timeout };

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

  private getNextScheduledDelayMs(now: number = Date.now()): number | null {
    const subs = this.storage.getSubscriptions();
    let minDelay: number | null = null;

    for (const sub of subs) {
      if (!sub.enabled || sub.type === 'local' || !sub.autoUpdateInterval || sub.autoUpdateInterval <= 0) {
        continue;
      }

      if (sub.status === 'error' && sub.lastCheckAt) {
        const retryDelay = Math.max(0, sub.lastCheckAt + 30 * 60 * 1000 - now);
        minDelay = minDelay === null ? retryDelay : Math.min(minDelay, retryDelay);
        continue;
      }

      let lastTs = sub.lastUpdateAt || 0;
      if (!lastTs && sub.updatedAt && sub.updatedAt !== '从未更新') {
        const parsed = new Date(sub.updatedAt).getTime();
        if (!isNaN(parsed)) {
          lastTs = parsed;
        }
      }

      const intervalMs = sub.autoUpdateInterval * 60 * 1000;
      const dueIn = Math.max(0, lastTs + intervalMs - now);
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
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer);
      this.nextDueTimer = null;
    }
  }

  /**
   * 检查并执行到期的定时订阅更新
   */
  public async checkScheduledUpdates(): Promise<void> {
    if (this.isCheckingScheduled) return;
    this.isCheckingScheduled = true;
    try {
    const subs = [...this.storage.getSubscriptions()];
    const now = Date.now();

    for (const sub of subs) {
      if (!sub.enabled || sub.type === 'local' || !sub.autoUpdateInterval || sub.autoUpdateInterval <= 0) {
        continue;
      }

      // 失败订阅实施退避策略：若上次拉取失败，至少间隔 30 分钟再重试，防止每 5 分钟死循环重试
      if (sub.status === 'error' && sub.lastCheckAt) {
        if (now - sub.lastCheckAt < 30 * 60 * 1000) {
          continue;
        }
      }

      // 优先采用毫秒时间戳 lastUpdateAt，若无则使用标准时间解析
      let lastTs = sub.lastUpdateAt || 0;
      if (!lastTs && sub.updatedAt && sub.updatedAt !== '从未更新') {
        const parsed = new Date(sub.updatedAt).getTime();
        if (!isNaN(parsed)) {
          lastTs = parsed;
        }
      }

      const intervalMs = sub.autoUpdateInterval * 60 * 1000;

      if (now - lastTs >= intervalMs) {
        console.log(`[SubscriptionScheduler] 订阅 "${sub.name}" 触发定时自动更新...`);
        await this.updateSubscription(sub.id);
      }
    }
    } finally {
      this.isCheckingScheduled = false;
      if (this.schedulerRunning) {
        this.armNextDueTimer(1000);
      }
    }
  }

  private mutateSubscriptionInStorage(
    id: string,
    mutator: (sub: ProfileItem) => ProfileItem
  ): boolean {
    const subs = this.storage.getSubscriptions();
    let found = false;
    const nextSubs = subs.map((s) => {
      if (s.id !== id) return s;
      found = true;
      return mutator({ ...s });
    });
    if (!found) return false;
    this.storage.saveSubscriptions(nextSubs);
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
  public async previewSource(sub: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'>, signal?: AbortSignal) {
    if (!sub.url && !sub.filePath) throw new Error('请指定远程订阅或本地文件');
    const source = await readSubscriptionSource({
      ...sub, id: 'preview', updatedAt: '', status: 'ok', nodeCount: 0,
    }, { ...this.fetchOptions(sub), signal });
    if (signal?.aborted) throw new Error('已停止读取订阅。');
    if (!source.success || !source.rawText?.trim()) throw new Error(source.error || '订阅内容为空');
    const list = readIpList(source.rawText);
    clearTimeout(this.preview?.expires);
    this.preview = {
      key: JSON.stringify([sub.type, sub.url, sub.filePath]),
      source,
      expires: setTimeout(() => { this.preview = undefined; }, 120000).unref(),
    };
    return list.detected ? list.summary : null;
  }

  public async updateSubscription(
    id: string,
    options?: { skipSync?: boolean; initialResult?: FetchSubscriptionResult }
  ): Promise<{ success: boolean; error?: string }> {
    const existingTask = this.inFlightUpdates.get(id);
    if (existingTask) {
      const existingRes = await existingTask;
      if (!options?.skipSync && existingRes.success) {
        await this.reaggregateAndSyncCore();
      }
      return existingRes;
    }

    const skipSync = Boolean(options?.skipSync);

    const task = (async () => {
      const initialSubs = this.storage.getSubscriptions();
      const initialTarget = initialSubs.find((s) => s.id === id);
      if (!initialTarget) {
        return { success: false, error: `未找到 ID 为 ${id} 的订阅配置` };
      }

      const fetchSnapshot = { ...initialTarget };
      this.mutateSubscriptionInStorage(id, (sub) => ({
        ...sub,
        status: 'updating',
      }));
      this.onDataChangedCallback?.();

      const fetchResult = options?.initialResult ?? await this.fetcher(fetchSnapshot, this.fetchOptions(fetchSnapshot));
      const now = Date.now();
      const dateObj = new Date(now);
      const pad = (n: number) => String(n).padStart(2, '0');
      const localTimeStr = `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())} ${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}`;

      // 重新读取最新订阅列表并只替换目标订阅，防止并发更新时互相覆写 (Lost Update)
      if (fetchResult.success && fetchResult.nodes.length > 0) {
        const saved = this.mutateSubscriptionInStorage(id, (sub) => ({
          ...sub,
          lastCheckAt: now,
          status: 'ok',
          nodeCount: fetchResult.nodes.length,
          skippedEndpoints: fetchResult.skippedEndpoints,
          lastUpdateAt: now,
          updatedAt: localTimeStr,
          errorMessage: undefined,
          userInfo: fetchResult.userInfo,
          nodes: fetchResult.nodes,
        }));
        if (!saved) {
          return { success: false, error: '订阅在更新期间已被删除' };
        }

        if (!skipSync) {
          await this.reaggregateAndSyncCore();
        }
        this.onDataChangedCallback?.();
        return { success: true };
      } else {
        const saved = this.mutateSubscriptionInStorage(id, (sub) => ({
          ...sub,
          lastCheckAt: now,
          status: 'error',
          errorMessage: fetchResult.error || '没有可用的节点，保留上次的订阅结果',
        }));
        if (!saved) {
          return { success: false, error: '订阅在更新期间已被删除' };
        }
        this.onDataChangedCallback?.();
        return { success: false, error: fetchResult.error || '没有可用的节点，保留上次的订阅结果' };
      }
    })();

    this.inFlightUpdates.set(id, task);
    try {
      return await task;
    } finally {
      this.inFlightUpdates.delete(id);
    }
  }

  /**
   * 批量更新所有启用的订阅源（受控 3 并发拉取，全部完成后统一执行 1 次聚合与热重载）
   */
  public async updateAllSubscriptions(): Promise<void> {
    const targetIds = this.storage
      .getSubscriptions()
      .filter((s) => s.enabled !== false)
      .map((s) => s.id);
    if (targetIds.length === 0) return;

    const CONCURRENCY = 3;
    let cursor = 0;
    let succeededCount = 0;
    const workerCount = Math.min(CONCURRENCY, targetIds.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < targetIds.length) {
        const subId = targetIds[cursor++];
        try {
          const res = await this.updateSubscription(subId, { skipSync: true });
          if (res.success) {
            succeededCount++;
          }
        } catch (err: any) {
          console.warn(`[SubscriptionManager] 批量更新订阅 ${subId} 异常:`, err?.message || err);
        }
      }
    });

    await Promise.all(workers);

    if (succeededCount > 0) {
      await this.reaggregateAndSyncCore();
      this.onDataChangedCallback?.();
    }
  }

  /**
   * 新增订阅并立即拉取
   */
  public async addSubscription(
    subData: Omit<ProfileItem, 'id' | 'updatedAt' | 'status' | 'nodeCount'>,
    progress?: ImportProgress
  ): Promise<ProfileItem> {
    const id = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let localFilePath = subData.filePath;
    const key = JSON.stringify([subData.type, subData.url, subData.filePath]);
    const preparedSource = this.preview?.key === key ? this.preview.source : undefined;
    if (preparedSource) {
      clearTimeout(this.preview?.expires);
      this.preview = undefined;
    }
    let initialResult: FetchSubscriptionResult | undefined;
    if (subData.ipImport || preparedSource) {
      initialResult = await this.fetcher({
        ...subData, id, nodeCount: 0, updatedAt: '', status: 'updating',
      }, { ...this.fetchOptions(subData), ...progress, preparedSource });
      if (progress?.signal?.aborted) throw new Error('已停止识别，未添加订阅。');
      if (!initialResult.success) throw new Error(initialResult.error || '未解析到有效节点');
    }

    // 若为内联原始节点文本/Base64/YAML，持久化存储为本地配置文件，保证重启与刷新时一致重载
    if (subData.rawContent && !localFilePath && this.storage.getBaseDir()) {
      try {
        const profilesDir = path.join(this.storage.getBaseDir(), 'profiles');
        fs.mkdirSync(profilesDir, { recursive: true });
        localFilePath = path.join(profilesDir, `${id}.txt`);
        fs.writeFileSync(localFilePath, subData.rawContent, 'utf8');
      } catch (err: any) {
        console.warn('[SubscriptionManager] 写入本地订阅文件警告:', err.message);
      }
    }

    const newSub: ProfileItem = {
      ...subData,
      id,
      filePath: localFilePath,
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

    const updatedList = [...subs];
    updatedList[idx] = nextSub;
    this.storage.saveSubscriptions(updatedList);
    this.onDataChangedCallback?.();

    if (current.type === 'remote' && payload.autoUpdateInterval !== undefined) {
      this.rescheduleScheduler(true);
    }

    return nextSub;
  }

  /**
   * 删除订阅及该订阅名下的所有节点与本地关联物理文件
   */
  public async deleteSubscription(id: string): Promise<void> {
    const subs = this.storage.getSubscriptions();
    const target = subs.find((s) => s.id === id);

    // 物理安全删除本地关联的配置文件或节点快照（严格限制仅限 NexLink 内部下载的 profiles 缓存文件，绝不触碰用户原文件）
    if (target?.filePath && fs.existsSync(target.filePath)) {
      try {
        const profilesDir = path.resolve(this.storage.getBaseDir(), 'profiles');
        const resolved = path.resolve(target.filePath);
        const rel = path.relative(profilesDir, resolved);
        const isSafeInside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
        if (isSafeInside) {
          fs.unlinkSync(target.filePath);
          console.log(`[SubscriptionManager] 已物理清理内部订阅缓存文件: ${target.filePath}`);
        } else {
          console.log(`[SubscriptionManager] 订阅文件为用户外部自选文件，保留原文件不予删除: ${target.filePath}`);
        }
      } catch (err: any) {
        console.warn('[SubscriptionManager] 清理内部订阅缓存文件提示:', err.message);
      }
    }

    const remaining = subs.filter((s) => s.id !== id);
    this.storage.saveSubscriptions(remaining);

    await this.reaggregateAndSyncCore();
    this.rescheduleScheduler(false);
    this.onDataChangedCallback?.();
  }

  /**
   * 切换订阅启用 (聚合开关)
   */
  public async toggleSubscription(id: string): Promise<void> {
    const subs = this.storage.getSubscriptions().map((s) =>
      s.id === id ? { ...s, enabled: !s.enabled } : s
    );
    this.storage.saveSubscriptions(subs);
    await this.reaggregateAndSyncCore();
    this.rescheduleScheduler(false);
    this.onDataChangedCallback?.();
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
    const enabledSubs = subs.filter((s) => s.enabled !== false);

    // 收集所有启用订阅的原始节点
    const subNodes: ProxyNode[] = [];
    for (const sub of enabledSubs) {
      if (Array.isArray(sub.nodes)) {
        subNodes.push(...sub.nodes);
      }
    }

    // 加上手动独立导入的节点 (无 subscriptionId)
    const existingNodes = this.storage.getNodes();
    const manualNodes = existingNodes.filter((n) => !n.subscriptionId);

    // 基于指纹算法进行节点去重
    const previous = new Map(existingNodes.map(node => [node.id, node]));
    const aggregated = deduplicateNodes([...subNodes, ...manualNodes]).map(node => {
      const old = previous.get(node.id);
      if (!old || old.server !== node.server || old.port !== node.port ||
          JSON.stringify(old.protocolConfig) !== JSON.stringify(node.protocolConfig)) return node;
      return { ...node, delay: old.delay, delayMethod: old.delayMethod,
        downloadSpeed: old.downloadSpeed, isAlive: old.isAlive };
    });
    await this.storage.saveNodesAsync(aggregated);

    // 检查当前选中的节点或出站模式是否依然有效
    const currentState = this.storage.getState();
    const currentSettings = this.storage.getSettings();
    const isAutoMode =
      currentState.outboundMode === 'auto' || currentState.selectedNodeName === '⚡ 自动选择';
    const isChainMode =
      !isAutoMode &&
      Boolean(currentState.selectedNodeName) &&
      Array.isArray(currentSettings.proxyChains) &&
      currentSettings.proxyChains.some(
        (c) => c.enabled !== false && c.name === currentState.selectedNodeName
      );
    const existingActiveNode = aggregated.find((n) => n.id === currentState.activeNodeId);

    let nextActiveNodeId = currentState.activeNodeId;
    let nextActiveNodeName = '';

    if (isAutoMode) {
      const scopeSubId = currentState.autoScopeSubId || 'all';
      const scopedCandidates = getScopedAutoCandidates(aggregated, subs, scopeSubId);
      const oldActiveNode = existingNodes.find((old) => old.id === currentState.activeNodeId);
      const matchedInScope =
        (existingActiveNode && scopedCandidates.some((n) => n.id === existingActiveNode.id)
          ? existingActiveNode
          : undefined) ||
        (oldActiveNode
          ? scopedCandidates.find(
              (n) => n.name === oldActiveNode.name && n.type === oldActiveNode.type
            )
          : undefined);

      if (matchedInScope) {
        nextActiveNodeId = matchedInScope.id;
        nextActiveNodeName = matchedInScope.name;
      } else {
        const decision = evaluateAutoSelectCandidate({ candidates: scopedCandidates });
        const picked = decision.targetNode || scopedCandidates[0] || aggregated[0];
        nextActiveNodeId = picked?.id || '';
        nextActiveNodeName = picked?.name || '';
      }

      if (
        nextActiveNodeId !== currentState.activeNodeId ||
        nextActiveNodeName !== currentState.selectedNodeName ||
        currentState.outboundMode !== 'auto'
      ) {
        this.storage.saveState({
          outboundMode: 'auto',
          autoScopeSubId: scopeSubId,
          activeNodeId: nextActiveNodeId,
          selectedNodeName: nextActiveNodeName,
        });
      }
    } else if (isChainMode) {
      // 处于链式代理模式时，保留用户当前出站策略，不覆写回首个单节点
      nextActiveNodeName = currentState.selectedNodeName || '';
    } else if (!existingActiveNode) {
      // 容错匹配：若旧节点 ID 发生变动，优先尝试按节点名称与类型匹配同一节点
      const oldActiveNode = existingNodes.find((old) => old.id === currentState.activeNodeId);
      const matchedByName = oldActiveNode
        ? aggregated.find((n) => n.name === oldActiveNode.name && n.type === oldActiveNode.type)
        : null;

      if (matchedByName) {
        nextActiveNodeId = matchedByName.id;
        nextActiveNodeName = matchedByName.name;
        console.log(`[SubscriptionManager] 节点 ID 刷新，成功根据名称恢复选中节点: ${nextActiveNodeName}`);
        this.storage.saveState({ activeNodeId: nextActiveNodeId, selectedNodeName: nextActiveNodeName });
      } else if (aggregated.length > 0) {
        nextActiveNodeId = aggregated[0].id;
        nextActiveNodeName = aggregated[0].name;
        console.log(`[SubscriptionManager] 当前激活节点已失效，安全兜底切换至: ${nextActiveNodeName}`);
        this.storage.saveState({ activeNodeId: nextActiveNodeId, selectedNodeName: nextActiveNodeName });
      } else {
        nextActiveNodeId = '';
        nextActiveNodeName = '';
        this.storage.saveState({ activeNodeId: '', selectedNodeName: '' });
      }
    } else {
      nextActiveNodeName = existingActiveNode.name;
    }

    // 先通知渲染进程刷新订阅与节点列表，再串行等待核心平滑热重载完成，保证后发变更有序合并
    this.onDataChangedCallback?.();

    if (this.mihomo.getStatus().running) {
      console.log('[SubscriptionManager] 节点集或订阅发生变动，串行平滑热更新 Mihomo 核心出站节点池...');
      try {
        await this.mihomo.hotReloadOrRestart({
          nodes: aggregated,
          settings: this.storage.getSettings(),
          selectedNodeName: nextActiveNodeName,
        });
      } catch (err: any) {
        console.warn('[SubscriptionManager] 平滑热重载运行核心出站节点警告:', err?.message || err);
      }
    }

    return aggregated;
  }
}

export const subscriptionManager = new SubscriptionManager();
