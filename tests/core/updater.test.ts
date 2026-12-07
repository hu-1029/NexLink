import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  UpdateService,
  fetchWithSafeRedirects,
  isValidGithubReleaseUrl,
  extractSha256FromText,
} from '../../src/main/services/updater';
import { DEFAULT_SETTINGS, StorageManager, storageManager } from '../../src/main/storage/store';

describe('软件版本检测与自动更新管理器测试 (Updater Tests)', () => {
  const updater = new UpdateService();

  test('1. 语义化版本比对 (compareVersions) 逻辑准确无误', () => {
    // 基础递增比对
    assert.ok(updater.compareVersions('0.2.0', '0.1.0') > 0, '0.2.0 应当大于 0.1.0');
    assert.ok(updater.compareVersions('1.0.0', '0.9.9') > 0, '1.0.0 应当大于 0.9.9');
    assert.ok(updater.compareVersions('0.1.1', '0.1.0') > 0, '0.1.1 应当大于 0.1.0');

    // 等价比对与带 v 前缀
    assert.strictEqual(updater.compareVersions('v0.1.0', '0.1.0'), 0, '带 v 前缀与无前缀应当等价');
    assert.strictEqual(updater.compareVersions('0.1.0', '0.1.0'), 0, '相同版本比对返回 0');
    assert.strictEqual(updater.compareVersions('v1.2.3', 'V1.2.3'), 0, '大小写 V 应当忽略');

    // 逆序比对
    assert.ok(updater.compareVersions('0.1.0', '0.2.0') < 0, '0.1.0 应当小于 0.2.0');
    assert.ok(updater.compareVersions('0.9.9', '1.0.0') < 0, '0.9.9 应当小于 1.0.0');

    // 预发布版本标签比对 (正式版大于预发布版)
    assert.ok(updater.compareVersions('0.2.0', '0.2.0-beta.1') > 0, '正式版 0.2.0 应当大于 0.2.0-beta.1');
    assert.ok(updater.compareVersions('0.2.0-beta.2', '0.2.0-beta.1') > 0, 'beta.2 应当大于 beta.1');
  });

  test('2. 模拟检查更新正确识别高版本与结构字段完整性', async () => {
    const res = await updater.checkUpdate({
      mockUpdate: true,
      mockVersion: '0.2.0',
    });

    assert.strictEqual(res.hasUpdate, true, '高版本应当返回 hasUpdate = true');
    assert.strictEqual(res.latestVersion, '0.2.0', '最新版本号必须正确映射');
    assert.ok(res.downloadUrl && res.downloadUrl.includes('.exe'), '必须包含 Windows 安装包下载 URL');
    assert.ok(res.releaseNotes && res.releaseNotes.length > 0, '必须包含更新日志说明');
    assert.ok(res.assetSize && res.assetSize > 0, '必须包含有效的文件大小估计');
  });

  test('3. 当前版本为最新时正确返回 hasUpdate = false', async () => {
    const current = updater.getCurrentVersion();
    const res = await updater.checkUpdate({
      mockUpdate: true,
      mockVersion: current,
    });

    assert.strictEqual(res.hasUpdate, false, '版本相同时应当返回 hasUpdate = false');
  });

  test('4. 异常与取消下载安全兜底，不抛出未捕获崩溃', async () => {
    // 未初始化下载时取消返回 false
    assert.strictEqual(updater.cancelDownload(), false, '未在下载时取消应安全返回 false');

    // 非法链接下载返回明确错误报告
    const dlRes = await updater.downloadUpdate('http://127.0.0.1:59999/invalid-update-test.exe');
    assert.strictEqual(dlRes.success, false, '非法或离线地址必须安全返回失败报告');
    assert.ok(typeof dlRes.error === 'string', '错误报告必须包含友好错误文本');
  });

  test('5. AppSettings 持久化正确保存 autoUpdate、autoCheckUpdate 与 lastCheckUpdateAt', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_update_store_'));
    const store = new StorageManager(tempDir);

    const initialSettings = store.getSettings();
    assert.strictEqual(initialSettings.autoUpdate, true, '默认自动更新必须为 true');
    assert.strictEqual(initialSettings.autoCheckUpdate, true, '默认自动检查更新必须为 true');

    const checkTimestamp = 1794138800000;
    store.saveSettings({
      autoUpdate: false,
      autoCheckUpdate: false,
      lastCheckUpdateAt: checkTimestamp,
    });

    const updatedSettings = store.getSettings();
    assert.strictEqual(updatedSettings.autoUpdate, false, 'autoUpdate 关闭后应正确持久化');
    assert.strictEqual(updatedSettings.autoCheckUpdate, false, 'autoCheckUpdate 关闭后应正确持久化');
    assert.strictEqual(updatedSettings.lastCheckUpdateAt, checkTimestamp, 'lastCheckUpdateAt 必须准确保存');

    // 清理临时目录
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('6. GitHub 下载地址安全白名单校验 (isValidGithubReleaseUrl)', () => {
    // 合法 GitHub 官方域名
    assert.strictEqual(
      isValidGithubReleaseUrl('https://github.com/NexLink-App/NexLink/releases/download/v0.2.0/NexLink.exe'),
      true,
      'github.com 主域名应当允许'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/NexLink.exe'),
      true,
      'objects.githubusercontent.com 应当允许'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://raw.githubusercontent.com/NexLink-App/NexLink/main/NexLink.exe'),
      true,
      'raw.githubusercontent.com 应当允许'
    );

    // 恶意与非官方/泛子域必须彻底拦截
    assert.strictEqual(
      isValidGithubReleaseUrl('https://release-assets.githubusercontent.com/github-production-release-asset/123/NexLink.exe'),
      true,
      'release-assets.githubusercontent.com 应当允许'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://gist.github.com/attacker/123/NexLink.exe'),
      false,
      'gist.github.com 非法子域必须拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://user-images.githubusercontent.com/123/NexLink.exe'),
      false,
      'user-images.githubusercontent.com 非法子域必须拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('http://github.com/NexLink.exe'),
      false,
      'HTTP 明文传输应拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://evil-github.com/NexLink.exe'),
      false,
      '钓鱼域名 evil-github.com 应拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('https://github.com.attacker.site/NexLink.exe'),
      false,
      '以 github 开头的攻击者二级域应拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl('file:///C:/Windows/System32/cmd.exe'),
      false,
      '本地 file 协议必须拦截'
    );
    assert.strictEqual(
      isValidGithubReleaseUrl(''),
      false,
      '空地址必须拦截'
    );
  });

  test('7. SHA256 完整性哈希提取逻辑准确性 (extractSha256FromText)', () => {
    const testHash = 'a1b2c3d4e5f67890123456789abcdef0123456789abcdef0123456789abcdef0';

    // 格式 1: sha256sum 输出格式 "<hash>  filename"
    const sumText = `${testHash}  NexLink-Setup-0.2.0.exe`;
    assert.strictEqual(extractSha256FromText(sumText, 'NexLink-Setup-0.2.0.exe'), testHash);

    // 格式 2: Release body 键值对格式 "SHA256: <hash>"
    const bodyText = `### Release v0.2.0\nSHA256: ${testHash}\nEnjoy!`;
    assert.strictEqual(extractSha256FromText(bodyText), testHash);

    // 格式 3: 纯哈希单行
    assert.strictEqual(extractSha256FromText(testHash), testHash);

    // 格式 4: 非法/不完整字符串安全返回 undefined
    assert.strictEqual(extractSha256FromText('not-a-hash'), undefined);
    assert.strictEqual(extractSha256FromText(''), undefined);
  });

  test('8. 安装接口安全隔离：拒绝执行外部任意传入路径', async () => {
    // 尚未下载通过完整性校验的文件时，传入外部路径必须被拒绝
    const res = await updater.installUpdate('C:\\Windows\\System32\\calc.exe');
    assert.strictEqual(res.success, false, '未通过完整性校验的文件必须拒绝安装');
    assert.ok(res.error?.includes('未找到或未通过完整性校验'), '应当返回安全拦截提示');
  });

  test('9. 语义化版本对预发布版 (Pre-release) 的准确识别与比对', () => {
    // 0.2.0 预发布版高于当前 0.1.0
    assert.ok(updater.compareVersions('0.2.0-beta.1', '0.1.0') > 0, '0.2.0-beta.1 应高于 0.1.0');
    assert.ok(updater.compareVersions('0.2.0-rc.2', '0.2.0-rc.1') > 0, 'rc.2 应高于 rc.1');
    assert.ok(updater.compareVersions('0.2.0', '0.2.0-rc.2') > 0, '正式版应高于候选版');
  });

  test('10. P0-4 & 3xx 防御：fetchWithSafeRedirects 拦截非白名单跳转并放行官方 CDN 跳转', async () => {
    // 1) 跳转到官方 objects.githubusercontent.com -> 放行
    const okRes = await fetchWithSafeRedirects(
      'https://github.com/hu-1029/NexLink/releases/download/v0.2.0/Windows-NexLink-Setup.exe',
      {},
      {
        fetchFn: (async (url: string) => {
          if (url.startsWith('https://github.com/')) {
            return new Response(null, {
              status: 302,
              headers: {
                location: 'https://objects.githubusercontent.com/github-production-release-asset-2e65be/abc/setup.exe',
              },
            });
          }
          return new Response('OK_PAYLOAD', { status: 200 });
        }) as unknown as typeof fetch,
      }
    );
    assert.strictEqual(okRes.status, 200);
    assert.strictEqual(await okRes.text(), 'OK_PAYLOAD');

    // 2) 302 跳转到恶意域名 -> 必须拦截
    await assert.rejects(
      () =>
        fetchWithSafeRedirects(
          'https://github.com/hu-1029/NexLink/releases/download/v0.2.0/Windows-NexLink-Setup.exe',
          {},
          {
            fetchFn: (async () =>
              new Response(null, {
                status: 302,
                headers: { location: 'https://evil-cdn.attacker.com/trojan.exe' },
              })) as unknown as typeof fetch,
          }
        ),
      /不在官方白名单内/
    );

    // 3) 302 降级跳转到 http:// -> 必须拦截
    await assert.rejects(
      () =>
        fetchWithSafeRedirects(
          'https://github.com/hu-1029/NexLink/releases/download/v0.2.0/Windows-NexLink-Setup.exe',
          {},
          {
            fetchFn: (async () =>
              new Response(null, {
                status: 302,
                headers: { location: 'http://github.com/downgraded.exe' },
              })) as unknown as typeof fetch,
          }
        ),
      /不在官方白名单内/
    );
  });

  test('11. P0-4 Fail-Closed 与 Pre-release 过滤：无 SHA-256 或拉取校验文件失败直接拒绝更新，默认过滤预发布版', async () => {
    const svc = new UpdateService();
    const releases = [
      {
        tag_name: 'v9.9.0-beta.1',
        name: 'v9.9.0-beta.1',
        draft: false,
        prerelease: true,
        html_url: 'https://github.com/hu-1029/NexLink/releases/tag/v9.9.0-beta.1',
        body: 'SHA256: ' + 'a'.repeat(64),
        assets: [
          {
            name: 'Windows-NexLink-Setup.exe',
            browser_download_url: 'https://github.com/hu-1029/NexLink/releases/download/v9.9.0-beta.1/Windows-NexLink-Setup.exe',
            size: 1024,
          },
        ],
      },
      {
        tag_name: 'v9.8.0',
        name: 'v9.8.0',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/hu-1029/NexLink/releases/tag/v9.8.0',
        body: 'No hash here',
        assets: [
          {
            name: 'Windows-NexLink-Setup.exe',
            browser_download_url: 'https://github.com/hu-1029/NexLink/releases/download/v9.8.0/Windows-NexLink-Setup.exe',
            size: 1024,
          },
          {
            name: 'Windows-NexLink-Setup.exe.sha256',
            browser_download_url: 'https://github.com/hu-1029/NexLink/releases/download/v9.8.0/Windows-NexLink-Setup.exe.sha256',
            size: 128,
          },
        ],
      },
    ];

    // 1) 默认跳过 prerelease (v9.9.0-beta.1)，选定 v9.8.0；且当 .sha256 拉取失败时，Fail-Closed 拦截并保留 htmlUrl 供手动查看
    const failChecksumInfo = await svc.checkUpdate({
      repo: 'hu-1029/NexLink',
      fetchFn: (async (url: string) => {
        if (url.includes('/releases?')) {
          return new Response(JSON.stringify(releases), { status: 200 });
        }
        return new Response('Server Error', { status: 500 });
      }) as unknown as typeof fetch,
    });
    assert.strictEqual(failChecksumInfo.latestVersion, '9.8.0', '默认不得选中 pre-release 版本');
    assert.strictEqual(failChecksumInfo.isPrerelease, false);
    assert.strictEqual(failChecksumInfo.downloadUrl, undefined, '校验文件拉取失败时必须清空 downloadUrl 阻止下载');
    assert.match(failChecksumInfo.error || '', /校验文件失败/);
    assert.strictEqual(failChecksumInfo.htmlUrl, 'https://github.com/hu-1029/NexLink/releases/tag/v9.8.0');

    // 直接调用 downloadUpdate（缺少 expectedSha256）同样必须 Fail-Closed 拒绝
    const dlBlocked = await svc.downloadUpdate(
      'https://github.com/hu-1029/NexLink/releases/download/v9.8.0/Windows-NexLink-Setup.exe'
    );
    assert.strictEqual(dlBlocked.success, false);
    assert.match(dlBlocked.error || '', /SHA-256/);

    // 2) 当包含有效 SHA-256 时，checkUpdate 正常返回 downloadUrl，且 downloadUpdate 校验体积上限与真实哈希
    const payload = Buffer.from('VALID_INSTALLER_BYTES');
    const validSha = crypto.createHash('sha256').update(payload).digest('hex');
    const okInfo = await svc.checkUpdate({
      repo: 'hu-1029/NexLink',
      fetchFn: (async (url: string) => {
        if (url.includes('/releases?')) {
          return new Response(
            JSON.stringify([
              {
                ...releases[1],
                assets: [
                  { ...releases[1].assets[0], digest: `sha256:${validSha}` },
                ],
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch,
    });
    assert.strictEqual(okInfo.error, undefined);
    assert.strictEqual(okInfo.expectedSha256, validSha);
    assert.ok(okInfo.downloadUrl);

    // 超出 maxBytes 上限必须被拦截
    const oversizeRes = await svc.downloadUpdate(undefined, undefined, {
      maxBytes: 4,
      fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
    });
    assert.strictEqual(oversizeRes.success, false);
    assert.match(oversizeRes.error || '', /安全上限/);

    // 哈希匹配时下载通过校验
    const dlOk = await svc.downloadUpdate(undefined, undefined, {
      fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
    });
    assert.strictEqual(dlOk.success, true);
    assert.strictEqual(dlOk.actualSha256, validSha);
    if (dlOk.filePath && fs.existsSync(dlOk.filePath)) {
      fs.unlinkSync(dlOk.filePath);
    }
  });

  test('12. Windows 应用内自动更新应传递 --updated --force-run（不传 /S）并在 installer.nsh 跳过向导直达安装进度条后自动重开新版', () => {
    const updaterSrc = fs.readFileSync(path.resolve('src/main/services/updater.ts'), 'utf8');
    const installFnIdx = updaterSrc.indexOf('public async installUpdate(');
    assert.ok(installFnIdx > 0);
    const endIdx = updaterSrc.indexOf('// macOS / Linux', installFnIdx);
    assert.ok(endIdx > installFnIdx);
    const winExeBranch = updaterSrc.slice(installFnIdx, endIdx);
    assert.ok(
      winExeBranch.includes("['--updated', '--force-run']"),
      'Windows 安装包更新必须传递 --updated --force-run（不带 /S，保留安装进度条窗口）'
    );
    assert.strictEqual(
      winExeBranch.includes("'/S'"),
      false,
      '不应传递 /S 静默隐藏全部界面，否则用户看不到安装进度条'
    );
    assert.strictEqual(
      winExeBranch.includes('shell?.openPath'),
      false,
      'Windows 安装包更新不应优先走无参 shell.openPath 触发首次安装向导'
    );

    const nshSrc = fs.readFileSync(path.resolve('build/installer.nsh'), 'utf8');
    assert.ok(nshSrc.includes('!macro customInstallMode'), '应通过 customInstallMode 在升级时跳过安装模式选择向导');
    assert.ok(nshSrc.includes('SetAutoClose true'), '升级进度条跑满后应自动推进');
    assert.ok(nshSrc.includes('!macro customFinishPage'), '应通过 customFinishPage 在自动升级完成进度条后自动重开新版');
  });

  test('13. 后台自动更新支持失败重试、同版本防重复下载与周期性巡检', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_autocheck_test_'));
    const origBaseDir = storageManager.getBaseDir();
    storageManager.initialize(tmpDir);
    storageManager.saveSettings({
      ...DEFAULT_SETTINGS,
      autoUpdate: true,
      autoCheckUpdate: true,
    });

    const svc = new UpdateService();
    const sentEvents: any[] = [];
    const mockWin = {
      isDestroyed: () => false,
      webContents: {
        send: (_ch: string, payload: any) => {
          sentEvents.push(payload);
        },
      },
    } as any;

    const payload = Buffer.from('AUTO_UPDATE_INSTALLER_PAYLOAD');
    const validSha = crypto.createHash('sha256').update(payload).digest('hex');

    try {
      // 1) 关闭自动更新时直接跳过
      storageManager.saveSettings({ autoUpdate: false, autoCheckUpdate: false });
      const disabledOutcome = await svc.runAutoCheckOnce(mockWin, {
        checkFn: async () => {
          throw new Error('should not be called');
        },
      });
      assert.strictEqual(disabledOutcome, 'disabled');

      // 2) 开启后首次检查因网络波动失败，自动在重试窗口后再次检查并完成静默下载
      storageManager.saveSettings({ autoUpdate: true, autoCheckUpdate: true });
      let checkCount = 0;
      const firstOutcome = await svc.runAutoCheckOnce(mockWin, {
        scheduleRetry: true,
        retryDelaysMs: [30],
        checkFn: async () => {
          checkCount++;
          if (checkCount === 1) {
            return {
              hasUpdate: false,
              currentVersion: '0.1.6',
              error: '连接更新服务器超时',
            };
          }
          const okInfo = {
            hasUpdate: true,
            currentVersion: '0.1.6',
            latestVersion: '0.2.0',
            downloadUrl: 'https://github.com/hu-1029/NexLink/releases/download/v0.2.0/Windows-NexLink-Setup.exe',
            assetName: 'Windows-NexLink-Setup.exe',
            assetSize: payload.length,
            expectedSha256: validSha,
          };
          (svc as any).latestUpdateInfo = okInfo;
          return okInfo;
        },
        downloadFn: async (url, onProgress) => {
          return await svc.downloadUpdate(url, onProgress, {
            fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
          });
        },
      });
      assert.strictEqual(firstOutcome, 'error');

      // 等待 30ms 重试触发并完成下载
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(checkCount, 2, '网络异常失败后必须自动触发延迟重试');
      assert.ok(
        sentEvents.some((e) => e.status === 'downloaded' && e.updateInfo?.latestVersion === '0.2.0'),
        '重试成功后必须触发 downloaded 弹窗事件'
      );

      // 3) 同一版本已在会话内下载校验完成时，后续周期巡检不得重复下载或重复弹窗
      sentEvents.length = 0;
      const dupOutcome = await svc.runAutoCheckOnce(mockWin, {
        checkFn: async () => ({
          hasUpdate: true,
          currentVersion: '0.1.6',
          latestVersion: '0.2.0',
          downloadUrl: 'https://github.com/hu-1029/NexLink/releases/download/v0.2.0/Windows-NexLink-Setup.exe',
          assetName: 'Windows-NexLink-Setup.exe',
          assetSize: payload.length,
          expectedSha256: validSha,
        }),
        downloadFn: async () => {
          throw new Error('不应重复下载同版本更新包');
        },
      });
      assert.strictEqual(dupOutcome, 'already-downloaded');
      assert.strictEqual(sentEvents.length, 0);

      // 4) startAutoCheck 必须支持定时周期调度，且 stopAutoCheck 可干净终止
      const svc2 = new UpdateService();
      let periodicRuns = 0;
      svc2.runAutoCheckOnce = async () => {
        periodicRuns++;
        return 'up-to-date';
      };
      svc2.startAutoCheck(mockWin, 15, 40);
      await new Promise((r) => setTimeout(r, 120));
      svc2.stopAutoCheck();
      const runsAtStop = periodicRuns;
      assert.ok(runsAtStop >= 2, `期望至少触发 2 次（首检 + 周期巡检），实际为 ${runsAtStop}`);
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(periodicRuns, runsAtStop, 'stopAutoCheck 后不得再继续触发巡检');
    } finally {
      svc.stopAutoCheck();
      const downloaded = svc.getDownloadedFilePath();
      if (downloaded && fs.existsSync(downloaded)) {
        fs.unlinkSync(downloaded);
      }
      if (origBaseDir) {
        storageManager.initialize(origBaseDir);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('14. 主进程应在内核就绪后再启动自动更新调度，并在开关重开时重新调度', () => {
    const mainSrc = fs.readFileSync(path.resolve('src/main/index.ts'), 'utf8');
    const mihomoStartIdx = mainSrc.indexOf('await mihomoManager.start(');
    const autoCheckIdx = mainSrc.indexOf('updateService.startAutoCheck(');
    assert.ok(mihomoStartIdx > 0 && autoCheckIdx > 0);
    assert.ok(
      autoCheckIdx > mihomoStartIdx,
      'updateService.startAutoCheck 应在 mihomoManager.start 完成后再启动，避免首检撞上代理未就绪'
    );

    const ipcSrc = fs.readFileSync(path.resolve('src/main/ipc/index.ts'), 'utf8');
    assert.ok(ipcSrc.includes('updateService.startAutoCheck('), '设置页开启自动更新时应立即重新启动调度');
    assert.ok(ipcSrc.includes('updateService.stopAutoCheck()'), '设置页关闭自动更新时应停止调度器');
  });

  test('15. 稍后安装持久化恢复、getState 状态同步、同版本防重下与篡改 Fail-Closed 防护', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_pending_update_'));
    const origBaseDir = storageManager.getBaseDir();
    storageManager.initialize(tmpDir);

    const payload = Buffer.from('PENDING_UPDATE_INSTALLER_V9_9_9');
    const validSha = crypto.createHash('sha256').update(payload).digest('hex');
    const releasesResp = [
      {
        tag_name: 'v9.9.9',
        name: 'NexLink v9.9.9',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/hu-1029/NexLink/releases/tag/v9.9.9',
        body: '### 新版更新说明\n- 新增全协议解析支持',
        assets: [
          {
            name: 'Windows-NexLink-Setup-9.9.9.exe',
            browser_download_url:
              'https://github.com/hu-1029/NexLink/releases/download/v9.9.9/Windows-NexLink-Setup-9.9.9.exe',
            size: payload.length,
            digest: `sha256:${validSha}`,
          },
        ],
      },
    ];

    let savedInstallerPath: string | null = null;
    try {
      // 1) 首次会话：检查并下载安装包，然后用户选择“稍后安装”
      const svc1 = new UpdateService();
      const check1 = await svc1.checkUpdate({
        repo: 'hu-1029/NexLink',
        fetchFn: (async () => new Response(JSON.stringify(releasesResp), { status: 200 })) as unknown as typeof fetch,
      });
      assert.strictEqual(check1.hasUpdate, true);

      const dl1 = await svc1.downloadUpdate(undefined, undefined, {
        fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
      });
      assert.strictEqual(dl1.success, true);
      savedInstallerPath = dl1.filePath || null;
      assert.ok(savedInstallerPath && fs.existsSync(savedInstallerPath));

      const state1 = svc1.getState();
      assert.strictEqual(state1?.status, 'downloaded');
      assert.strictEqual(state1?.updateInfo?.latestVersion, '9.9.9');
      assert.strictEqual(state1?.updateInfo?.actualSha256, validSha);

      // 2) 同一会话再次手动检查更新（包括同版本与网络报错），不得丢弃已下载状态与 actualSha256
      const checkAgain = await svc1.checkUpdate({
        repo: 'hu-1029/NexLink',
        fetchFn: (async () => new Response(JSON.stringify(releasesResp), { status: 200 })) as unknown as typeof fetch,
      });
      assert.strictEqual(checkAgain.actualSha256, validSha, '再次检查同版本应保留已校验的 actualSha256');
      assert.strictEqual(svc1.getState()?.status, 'downloaded');

      // 再次调用 downloadUpdate 应直接复用已下载包，绝不发起网络请求
      let fetchCalled = false;
      const dlReuse = await svc1.downloadUpdate(undefined, undefined, {
        fetchFn: (async () => {
          fetchCalled = true;
          return new Response(payload, { status: 200 });
        }) as unknown as typeof fetch,
      });
      assert.strictEqual(dlReuse.success, true);
      assert.strictEqual(fetchCalled, false, '同版本本地安装包已校验就绪时不应重复发网络请求下载');

      // 网络异常检查也不得抹掉已下载安装包状态
      const errCheck = await svc1.checkUpdate({
        repo: 'hu-1029/NexLink',
        fetchFn: (async () => {
          throw new Error('network down');
        }) as unknown as typeof fetch,
      });
      assert.ok(errCheck.error);
      assert.strictEqual(svc1.getState()?.status, 'downloaded');

      // 3) 模拟应用重启：全新 UpdateService 实例应自动从 pending-update.json 恢复已下载状态
      const svc2 = new UpdateService();
      const restoredState = svc2.getState();
      assert.strictEqual(restoredState?.status, 'downloaded', '重启后应自动恢复“稍后安装”的已下载新版');
      assert.strictEqual(restoredState?.updateInfo?.latestVersion, '9.9.9');
      assert.strictEqual(svc2.getDownloadedFilePath(), savedInstallerPath);

      // 4) 若磁盘安装包被篡改，新实例必须 Fail-Closed 拒绝恢复并清理元数据
      fs.writeFileSync(savedInstallerPath, Buffer.from('TAMPERED_BYTES'));
      const svc3 = new UpdateService();
      assert.strictEqual(svc3.getState(), null, '磁盘安装包被篡改后必须拒绝恢复');
      assert.strictEqual(svc3.getDownloadedFilePath(), null);
      assert.strictEqual(
        fs.existsSync(path.join(tmpDir, 'pending-update.json')),
        false,
        '失效或篡改的 pending-update.json 必须被自动清理'
      );
    } finally {
      if (savedInstallerPath && fs.existsSync(savedInstallerPath)) {
        fs.unlinkSync(savedInstallerPath);
      }
      if (origBaseDir) {
        storageManager.initialize(origBaseDir);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('16. P1-9：取消后立刻重下不互相删文件，且流读取空闲卡死触发 stallTimeoutMs 自动释放锁', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_p1_9_test_'));
    const origBaseDir = storageManager.getBaseDir();
    storageManager.initialize(tmpDir);

    const payload = Buffer.from('P1_9_ATOMIC_INSTALLER_PAYLOAD_BYTES');
    const validSha = crypto.createHash('sha256').update(payload).digest('hex');
    const uniqueAssetName = `NexLink-P1-9-Test-${Date.now()}.exe`;
    const releasesResp = [
      {
        tag_name: 'v9.9.10',
        name: 'NexLink v9.9.10',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/hu-1029/NexLink/releases/tag/v9.9.10',
        body: 'P1-9 test release',
        assets: [
          {
            name: uniqueAssetName,
            browser_download_url: `https://github.com/hu-1029/NexLink/releases/download/v9.9.10/${uniqueAssetName}`,
            size: payload.length,
            digest: `sha256:${validSha}`,
          },
        ],
      },
    ];

    let savedInstallerPath: string | null = null;
    try {
      const svc = new UpdateService();
      const info = await svc.checkUpdate({
        repo: 'hu-1029/NexLink',
        fetchFn: (async () => new Response(JSON.stringify(releasesResp), { status: 200 })) as unknown as typeof fetch,
      });
      assert.strictEqual(info.hasUpdate, true);

      // 1) 取消后立刻重新下载：Task 1 写入首段分块后卡住，cancelDownload() 后立刻启动 Task 2
      let task1Controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      const dl1Promise = svc.downloadUpdate(undefined, undefined, {
        stallTimeoutMs: 5000,
        fetchFn: (async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              task1Controller = controller;
              controller.enqueue(new Uint8Array(Buffer.from('PARTIAL_1_')));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(payload.length) },
          });
        }) as unknown as typeof fetch,
      });

      // 等待 Task 1 已打开 .part.1 文件流并进入读等待
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(task1Controller !== null);
      assert.strictEqual(svc.cancelDownload(), true);

      // 取消后立刻启动 Task 2，不应被 Task 1 的收尾清理误删最终文件或锁
      const dl2 = await svc.downloadUpdate(undefined, undefined, {
        stallTimeoutMs: 5000,
        fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
      });
      const dl1 = await dl1Promise;

      assert.strictEqual(dl1.success, false);
      assert.strictEqual(dl2.success, true, `重下应当成功: ${dl2.error}`);
      savedInstallerPath = dl2.filePath || null;
      assert.ok(savedInstallerPath && fs.existsSync(savedInstallerPath), '最终安装包必须完好存在于磁盘');
      assert.deepStrictEqual(fs.readFileSync(savedInstallerPath), payload);
      assert.strictEqual(svc.getState()?.status, 'downloaded', 'Task 1 的取消收尾绝不能污染 Task 2 的 downloaded 状态');

      // 清理第一轮成品安装包以便测试空闲超时场景
      fs.unlinkSync(savedInstallerPath);
      savedInstallerPath = null;

      // 2) 流读取空闲卡死触发 stallTimeoutMs，自动报错并释放 isDownloading 锁
      const svcStall = new UpdateService();
      await svcStall.checkUpdate({
        repo: 'hu-1029/NexLink',
        fetchFn: (async () => new Response(JSON.stringify(releasesResp), { status: 200 })) as unknown as typeof fetch,
      });

      const stallRes = await svcStall.downloadUpdate(undefined, undefined, {
        stallTimeoutMs: 50,
        fetchFn: (async () => {
          const stalledStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from('STALL_FIRST_CHUNK_')));
              // 故意不 close 也不再 enqueue，触发 50ms 空闲超时
            },
          });
          return new Response(stalledStream, {
            status: 200,
            headers: { 'content-length': String(payload.length) },
          });
        }) as unknown as typeof fetch,
      });

      assert.strictEqual(stallRes.success, false);
      assert.match(stallRes.error || '', /空闲超时/);

      // 验证 isDownloading 锁已释放，紧接着再次发起正常下载应能顺利完成
      const retryRes = await svcStall.downloadUpdate(undefined, undefined, {
        stallTimeoutMs: 5000,
        fetchFn: (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
      });
      assert.strictEqual(retryRes.success, true, `空闲超时释放锁后重试应当成功: ${retryRes.error}`);
      savedInstallerPath = retryRes.filePath || null;
      assert.ok(savedInstallerPath && fs.existsSync(savedInstallerPath));

      const tempDir = path.dirname(savedInstallerPath);
      const leftoverParts = fs
        .readdirSync(tempDir)
        .filter((f) => f.startsWith(`${path.basename(savedInstallerPath)}.part.`));
      assert.strictEqual(leftoverParts.length, 0, '不应残留任何 .part 临时文件');
    } finally {
      if (savedInstallerPath && fs.existsSync(savedInstallerPath)) {
        fs.unlinkSync(savedInstallerPath);
      }
      if (origBaseDir) {
        storageManager.initialize(origBaseDir);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
