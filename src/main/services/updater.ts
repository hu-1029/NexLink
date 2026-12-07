/**
 * NexLink 软件版本检测与自动更新管理器
 * 负责 GitHub Releases 检测、版本语义比对、更新包断点续传/流式下载与安全安装启动
 */

import * as Electron from 'electron';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import type { UpdateDownloadProgress, UpdateInfo } from '../../shared/types';
import { storageManager } from '../storage/store';
import { systemProxyManager } from '../network/system-proxy';
import { mihomoManager } from '../core/mihomo-process';
import { IPC_CHANNELS } from '../../shared/ipc-events';

export const ALLOWED_GITHUB_RELEASE_HOSTS = new Set<string>([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'raw.githubusercontent.com',
  'github-production-release-asset-2e65be.s3.amazonaws.com',
]);

/**
 * 以流式方式计算文件 SHA-256（小写十六进制），避免将大文件整包读入内存
 */
export function computeFileSha256Stream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

/**
 * 以固定 1MB 分块同步计算文件 SHA-256（小写十六进制），兼容同步恢复接口并将内存峰值限制在 1MB
 */
function computeFileSha256SyncChunked(filePath: string, chunkSize: number = 1024 * 1024): string {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(chunkSize);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, chunkSize, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest('hex').toLowerCase();
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 校验更新包下载地址是否来自官方 GitHub 安全域名（精确白名单，禁止泛 *.github.com / *.githubusercontent.com 通配）
 */
export function isValidGithubReleaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_GITHUB_RELEASE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface SafeFetchOptions {
  maxRedirects?: number;
  validateUrl?: (url: string) => boolean;
  fetchFn?: typeof fetch;
}

/**
 * 使用 Electron.net.request 构造支持手动拦截 3xx 重定向的 Fetch 适配器
 * （Electron.net.fetch 在 redirect: 'manual' 下遇到 302 会直接抛出 Redirect was cancelled，
 *  而 Electron.net.request 原生支持 'redirect' 事件与 Chromium 系统代理隧道）
 */
async function electronNetRequestFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (init.signal?.aborted) {
      return reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    }

    const req = Electron.net.request({
      url,
      method: (init.method || 'GET').toUpperCase(),
      redirect: 'manual',
    });

    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        req.setHeader(key, value);
      });
    }

    let settled = false;
    const onAbort = () => {
      if (!settled) {
        settled = true;
        try {
          req.abort();
        } catch {
          // ignore
        }
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      }
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanupSignal = () => {
      init.signal?.removeEventListener('abort', onAbort);
    };

    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const headers = new Headers();
      for (const [k, v] of Object.entries(responseHeaders || {})) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (typeof v === 'string') headers.set(k, v);
      }
      if (!headers.has('location') && redirectUrl) {
        headers.set('location', redirectUrl);
      }
      try {
        req.abort();
      } catch {
        // ignore
      }
      resolve(new Response(null, { status: statusCode, headers }));
    });

    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (typeof v === 'string') headers.set(k, v);
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          res.on('data', (chunk: Buffer) => {
            controller.enqueue(new Uint8Array(chunk));
          });
          res.on('end', () => {
            cleanupSignal();
            controller.close();
          });
          res.on('error', (err: Error) => {
            cleanupSignal();
            controller.error(err);
          });
        },
        cancel() {
          cleanupSignal();
          try {
            req.abort();
          } catch {
            // ignore
          }
        },
      });
      resolve(
        new Response(stream, {
          status: res.statusCode,
          statusText: res.statusMessage,
          headers,
        })
      );
    });

    req.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    });

    req.end();
  });
}

/**
 * 禁止自动盲跟随 3xx：逐跳手动校验重定向目标域名，防止开放重定向/域名绕过
 */
export async function fetchWithSafeRedirects(
  initialUrl: string,
  init: RequestInit = {},
  options?: SafeFetchOptions
): Promise<Response> {
  const maxRedirects = options?.maxRedirects ?? 6;
  const validateUrl = options?.validateUrl ?? isValidGithubReleaseUrl;
  const fetchFn =
    options?.fetchFn ??
    (typeof Electron.net?.request === 'function' ? electronNetRequestFetch : globalThis.fetch);

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!validateUrl(currentUrl)) {
      throw new Error(`不安全的更新请求地址，已拦截非官方白名单域名: ${currentUrl}`);
    }

    const res = await fetchFn(currentUrl, {
      ...init,
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`更新服务器返回重定向 (${res.status}) 但缺少 Location 响应头`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (!validateUrl(nextUrl)) {
        throw new Error(`安全拦截: 重定向目标域名不在官方白名单内 (${nextUrl})`);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (res.url && !validateUrl(res.url)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`安全拦截: 最终响应地址不在官方白名单内 (${res.url})`);
    }
    return res;
  }

  throw new Error('更新请求重定向次数过多');
}

/**
 * 从文本 (Release Body 或校验文件) 中提取预期 SHA256 散列值
 */
export function extractSha256FromText(text: string, assetName?: string): string | undefined {
  if (!text) return undefined;

  // 1. 若指定文件名，优先匹配校验和列表格式: "<hash>  filename" 或 "<hash> *filename"
  if (assetName) {
    const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fileRegex = new RegExp(`([a-fA-F0-9]{64})\\s+[*]?${escaped}`, 'i');
    const match = text.match(fileRegex);
    if (match) return match[1].toLowerCase();
  }

  // 2. 匹配键值对形式，例如 "SHA256: <hash>" 或 "sha-256 = <hash>"
  const kvMatch = text.match(/sha-?256\s*[:=]\s*([a-fA-F0-9]{64})/i);
  if (kvMatch) return kvMatch[1].toLowerCase();

  // 3. 匹配独立的 64 位十六进制行
  const lineMatch = text.match(/^[a-fA-F0-9]{64}$/m);
  if (lineMatch) return lineMatch[0].toLowerCase();

  return undefined;
}

export const DEFAULT_AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const DEFAULT_AUTO_CHECK_RETRY_DELAYS_MS = [15_000, 60_000];

interface PendingUpdateMeta {
  version: string;
  filePath: string;
  expectedSha256: string;
  actualSha256: string;
  updateInfo: UpdateInfo;
  downloadedAt: number;
}

export class UpdateService {
  private abortController: AbortController | null = null;
  private isDownloading = false;
  private downloadTaskSeq = 0;
  private activeDownloadTaskId = 0;
  private isAutoChecking = false;
  private downloadedFilePath: string | null = null;
  private downloadedFileVerified = false;
  private downloadedVersion: string | null = null;
  private downloadedSha256: string | null = null;
  private latestUpdateInfo: UpdateInfo | null = null;
  private currentState: UpdateDownloadProgress | null = null;
  private pendingMetaHydratedBaseDir: string | null = null;
  private autoCheckTimer: NodeJS.Timeout | null = null;
  private autoCheckRetryTimer: NodeJS.Timeout | null = null;
  private autoCheckPeriodicTimer: NodeJS.Timeout | null = null;
  private autoCheckWindow: Electron.BrowserWindow | null = null;
  private autoCheckActive = false;
  private autoRetryCount = 0;
  private beforeQuitCallback?: (() => Promise<void> | void) | null = null;

  public setBeforeQuitCallback(cb: () => Promise<void> | void): void {
    this.beforeQuitCallback = cb;
  }

  /**
   * 语义化版本比对
   * 返回 > 0: v1 > v2 (有新版本)
   * 返回 0: v1 == v2 (版本一致)
   * 返回 < 0: v1 < v2
   */
  public compareVersions(v1: string, v2: string): number {
    const clean1 = (v1 || '').replace(/^[vV]/, '').trim();
    const clean2 = (v2 || '').replace(/^[vV]/, '').trim();

    if (!clean1 && !clean2) return 0;
    if (!clean1) return -1;
    if (!clean2) return 1;

    // 分离预发布标签 (如 1.0.0-beta.1)
    const [main1, pre1] = clean1.split('-');
    const [main2, pre2] = clean2.split('-');

    const parts1 = main1.split('.').map((p) => parseInt(p, 10) || 0);
    const parts2 = main2.split('.').map((p) => parseInt(p, 10) || 0);

    const maxLength = Math.max(parts1.length, parts2.length, 3);
    for (let i = 0; i < maxLength; i++) {
      const p1 = parts1[i] ?? 0;
      const p2 = parts2[i] ?? 0;
      if (p1 > p2) return 1;
      if (p1 < p2) return -1;
    }

    // 主版本号完全一致时，无预发布标识大于有预发布标识 (如 1.0.0 > 1.0.0-rc1)
    if (!pre1 && pre2) return 1;
    if (pre1 && !pre2) return -1;
    if (pre1 && pre2) {
      return pre1.localeCompare(pre2);
    }

    return 0;
  }

  /**
   * 获取当前应用版本号
   */
  public getCurrentVersion(): string {
    if (Electron.app?.getVersion) {
      return Electron.app.getVersion();
    }
    return '0.1.0';
  }

  private getPendingUpdateMetaPath(): string | null {
    const baseDir = storageManager.getBaseDir?.();
    if (!baseDir) return null;
    return path.join(baseDir, 'pending-update.json');
  }

  private persistPendingUpdateMeta(): void {
    const metaPath = this.getPendingUpdateMetaPath();
    if (
      !metaPath ||
      !this.downloadedFileVerified ||
      !this.downloadedFilePath ||
      !this.downloadedVersion ||
      !this.downloadedSha256 ||
      !this.latestUpdateInfo?.expectedSha256
    ) {
      return;
    }
    try {
      const meta: PendingUpdateMeta = {
        version: this.downloadedVersion,
        filePath: this.downloadedFilePath,
        expectedSha256: this.latestUpdateInfo.expectedSha256.trim().toLowerCase(),
        actualSha256: this.downloadedSha256.trim().toLowerCase(),
        updateInfo: {
          ...this.latestUpdateInfo,
          latestVersion: this.downloadedVersion,
          actualSha256: this.downloadedSha256.trim().toLowerCase(),
        },
        downloadedAt: Date.now(),
      };
      const tmpPath = `${metaPath}.tmp_${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
      fs.renameSync(tmpPath, metaPath);
      this.pendingMetaHydratedBaseDir = storageManager.getBaseDir?.() || null;
    } catch (err: any) {
      console.warn('[UpdateService] 持久化待安装更新元数据失败:', err?.message || err);
    }
  }

  private clearPendingUpdateMeta(removeFile = false): void {
    const metaPath = this.getPendingUpdateMetaPath();
    if (removeFile && this.downloadedFilePath && fs.existsSync(this.downloadedFilePath)) {
      try {
        fs.unlinkSync(this.downloadedFilePath);
      } catch {
        // ignore
      }
    }
    if (metaPath && fs.existsSync(metaPath)) {
      try {
        fs.unlinkSync(metaPath);
      } catch {
        // ignore
      }
    }
  }

  /**
   * 尝试从磁盘恢复上次会话已下载并通过校验、但用户选择“稍后安装”的更新包（Fail-Closed 强校验 SHA-256）
   */
  private hydratePendingUpdateFromDisk(): void {
    const baseDir = storageManager.getBaseDir?.() || '';
    if (!baseDir) return;
    if (this.pendingMetaHydratedBaseDir === baseDir) return;
    this.pendingMetaHydratedBaseDir = baseDir;

    if (this.downloadedFileVerified && this.downloadedFilePath && fs.existsSync(this.downloadedFilePath)) {
      return;
    }

    const metaPath = path.join(baseDir, 'pending-update.json');
    if (!fs.existsSync(metaPath)) return;

    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      const meta = JSON.parse(raw) as Partial<PendingUpdateMeta>;
      if (
        !meta ||
        typeof meta.version !== 'string' ||
        typeof meta.filePath !== 'string' ||
        typeof meta.expectedSha256 !== 'string' ||
        typeof meta.actualSha256 !== 'string'
      ) {
        this.clearPendingUpdateMeta(false);
        return;
      }

      const currentVer = this.getCurrentVersion();
      // 若当前已升级到 >= 该版本，说明更新已完成，自动清理残留元数据与旧安装包
      if (this.compareVersions(meta.version, currentVer) <= 0) {
        try {
          if (fs.existsSync(meta.filePath)) fs.unlinkSync(meta.filePath);
        } catch {
          // ignore
        }
        this.clearPendingUpdateMeta(false);
        return;
      }

      const expected = meta.expectedSha256.trim().toLowerCase();
      const recorded = meta.actualSha256.trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expected) || expected !== recorded || !fs.existsSync(meta.filePath)) {
        this.clearPendingUpdateMeta(false);
        return;
      }

      // 恢复前执行真实 SHA-256 分块校验，严防临时目录文件被替换或损坏，同时避免整包读入内存
      const actual = computeFileSha256SyncChunked(meta.filePath);
      if (actual !== expected) {
        this.clearPendingUpdateMeta(false);
        return;
      }

      const restoredInfo: UpdateInfo = {
        ...(meta.updateInfo || { hasUpdate: true, currentVersion: currentVer }),
        hasUpdate: true,
        currentVersion: currentVer,
        latestVersion: meta.version,
        expectedSha256: expected,
        actualSha256: actual,
      };
      const fileSize = fs.statSync(meta.filePath).size;

      this.downloadedFilePath = meta.filePath;
      this.downloadedFileVerified = true;
      this.downloadedVersion = meta.version;
      this.downloadedSha256 = actual;
      this.latestUpdateInfo = restoredInfo;
      this.currentState = {
        status: 'downloaded',
        percent: 100,
        transferred: fileSize,
        total: fileSize,
        speed: 0,
        savePath: meta.filePath,
        updateInfo: restoredInfo,
      };
    } catch {
      this.clearPendingUpdateMeta(false);
    }
  }

  /**
   * 获取当前已下载且通过安全验证的安装包路径
   */
  public getDownloadedFilePath(): string | null {
    this.hydratePendingUpdateFromDisk();
    if (this.downloadedFileVerified && this.downloadedFilePath && fs.existsSync(this.downloadedFilePath)) {
      return this.downloadedFilePath;
    }
    return null;
  }

  /**
   * 获取当前更新状态快照（供设置页/主界面挂载或切换 Tab 时同步，避免“稍后安装”后状态丢失）
   */
  public getState(): UpdateDownloadProgress | null {
    this.hydratePendingUpdateFromDisk();
    if (this.isDownloading && this.currentState?.status === 'downloading') {
      return this.currentState;
    }
    const readyPath = this.getDownloadedFilePath();
    if (readyPath && this.downloadedVersion) {
      const info: UpdateInfo = this.latestUpdateInfo
        ? {
            ...this.latestUpdateInfo,
            hasUpdate: true,
            latestVersion: this.latestUpdateInfo.latestVersion || this.downloadedVersion,
            actualSha256: this.downloadedSha256 || this.latestUpdateInfo.actualSha256,
          }
        : {
            hasUpdate: true,
            currentVersion: this.getCurrentVersion(),
            latestVersion: this.downloadedVersion,
            actualSha256: this.downloadedSha256 || undefined,
          };
      const size = fs.existsSync(readyPath) ? fs.statSync(readyPath).size : 0;
      return {
        status: 'downloaded',
        percent: 100,
        transferred: size,
        total: size,
        speed: 0,
        savePath: readyPath,
        updateInfo: info,
      };
    }
    return this.currentState;
  }

  /**
   * 检查软件更新 (默认仅匹配正式版，可通过 allowPrerelease / includePrerelease 开启预发布版)
   */
  public async checkUpdate(options?: {
    repo?: string;
    mockUpdate?: boolean;
    mockVersion?: string;
    mockSha256?: string;
    includePrerelease?: boolean;
    fetchFn?: typeof fetch;
    validateUrl?: (url: string) => boolean;
  }): Promise<UpdateInfo> {
    const currentVer = this.getCurrentVersion();
    this.hydratePendingUpdateFromDisk();
    const settings = storageManager.getSettings();
    const rawRepo = options?.repo || settings?.githubRepo || 'hu-1029/NexLink';
    const repo = rawRepo.trim();

    // 记录本次检查时间戳
    try {
      storageManager.saveSettings({ lastCheckUpdateAt: Date.now() });
    } catch (_err) {
      void _err;
    }

    // 单元测试或本地模拟分支
    if (options?.mockUpdate) {
      const mockVer = options.mockVersion || '0.2.0';
      const hasUpdate = this.compareVersions(mockVer, currentVer) > 0;
      const mockInfo: UpdateInfo = {
        hasUpdate,
        currentVersion: currentVer,
        latestVersion: mockVer,
        releaseName: `NexLink v${mockVer} 体验版发布`,
        releaseDate: new Date().toISOString().split('T')[0],
        releaseNotes: [
          '### NexLink 新版特性速览',
          '- 🚀 新增：一键检查更新与自动后台静默升级服务',
          '- ⚡ 优化：UWP 回环免流极速保存与一键隔离策略',
          '- 🛡️ 加固：Mihomo 核心运行配置原子校验与崩溃保护',
        ].join('\n'),
        downloadUrl: `https://github.com/${repo}/releases/download/v${mockVer}/NexLink-Setup-${mockVer}.exe`,
        assetName: `NexLink-Setup-${mockVer}.exe`,
        assetSize: 45 * 1024 * 1024,
        expectedSha256: options.mockSha256 || undefined,
        htmlUrl: `https://github.com/${repo}/releases/tag/v${mockVer}`,
      };
      this.latestUpdateInfo = mockInfo;
      return mockInfo;
    }

    // 强校验 GitHub 仓库命名合法性 (必须为 owner/repo)
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      throw new Error(`非法的 GitHub 仓库全称格式: ${repo}`);
    }

    // 请求版本列表 (per_page=10)，按用户配置决定是否包含预发布版 (Pre-release)
    const allowPrerelease = Boolean(
      options?.includePrerelease ?? (settings as { allowPrerelease?: boolean })?.allowPrerelease
    );
    const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=10`;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 9000);

      const response = await fetchWithSafeRedirects(
        apiUrl,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'NexLink-Desktop-Client',
            Accept: 'application/vnd.github.v3+json',
          },
          signal: controller.signal,
        },
        { fetchFn: options?.fetchFn, validateUrl: options?.validateUrl }
      );

      clearTimeout(timeoutId);

      // 404 说明仓库暂未发布 Release
      if (response.status === 404) {
        const notFoundInfo: UpdateInfo = {
          hasUpdate: false,
          currentVersion: currentVer,
          latestVersion: currentVer,
          releaseNotes: '当前已是最新版本，暂无新版本发布。',
          htmlUrl: `https://github.com/${repo}/releases`,
        };
        this.latestUpdateInfo = notFoundInfo;
        return notFoundInfo;
      }

      if (!response.ok) {
        throw new Error(`GitHub API 响应异常: HTTP ${response.status} ${response.statusText}`);
      }

      const rawData = await response.json();
      const releaseList = (Array.isArray(rawData) ? rawData : [rawData]) as any[];

      // 过滤草稿 (draft)，并在未开启预发布通道时过滤掉 pre-release
      const validReleases = releaseList.filter(
        (r) => !r.draft && (allowPrerelease || !r.prerelease)
      );

      if (validReleases.length === 0) {
        const notFoundInfo: UpdateInfo = {
          hasUpdate: false,
          currentVersion: currentVer,
          latestVersion: currentVer,
          releaseNotes: '当前已是最新版本，暂无新版本发布。',
          htmlUrl: `https://github.com/${repo}/releases`,
        };
        this.latestUpdateInfo = notFoundInfo;
        return notFoundInfo;
      }

      // 寻找版本号最高且大于当前版本的 release
      let bestRelease: any = null;
      let highestVer = currentVer;

      for (const rel of validReleases) {
        const tag = String(rel.tag_name || rel.name || '').trim();
        const ver = tag.replace(/^[vV]/, '');
        if (this.compareVersions(ver, highestVer) > 0) {
          highestVer = ver;
          bestRelease = rel;
        }
      }

      const hasUpdate = Boolean(bestRelease);
      const targetRelease = bestRelease || validReleases[0];
      const remoteTag = String(targetRelease.tag_name || targetRelease.name || '').trim();
      const latestVer = remoteTag.replace(/^[vV]/, '');

      // 依据当前运行形态（便携版 vs 标准安装版）智能匹配对应的安装包资产
      const assets = Array.isArray(targetRelease.assets) ? targetRelease.assets : [];
      const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
      const exeAssets = assets.filter(
        (a: any) => typeof a?.name === 'string' && a.name.toLowerCase().endsWith('.exe')
      );
      const isPortableName = (n: string) => {
        const lower = n.toLowerCase();
        return lower.includes('portable') || n.includes('便携');
      };
      const isSetupName = (n: string) => {
        const lower = n.toLowerCase();
        return lower.includes('setup') || n.includes('安装');
      };
      const exeAsset = isPortable
        ? exeAssets.find((a: any) => isPortableName(a.name)) ||
          exeAssets.find((a: any) => !isSetupName(a.name))
        : exeAssets.find((a: any) => isSetupName(a.name) && !isPortableName(a.name)) ||
          exeAssets.find((a: any) => !isPortableName(a.name));

      const assetName = exeAsset?.name || '';

      // 提取预期的 SHA256 完整性哈希（优先 GitHub asset.digest，其次 Release 正文与校验文件）
      let expectedSha256: string | undefined;
      if (typeof exeAsset?.digest === 'string' && /^sha256:[a-fA-F0-9]{64}$/i.test(exeAsset.digest.trim())) {
        expectedSha256 = exeAsset.digest.trim().slice(7).toLowerCase();
      }
      if (!expectedSha256) {
        expectedSha256 = extractSha256FromText(targetRelease.body || '', assetName);
      }

      // 若 body 中未声明，尝试检查 assets 中是否存在 .sha256 文件 (Fail-Closed: 拉取失败绝不静默放行)
      let shaAssetFetchFailed = false;
      const validateFn = options?.validateUrl ?? isValidGithubReleaseUrl;
      if (!expectedSha256) {
        const shaAsset = assets.find(
          (a: any) =>
            typeof a.name === 'string' &&
            (a.name.toLowerCase().endsWith('.sha256') ||
              a.name.toLowerCase().endsWith('.sha256.txt') ||
              a.name.toLowerCase() === 'shasums256.txt')
        );
        if (shaAsset?.browser_download_url && validateFn(shaAsset.browser_download_url)) {
          const shaAbortController = new AbortController();
          const shaTimer = setTimeout(() => shaAbortController.abort(), 10_000);
          try {
            const shaRes = await fetchWithSafeRedirects(
              shaAsset.browser_download_url,
              {
                headers: { 'User-Agent': 'NexLink-Desktop-Client' },
                signal: shaAbortController.signal,
              },
              { fetchFn: options?.fetchFn, validateUrl: options?.validateUrl }
            );
            if (shaRes.ok) {
              const shaLen = Number(shaRes.headers.get('content-length') || 0);
              if (shaLen > 1024 * 1024) {
                throw new Error('校验文件体积超出安全上限');
              }
              const shaContent = await shaRes.text();
              if (Buffer.byteLength(shaContent, 'utf8') > 1024 * 1024) {
                throw new Error('校验文件体积超出安全上限');
              }
              expectedSha256 = extractSha256FromText(shaContent, assetName);
            } else {
              shaAssetFetchFailed = true;
            }
          } catch (_err) {
            void _err;
            shaAssetFetchFailed = true;
          } finally {
            clearTimeout(shaTimer);
          }
        }
      }

      const htmlUrl = targetRelease.html_url || `https://github.com/${repo}/releases`;
      let failClosedError: string | undefined;
      if (hasUpdate) {
        if (!exeAsset?.browser_download_url) {
          failClosedError = `发现新版本 v${latestVer}，暂未找到适配当前形态的安装包，请点击前往 GitHub Release 页面手动查看`;
        } else if (!expectedSha256) {
          failClosedError = shaAssetFetchFailed
            ? `发现新版本 v${latestVer}，但拉取 SHA-256 校验文件失败，已中止更新；请重试或点击前往 GitHub Release 页面手动查看`
            : `发现新版本 v${latestVer}，但未提供官方 SHA-256 校验值，出于安全策略已禁止自动下载，请点击前往 GitHub Release 页面手动查看`;
        }
      }

      const updateInfo: UpdateInfo = {
        hasUpdate,
        currentVersion: currentVer,
        latestVersion: latestVer,
        releaseName: targetRelease.name || `NexLink ${remoteTag}`,
        releaseDate: targetRelease.published_at ? targetRelease.published_at.split('T')[0] : undefined,
        releaseNotes: targetRelease.body || '无详细更新说明。',
        downloadUrl: failClosedError ? undefined : exeAsset?.browser_download_url || undefined,
        assetName,
        assetSize: exeAsset?.size || 0,
        expectedSha256,
        htmlUrl,
        isPrerelease: Boolean(targetRelease.prerelease),
        ...(failClosedError ? { error: failClosedError } : {}),
      };

      // 若本次检查到的最新版本与已下载并校验通过的本地安装包版本一致，保留 actualSha256 校验记录，避免覆盖导致后续安装校验失败
      const existingReadyPath = this.getDownloadedFilePath();
      const matchesDownloaded =
        Boolean(existingReadyPath) &&
        Boolean(hasUpdate) &&
        Boolean(this.downloadedVersion) &&
        this.downloadedVersion === latestVer &&
        Boolean(this.downloadedSha256) &&
        (!expectedSha256 || expectedSha256 === this.downloadedSha256);

      if (matchesDownloaded && this.downloadedSha256) {
        updateInfo.actualSha256 = this.downloadedSha256;
      }

      this.latestUpdateInfo = updateInfo;

      if (matchesDownloaded && existingReadyPath) {
        const size = fs.statSync(existingReadyPath).size;
        this.currentState = {
          status: 'downloaded',
          percent: 100,
          transferred: size,
          total: size,
          speed: 0,
          savePath: existingReadyPath,
          updateInfo,
        };
      } else if (!hasUpdate && !failClosedError) {
        if (this.downloadedFileVerified) {
          this.downloadedFileVerified = false;
          this.downloadedFilePath = null;
          this.downloadedVersion = null;
          this.downloadedSha256 = null;
          this.clearPendingUpdateMeta(false);
        }
        this.currentState = {
          status: 'not-available',
          updateInfo,
        };
      } else if (failClosedError) {
        this.currentState = {
          status: 'error',
          error: failClosedError,
          updateInfo,
        };
      } else {
        this.currentState = {
          status: 'available',
          updateInfo,
        };
      }
      return updateInfo;
    } catch (err: any) {
      console.warn('[UpdateService] 检查更新遇到网络或 API 限制:', err.message);
      const errorInfo: UpdateInfo = {
        hasUpdate: false,
        currentVersion: currentVer,
        error: err.name === 'AbortError' ? '连接更新服务器超时，请检查网络设置' : (err.message || '网络连接异常'),
        htmlUrl: `https://github.com/${repo}/releases`,
      };
      // 若已有本地校验通过的已下载安装包，网络异常时不得覆盖抹掉已就绪安装包信息
      if (!this.getDownloadedFilePath()) {
        this.latestUpdateInfo = errorInfo;
        this.currentState = {
          status: 'error',
          error: errorInfo.error,
          updateInfo: errorInfo,
        };
      }
      return errorInfo;
    }
  }

  /**
   * 下载更新包，包含官方域名白名单拦截、流式进度回调与 SHA256 完整性校验
   */
  public async downloadUpdate(
    downloadUrl?: string,
    onProgress?: (progress: UpdateDownloadProgress) => void,
    downloadOptions?: {
      fetchFn?: typeof fetch;
      validateUrl?: (url: string) => boolean;
      maxBytes?: number;
      stallTimeoutMs?: number;
    }
  ): Promise<{ success: boolean; filePath?: string; actualSha256?: string; error?: string }> {
    // 安全防护：优先使用主进程 checkUpdate 校验并缓存的下载地址
    const targetUrl = this.latestUpdateInfo?.downloadUrl || downloadUrl;
    if (!targetUrl) {
      return { success: false, error: '未找到有效的更新下载链接' };
    }

    const validateUrl = downloadOptions?.validateUrl ?? isValidGithubReleaseUrl;
    // 强校验下载地址域名安全白名单，拒绝任何来自非官方 GitHub 域名的下载请求
    if (!validateUrl(targetUrl)) {
      return {
        success: false,
        error: `不安全的更新下载地址：仅允许来自 GitHub 官方安全域名的更新包 (${targetUrl})`,
      };
    }

    // Fail-Closed (P0-4)：必须具备有效的预期 SHA-256，严禁在无校验值时下载并放行安装包
    const expectedSha256 = this.latestUpdateInfo?.expectedSha256?.trim().toLowerCase();
    if (!expectedSha256 || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
      const missingHashErr =
        '未获取到官方 SHA-256 校验值，已拒绝下载并中止更新；请重试或前往 GitHub Release 页面手动查看';
      onProgress?.({
        status: 'error',
        error: missingHashErr,
        updateInfo: this.latestUpdateInfo || undefined,
      });
      return { success: false, error: missingHashErr };
    }

    // 若目标版本安装包已在本地下载且通过 SHA-256 完整性复核，直接复用，避免用户重复下载或误删已就绪安装包
    const existingReadyPath = this.getDownloadedFilePath();
    if (
      existingReadyPath &&
      this.downloadedSha256 === expectedSha256 &&
      this.downloadedVersion &&
      (!this.latestUpdateInfo?.latestVersion || this.downloadedVersion === this.latestUpdateInfo.latestVersion)
    ) {
      try {
        const verifiedSha = await computeFileSha256Stream(existingReadyPath);
        if (verifiedSha === expectedSha256) {
          if (this.latestUpdateInfo) {
            this.latestUpdateInfo.actualSha256 = verifiedSha;
          }
          const size = fs.statSync(existingReadyPath).size;
          const readyProgress: UpdateDownloadProgress = {
            status: 'downloaded',
            percent: 100,
            transferred: size,
            total: size,
            speed: 0,
            savePath: existingReadyPath,
            updateInfo: this.latestUpdateInfo || undefined,
          };
          this.currentState = readyProgress;
          this.persistPendingUpdateMeta();
          onProgress?.(readyProgress);
          return { success: true, filePath: existingReadyPath, actualSha256: verifiedSha };
        }
      } catch {
        // 复核异常则走正常重新下载流程
      }
    }

    if (this.isDownloading) {
      return { success: false, error: '已有更新正在下载中，请勿重复操作' };
    }

    const myTaskId = ++this.downloadTaskSeq;
    this.activeDownloadTaskId = myTaskId;
    const isCurrentTask = () => this.activeDownloadTaskId === myTaskId;

    const taskAbortController = new AbortController();
    this.isDownloading = true;
    this.downloadedFileVerified = false;
    this.downloadedVersion = null;
    this.downloadedSha256 = null;
    this.abortController = taskAbortController;

    const emitProgress = (progress: UpdateDownloadProgress) => {
      if (!isCurrentTask()) return;
      this.currentState = progress;
      onProgress?.(progress);
    };

    const maxBytes = downloadOptions?.maxBytes ?? 300 * 1024 * 1024; // 300MB 安装包安全上限
    const stallTimeoutMs = downloadOptions?.stallTimeoutMs ?? 30_000;
    const tempDir = Electron.app?.getPath ? Electron.app.getPath('temp') : os.tmpdir();
    const rawFileName =
      this.latestUpdateInfo?.assetName || `NexLink-Update-${Date.now()}.exe`;
    const safeFileName = path.basename(rawFileName).replace(/[^a-zA-Z0-9._-]/g, '_') || `NexLink-Update-${Date.now()}.exe`;
    const tempFilePath = path.join(tempDir, safeFileName);
    const partFilePath = `${tempFilePath}.part.${myTaskId}`;

    let fileStream: fs.WriteStream | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimedOut = false;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const closeAndRemovePartFile = async () => {
      const stream = fileStream;
      fileStream = null;
      if (stream && !stream.closed && !stream.destroyed) {
        await new Promise<void>((resolve) => {
          stream.once('close', () => resolve());
          stream.destroy();
          setTimeout(resolve, 200);
        });
      }
      try {
        if (fs.existsSync(partFilePath)) fs.unlinkSync(partFilePath);
      } catch (_e) {
        void _e;
      }
    };

    try {
      emitProgress({
        status: 'downloading',
        percent: 0,
        transferred: 0,
        total: this.latestUpdateInfo?.assetSize || 0,
        speed: 0,
        updateInfo: this.latestUpdateInfo || undefined,
      });

      const response = await fetchWithSafeRedirects(
        targetUrl,
        {
          headers: {
            'User-Agent': 'NexLink-Desktop-Client',
          },
          signal: taskAbortController.signal,
        },
        { fetchFn: downloadOptions?.fetchFn, validateUrl }
      );

      if (!response.ok) {
        throw new Error(`下载更新文件失败: HTTP ${response.status} ${response.statusText}`);
      }

      const contentLength = Number(response.headers.get('content-length') || 0);
      if (contentLength > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`更新包体积 (${Math.round(contentLength / 1024 / 1024)}MB) 超过安全上限`);
      }

      const totalBytes = contentLength || this.latestUpdateInfo?.assetSize || 0;
      fileStream = fs.createWriteStream(partFilePath);
      const activeStream = fileStream;
      let streamError: Error | null = null;
      activeStream.on('error', (err) => {
        streamError = err;
      });
      const sha256Hash = crypto.createHash('sha256');

      if (!response.body) {
        throw new Error('响应未包含可读文件流');
      }

      const reader = response.body.getReader();
      let transferred = 0;
      let lastTime = Date.now();
      let lastTransferred = 0;
      let currentSpeed = 0;

      const readWithStallTimeout = async () => {
        if (taskAbortController.signal.aborted) {
          throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        }
        return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          clearStallTimer();
          let settled = false;

          const cleanup = () => {
            clearStallTimer();
            taskAbortController.signal.removeEventListener('abort', onAbort);
          };

          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reader.cancel().catch(() => {});
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          };

          taskAbortController.signal.addEventListener('abort', onAbort, { once: true });

          if (stallTimeoutMs > 0) {
            stallTimer = setTimeout(() => {
              if (settled) return;
              settled = true;
              stallTimedOut = true;
              cleanup();
              taskAbortController.abort();
              reader.cancel().catch(() => {});
              reject(new Error('下载连接空闲超时，请重试'));
            }, stallTimeoutMs);
          }

          reader.read().then(
            (res) => {
              cleanup();
              if (!settled) {
                settled = true;
                resolve(res);
              }
            },
            (err) => {
              cleanup();
              if (!settled) {
                settled = true;
                reject(err);
              }
            }
          );
        });
      };

      while (true) {
        const { done, value } = await readWithStallTimeout();
        if (done) break;
        if (!isCurrentTask() || taskAbortController.signal.aborted) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        }

        if (streamError) throw streamError;
        const buffer = Buffer.from(value);
        transferred += buffer.length;
        if (transferred > maxBytes) {
          await reader.cancel().catch(() => {});
          activeStream.destroy();
          throw new Error('更新包下载体积超过安全上限，已主动中止');
        }
        if (!activeStream.write(buffer)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              activeStream.removeListener('error', onErr);
              resolve();
            };
            const onErr = (err: Error) => {
              activeStream.removeListener('drain', onDrain);
              reject(err);
            };
            activeStream.once('drain', onDrain);
            activeStream.once('error', onErr);
          });
        }
        sha256Hash.update(buffer);

        const now = Date.now();
        if (now - lastTime >= 400) {
          const deltaBytes = transferred - lastTransferred;
          const deltaTime = (now - lastTime) / 1000;
          currentSpeed = Math.round(deltaBytes / deltaTime);
          lastTime = now;
          lastTransferred = transferred;

          const percent = totalBytes > 0 ? Math.min(100, Math.round((transferred / totalBytes) * 100)) : 0;
          emitProgress({
            status: 'downloading',
            percent,
            transferred,
            total: totalBytes,
            speed: currentSpeed,
            updateInfo: this.latestUpdateInfo || undefined,
          });
        }
      }

      clearStallTimer();

      await new Promise<void>((resolve, reject) => {
        activeStream.end(() => resolve());
        activeStream.once('error', reject);
      });
      fileStream = null;

      if (!isCurrentTask() || taskAbortController.signal.aborted) {
        await closeAndRemovePartFile();
        return { success: false, error: '用户已取消下载' };
      }

      // 计算下载所得文件的真实 SHA256 哈希并强制比对 expectedSha256 (Fail-Closed)
      const actualSha256 = sha256Hash.digest('hex').toLowerCase();
      if (actualSha256 !== expectedSha256) {
        await closeAndRemovePartFile();
        const hashMismatchError = `更新包完整性校验失败：文件 SHA256 散列值不匹配 (预期: ${expectedSha256.slice(0, 10)}..., 实际: ${actualSha256.slice(0, 10)}...)，文件可能已损坏或遭遇恶意篡改。`;
        if (isCurrentTask()) {
          this.downloadedFilePath = null;
          this.downloadedFileVerified = false;
          this.downloadedSha256 = null;
          this.isDownloading = false;
          this.activeDownloadTaskId = 0;
          emitProgress({
            status: 'error',
            error: hashMismatchError,
            updateInfo: this.latestUpdateInfo || undefined,
          });
        }
        return { success: false, error: hashMismatchError };
      }

      // 校验通过后，将 .part 临时文件原子重命名为最终目标文件（不破坏既有合法包）
      try {
        fs.renameSync(partFilePath, tempFilePath);
      } catch {
        if (fs.existsSync(tempFilePath)) {
          fs.unlinkSync(tempFilePath);
        }
        fs.renameSync(partFilePath, tempFilePath);
      }

      // 校验通过，锁定受信任的下载包路径并持久化元数据（确保重启或“稍后安装”后状态不丢失）
      this.downloadedFilePath = tempFilePath;
      this.downloadedFileVerified = true;
      this.downloadedVersion = this.latestUpdateInfo?.latestVersion || null;
      this.downloadedSha256 = actualSha256;
      this.isDownloading = false;
      this.activeDownloadTaskId = 0;

      if (this.latestUpdateInfo) {
        this.latestUpdateInfo.actualSha256 = actualSha256;
      }

      this.persistPendingUpdateMeta();

      const downloadedProgress: UpdateDownloadProgress = {
        status: 'downloaded',
        percent: 100,
        transferred,
        total: transferred,
        speed: 0,
        savePath: tempFilePath,
        updateInfo: this.latestUpdateInfo || undefined,
      };
      this.currentState = downloadedProgress;
      onProgress?.(downloadedProgress);

      return { success: true, filePath: tempFilePath, actualSha256 };
    } catch (err: any) {
      clearStallTimer();
      await closeAndRemovePartFile();

      const errorMsg = stallTimedOut
        ? '下载连接空闲超时，请重试'
        : err?.name === 'AbortError'
          ? '用户已取消下载'
          : (err?.message || '更新下载失败');

      const wasCurrentTask = isCurrentTask();
      const isLatestTask = myTaskId === this.downloadTaskSeq;
      if (wasCurrentTask) {
        this.isDownloading = false;
        this.activeDownloadTaskId = 0;
      }

      // 仅当本任务仍为最新一次下载（未被后续新任务取代）时才更新共享状态，避免滞后的旧任务抹掉新任务已下载完成的包
      if (wasCurrentTask || (isLatestTask && this.activeDownloadTaskId === 0)) {
        this.downloadedFileVerified = false;
        this.downloadedVersion = null;
        this.downloadedSha256 = null;

        const errProgress: UpdateDownloadProgress = {
          status: 'error',
          error: errorMsg,
          updateInfo: this.latestUpdateInfo || undefined,
        };
        this.currentState = errProgress;
        onProgress?.(errProgress);
      }

      return { success: false, error: errorMsg };
    } finally {
      clearStallTimer();
    }
  }

  /**
   * 取消当前下载
   */
  public cancelDownload(): boolean {
    if (this.abortController && this.isDownloading) {
      const controller = this.abortController;
      this.activeDownloadTaskId = 0;
      this.isDownloading = false;
      this.abortController = null;
      controller.abort();
      return true;
    }
    return false;
  }

  /**
   * 安装更新并安全退出程序
   * 严格仅执行主进程内部已通过完整性校验的下载包，拒绝执行任何外界任意路径
   * 先确认安装程序拉起成功，再停止核心并退出；启动失败时安全回滚且不退出
   */
  public async installUpdate(
    _filePathIgnored?: string
  ): Promise<{ success: boolean; error?: string }> {
    // 强制使用主进程验证通过的安装包路径，彻底阻断任何传入外部任意路径的提权利用
    const targetPath = this.getDownloadedFilePath();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { success: false, error: '更新安装包未找到或未通过完整性校验，请重新下载' };
    }

    try {
      // 安装前复核 SHA256 防范 %TEMP% TOCTOU 替换，同时强制预期哈希存在且一致 (Fail-Closed)
      const expectedSha256 = this.latestUpdateInfo?.expectedSha256?.trim().toLowerCase();
      const recordedSha256 = (this.downloadedSha256 || this.latestUpdateInfo?.actualSha256)?.trim().toLowerCase();
      if (!expectedSha256 || !recordedSha256 || expectedSha256 !== recordedSha256) {
        this.downloadedFileVerified = false;
        return { success: false, error: '安装包缺少有效 SHA-256 校验记录，已拒绝安装' };
      }
      const currentSha256 = await computeFileSha256Stream(targetPath);
      if (currentSha256 !== recordedSha256) {
        this.downloadedFileVerified = false;
        return { success: false, error: '安装包在启动前发生变化，完整性复核失败，请重新下载' };
      }
      console.log(`[UpdateService] 准备安全启动更新包: ${targetPath}`);

      if (process.platform === 'win32' && targetPath.toLowerCase().endsWith('.exe')) {
        // 便携版自更新：等待当前进程退出后，将已校验的新版 .exe 覆盖到原便携版位置并重新启动
        const portableExePath = process.env.PORTABLE_EXECUTABLE_FILE;
        if (portableExePath && fs.existsSync(portableExePath)) {
          if (this.beforeQuitCallback) {
            try { await this.beforeQuitCallback(); } catch { /* ignore */ }
          }
          const escSrc = targetPath.replace(/'/g, "''");
          const escDst = portableExePath.replace(/'/g, "''");
          const psReplace = [
            `$pidToWait = ${process.pid}`,
            `for ($i = 0; $i -lt 50; $i++) { if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 200 }`,
            `$copied = $false`,
            `for ($r = 0; $r -lt 4; $r++) { try { Copy-Item -LiteralPath '${escSrc}' -Destination '${escDst}' -Force; $copied = $true; break } catch { Start-Sleep -Milliseconds 350 } }`,
            `if ($copied) { Remove-Item -LiteralPath '${escSrc}' -Force -ErrorAction SilentlyContinue; Start-Process -FilePath '${escDst}' } else { Start-Process -FilePath '${escSrc}' }`,
          ].join('; ');
          const encoded = Buffer.from(psReplace, 'utf16le').toString('base64');
          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
          setTimeout(() => { Electron.app?.quit?.(); }, 300);
          return { success: true };
        }

        // 1. 以跳过向导、保留安装进度条页的模式拉起 Windows NSIS 安装程序（原位覆盖安装目录并在进度条完成后自动重开新版）
        const child = spawn(targetPath, ['--updated', '--force-run'], {
          detached: true,
          stdio: 'ignore',
        });

        // 2. 监听子进程启动状态，设置 1000ms 观察窗口，捕获 UAC 拒绝或杀毒软件拦截
        const launchSuccess = await new Promise<boolean>((resolve) => {
          let settled = false;

          child.once('error', (err) => {
            if (!settled) {
              settled = true;
              console.error('[UpdateService] 安装程序启动被拦截或失败:', err);
              resolve(false);
            }
          });

          setTimeout(() => {
            if (!settled) {
              settled = true;
              // 若未发生 error 且成功生成系统 PID，判定操作系统已成功拉起安装程序
              resolve(typeof child.pid === 'number' && child.pid > 0);
            }
          }, 1000);
        });

        // 3. 安装包启动失败时安全善后：保持 NexLink 主程序正常运行，不退出亦不关核心与代理
        if (!launchSuccess) {
          return {
            success: false,
            error: '安装程序启动失败或被系统安全机制取消（若弹出 Windows 账户控制请点击“是”允许运行），NexLink 已保持正常运行。',
          };
        }

        // 4. 确认安装程序已成功运行后，再清理托盘/看门狗并平滑停止核心与恢复系统代理
        if (this.beforeQuitCallback) {
          try { await this.beforeQuitCallback(); } catch { /* ignore */ }
        }

        try {
          const currentSettings = storageManager.getSettings();
          systemProxyManager.restoreProxySync(currentSettings?.mixedPort || 7890);
        } catch (_err) {
          void _err;
        }

        try {
          await mihomoManager.stop();
        } catch (_err) {
          void _err;
        }

        child.unref();

        // 5. 退出主程序，交由静默安装程序原地覆盖更新并自动重启新版
        if (Electron.app?.quit) {
          Electron.app.quit();
        }
        return { success: true };
      } else {
        // macOS / Linux 或非直接可执行文件，在文件夹中打开
        await Electron.shell.openPath(targetPath);
        return { success: true };
      }
    } catch (err: any) {
      console.error('[UpdateService] 启动安装程序发生异常:', err);
      return { success: false, error: err.message || '无法运行安装包' };
    }
  }

  /**
   * 打开外部链接 (严格校验 https / http 协议)
   */
  public async openUrl(url: string): Promise<boolean> {
    try {
      if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
        await Electron.shell.openExternal(url);
        return true;
      }
      return false;
    } catch (err) {
      console.warn('[UpdateService] 打开外部链接异常:', err);
      return false;
    }
  }

  /**
   * 执行单次后台自动检测与下载，支持网络失败自动重试与同版本防重复下载
   */
  public async runAutoCheckOnce(
    mainWindow: Electron.BrowserWindow,
    options?: {
      checkFn?: () => Promise<UpdateInfo>;
      downloadFn?: (
        downloadUrl: string,
        onProgress: (progress: UpdateDownloadProgress) => void
      ) => Promise<{ success: boolean; filePath?: string; actualSha256?: string; error?: string }>;
      retryDelaysMs?: number[];
      scheduleRetry?: boolean;
    }
  ): Promise<'disabled' | 'skipped' | 'up-to-date' | 'downloaded' | 'already-downloaded' | 'error'> {
    const settings = storageManager.getSettings();
    const isAutoUpdateEnabled = settings.autoUpdate !== false && settings.autoCheckUpdate !== false;
    if (!isAutoUpdateEnabled) {
      console.log('[UpdateService] 用户已关闭自动更新，跳过后台自动检测与下载');
      return 'disabled';
    }

    if (this.isAutoChecking || this.isDownloading) {
      return 'skipped';
    }

    const retryDelays = options?.retryDelaysMs ?? DEFAULT_AUTO_CHECK_RETRY_DELAYS_MS;
    const scheduleRetry = (reason: string) => {
      if (options?.scheduleRetry === false) return;
      if (!this.autoCheckActive && options?.scheduleRetry !== true) return;
      if (this.autoRetryCount >= retryDelays.length) return;
      const delay = retryDelays[this.autoRetryCount++];
      if (this.autoCheckRetryTimer) {
        clearTimeout(this.autoCheckRetryTimer);
      }
      console.log(`[UpdateService] ${reason}，将在 ${Math.round(delay / 1000)} 秒后自动重试检测更新`);
      this.autoCheckRetryTimer = setTimeout(() => {
        this.autoCheckRetryTimer = null;
        const targetWin = this.autoCheckWindow || mainWindow;
        if (targetWin && !targetWin.isDestroyed()) {
          void this.runAutoCheckOnce(targetWin, options);
        }
      }, delay);
      this.autoCheckRetryTimer.unref?.();
    };

    this.isAutoChecking = true;
    try {
      console.log('[UpdateService] 正在执行后台版本自检...');
      const info = await (options?.checkFn ? options.checkFn() : this.checkUpdate());

      if (mainWindow.isDestroyed()) {
        return 'skipped';
      }

      if (!info.hasUpdate) {
        if (info.error) {
          scheduleRetry(`检查更新异常 (${info.error})`);
          return 'error';
        }
        this.autoRetryCount = 0;
        return 'up-to-date';
      }

      this.autoRetryCount = 0;

      if (info.error || !info.downloadUrl || !info.expectedSha256) {
        mainWindow.webContents.send(IPC_CHANNELS.APP_UPDATE_STATUS, {
          status: 'error',
          error: info.error || '未获取到官方 SHA-256 校验值，已暂停自动更新',
          updateInfo: info,
        });
        return 'error';
      }

      // 若同版本安装包已在本次会话下载并通过校验，跳过重复下载与弹窗打扰
      if (
        this.getDownloadedFilePath() &&
        this.downloadedVersion &&
        info.latestVersion &&
        this.downloadedVersion === info.latestVersion
      ) {
        return 'already-downloaded';
      }

      console.log(`[UpdateService] 检测到新版本发布: v${info.latestVersion}，自动在后台静默下载安装包...`);
      mainWindow.webContents.send(IPC_CHANNELS.APP_UPDATE_STATUS, {
        status: 'available',
        updateInfo: info,
      });

      const sendProgress = (progress: UpdateDownloadProgress) => {
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.APP_UPDATE_STATUS, progress);
        }
      };

      const dlRes = options?.downloadFn
        ? await options.downloadFn(info.downloadUrl, sendProgress)
        : await this.downloadUpdate(info.downloadUrl, sendProgress);

      if (!dlRes.success) {
        scheduleRetry(`后台下载更新失败 (${dlRes.error || '未知错误'})`);
        return 'error';
      }

      if (info.latestVersion) {
        this.downloadedVersion = info.latestVersion;
      }
      return 'downloaded';
    } catch (err: any) {
      console.warn('[UpdateService] 后台自动更新流程提示:', err.message);
      scheduleRetry(`后台更新检测异常 (${err?.message || '未知错误'})`);
      return 'error';
    } finally {
      this.isAutoChecking = false;
    }
  }

  /**
   * 启动后台自动检测调度器（首次延迟自检 + 失败重试 + 后台定时周期巡检）
   */
  public startAutoCheck(
    mainWindow: Electron.BrowserWindow,
    delayMs = 1500,
    intervalMs = DEFAULT_AUTO_CHECK_INTERVAL_MS
  ): void {
    this.stopAutoCheck();
    this.autoCheckWindow = mainWindow;
    this.autoCheckActive = true;
    this.autoRetryCount = 0;

    const triggerScheduledCheck = () => {
      if (!this.autoCheckActive || !this.autoCheckWindow || this.autoCheckWindow.isDestroyed()) {
        this.stopAutoCheck();
        return;
      }
      if (this.autoCheckRetryTimer) {
        clearTimeout(this.autoCheckRetryTimer);
        this.autoCheckRetryTimer = null;
      }
      void this.runAutoCheckOnce(this.autoCheckWindow);
    };

    // 启动延时自检，避开核心与 UI 首屏渲染峰值
    this.autoCheckTimer = setTimeout(() => {
      this.autoCheckTimer = null;
      triggerScheduledCheck();
    }, delayMs);
    this.autoCheckTimer.unref?.();

    // 后台周期巡检，确保长期挂载托盘期间也能及时感知新版本发布
    if (intervalMs > 0) {
      this.autoCheckPeriodicTimer = setInterval(() => {
        triggerScheduledCheck();
      }, intervalMs);
      this.autoCheckPeriodicTimer.unref?.();
    }
  }

  /**
   * 停止调度器
   */
  public stopAutoCheck(): void {
    this.autoCheckActive = false;
    this.autoCheckWindow = null;
    this.autoRetryCount = 0;
    if (this.autoCheckTimer) {
      clearTimeout(this.autoCheckTimer);
      this.autoCheckTimer = null;
    }
    if (this.autoCheckRetryTimer) {
      clearTimeout(this.autoCheckRetryTimer);
      this.autoCheckRetryTimer = null;
    }
    if (this.autoCheckPeriodicTimer) {
      clearInterval(this.autoCheckPeriodicTimer);
      this.autoCheckPeriodicTimer = null;
    }
  }
}

export const updateService = new UpdateService();
