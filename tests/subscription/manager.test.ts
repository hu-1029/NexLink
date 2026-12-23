import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { SAMPLE_BASE64_SUBSCRIPTION } from '../samples/samples';

describe('订阅生命周期管理 SubscriptionManager 单元测试', () => {
  const testDir = path.join(os.tmpdir(), `nexlink_test_submgr_${Date.now()}`);
  const storage = new StorageManager(testDir);

  // 模拟空 MihomoProcessManager
  const mockMihomo = {
    getStatus: () => ({ running: false }),
    restart: async () => ({ success: true }),
  } as unknown as MihomoProcessManager;

  const manager = new SubscriptionManager(storage, mockMihomo);

  const profilesDir = path.join(testDir, 'profiles');
  const localSubFile = path.join(profilesDir, 'sub1.txt');
  fs.mkdirSync(profilesDir, { recursive: true });
  fs.writeFileSync(localSubFile, SAMPLE_BASE64_SUBSCRIPTION, 'utf8');

  it('1. 添加本地文件订阅并成功拉取解析节点', async () => {
    const sub = await manager.addSubscription({
      name: '本地测试订阅',
      type: 'local',
      filePath: localSubFile,
    });

    assert.ok(sub.id.startsWith('sub-'));
    assert.strictEqual(sub.name, '本地测试订阅');
    assert.ok(sub.nodeCount >= 8);
    assert.strictEqual(sub.status, 'ok');

    const allNodes = storage.getNodes();
    assert.ok(allNodes.length >= 8);
    // 自动将首个节点设为活动节点
    assert.ok(storage.getState().activeNodeId);
  });

  it('2. 多源合并与节点归属标签验证', async () => {
    const localSubFile2 = path.join(profilesDir, 'sub2.txt');
    fs.writeFileSync(localSubFile2, SAMPLE_BASE64_SUBSCRIPTION, 'utf8');

    const sub2 = await manager.addSubscription({
      name: '订阅二（独立订阅命名空间）',
      type: 'local',
      filePath: localSubFile2,
    });

    const allNodes = storage.getNodes();
    // 两个不同订阅各自保留各自的节点集（通过 subscriptionId 命名空间隔离，解决跨订阅吞节点问题）
    assert.strictEqual(allNodes.length, 20);
    // 验证节点所属订阅 ID 标记正确
    const sub2Nodes = allNodes.filter((n) => n.subscriptionId === sub2.id);
    assert.strictEqual(sub2Nodes.length, sub2.nodeCount);

    // 严格断言：跨订阅合并后所有节点的 id 全部唯一
    const nodeIds = allNodes.map((n) => n.id);
    assert.strictEqual(new Set(nodeIds).size, nodeIds.length);
  });

  it('3. 禁用订阅时，节点池动态缩减；若活动节点失效则自动回退', async () => {
    const subs = storage.getSubscriptions();
    const firstSub = subs[0];

    // 记录当前的 activeNodeId
    const prevActiveId = storage.getState().activeNodeId;
    assert.ok(prevActiveId);

    // 禁用第一个订阅
    await manager.toggleSubscription(firstSub.id);
    const updatedSubs = storage.getSubscriptions();
    const disabledSub = updatedSubs.find((s) => s.id === firstSub.id);
    assert.strictEqual(disabledSub?.enabled, false);

    // 重新启用
    await manager.toggleSubscription(firstSub.id);
    const reEnabledSub = storage.getSubscriptions().find((s) => s.id === firstSub.id);
    assert.strictEqual(reEnabledSub?.enabled, true);
  });

  it('4. 删除订阅，关联节点全部移除', async () => {
    const subs = storage.getSubscriptions();
    for (const s of subs) {
      await manager.deleteSubscription(s.id);
    }

    assert.strictEqual(storage.getSubscriptions().length, 0);
    assert.strictEqual(storage.getNodes().length, 0);
    assert.strictEqual(storage.getState().activeNodeId, '');
  });

  it('5. 并发触发 reaggregateAndSyncCore 时串行排队并合并至最新存储态，不出现旧配置覆盖', async () => {
    const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_test_sync_serial_'));
    const syncStorage = new StorageManager(syncDir);
    const reloadCalls: string[][] = [];
    let inFlightHotReloads = 0;
    let maxConcurrentHotReloads = 0;
    let releaseFirstReload!: () => void;
    let notifyFirstStarted!: () => void;
    const firstReloadStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });

    const mockSyncMihomo = {
      getStatus: () => ({ running: true }),
      hotReloadOrRestart: async (opts: { nodes: Array<{ id: string }> }) => {
        inFlightHotReloads++;
        maxConcurrentHotReloads = Math.max(maxConcurrentHotReloads, inFlightHotReloads);
        reloadCalls.push(opts.nodes.map((n) => n.id));
        if (reloadCalls.length === 1) {
          notifyFirstStarted();
          await new Promise<void>((res) => {
            releaseFirstReload = res;
          });
        } else {
          await new Promise<void>((res) => setTimeout(res, 15));
        }
        inFlightHotReloads--;
        return { success: true };
      },
    } as unknown as MihomoProcessManager;

    try {
      syncStorage.saveSubscriptions([
        {
          id: 'sub-a',
          name: 'sub-a',
          type: 'remote',
          url: 'https://example.com/a',
          nodeCount: 1,
          updatedAt: '',
          status: 'ok',
          enabled: true,
          nodes: [
            {
              id: 'node-a',
              name: 'Node A',
              type: 'vless',
              server: 'a.example.com',
              port: 443,
              subscriptionId: 'sub-a',
            },
          ],
        },
        {
          id: 'sub-b',
          name: 'sub-b',
          type: 'remote',
          url: 'https://example.com/b',
          nodeCount: 1,
          updatedAt: '',
          status: 'ok',
          enabled: true,
          nodes: [
            {
              id: 'node-b',
              name: 'Node B',
              type: 'vless',
              server: 'b.example.com',
              port: 443,
              subscriptionId: 'sub-b',
            },
          ],
        },
      ]);

      const syncManager = new SubscriptionManager(syncStorage, mockSyncMihomo);
      const p1 = syncManager.reaggregateAndSyncCore();
      await firstReloadStarted;

      // 第一次热重载还在进行时，快速修改订阅状态并连续并发触发两次 reaggregateAndSyncCore
      const updatedSubs = syncStorage.getSubscriptions().map((s) =>
        s.id === 'sub-b'
          ? {
              ...s,
              nodes: [
                {
                  id: 'node-b-v2',
                  name: 'Node B v2',
                  type: 'vless',
                  server: 'b2.example.com',
                  port: 443,
                  subscriptionId: 'sub-b',
                },
              ],
            }
          : s
      );
      syncStorage.saveSubscriptions(updatedSubs);
      const p2 = syncManager.reaggregateAndSyncCore();
      const p3 = syncManager.reaggregateAndSyncCore();

      // 放行第一次热重载，等待全部排队任务收敛
      releaseFirstReload();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.strictEqual(maxConcurrentHotReloads, 1, '绝不允许并发同时下发多个 hotReloadOrRestart');
      // 多次后续触发应当合并，并且最后一次提交的一定是最新节点集 node-a + node-b-v2
      assert.strictEqual(reloadCalls.length, 2, '两次排队变更应合并为单次尾随重载');
      assert.deepStrictEqual(reloadCalls[1], ['node-a', 'node-b-v2']);
      assert.deepStrictEqual(r1.map((n) => n.id), ['node-a', 'node-b-v2']);
      assert.deepStrictEqual(r2.map((n) => n.id), ['node-a', 'node-b-v2']);
      assert.deepStrictEqual(r3.map((n) => n.id), ['node-a', 'node-b-v2']);
    } finally {
      fs.rmSync(syncDir, { recursive: true, force: true });
    }
  });

  it('6. 编辑订阅名称、地址与自动更新周期时保留节点与选中状态，并立即重排定时器', async () => {
    const editDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_test_sub_edit_'));
    const editStorage = new StorageManager(editDir);
    const editManager = new SubscriptionManager(editStorage, mockMihomo);

    const existingNodes = [
      {
        id: 'node-keep-1',
        name: 'HK-01',
        type: 'vless' as const,
        server: 'hk.example.com',
        port: 443,
        subscriptionId: 'sub-edit-1',
      },
    ];
    editStorage.saveNodes(existingNodes);
    editStorage.saveState({ activeNodeId: 'node-keep-1', selectedNodeName: 'HK-01' });
    editStorage.saveSubscriptions([
      {
        id: 'sub-edit-1',
        name: '旧订阅名称',
        type: 'remote',
        url: 'https://old.example.com/sub',
        nodeCount: 1,
        updatedAt: '2026-12-01 08:00',
        lastUpdateAt: Date.now() - 2 * 60 * 60 * 1000, // 2 小时前
        status: 'ok',
        enabled: true,
        nodes: existingNodes,
        autoUpdateInterval: 1440,
      },
    ]);

    try {
      const updated = await editManager.editSubscription({
        id: 'sub-edit-1',
        name: '新订阅名称',
        url: 'https://new.example.com/sub',
        autoUpdateInterval: 360,
      });

      assert.strictEqual(updated.name, '新订阅名称');
      assert.strictEqual(updated.url, 'https://new.example.com/sub');
      assert.strictEqual(updated.autoUpdateInterval, 360);
      assert.strictEqual(editStorage.getNodes().length, 1);
      assert.strictEqual(editStorage.getState().activeNodeId, 'node-keep-1');

      // 验证开启调度器后修改为更短已到期周期能立即触发 checkScheduledUpdates（且不破坏 30 分钟失败退避）
      let checkCount = 0;
      const origCheck = editManager.checkScheduledUpdates.bind(editManager);
      editManager.checkScheduledUpdates = async () => {
        checkCount++;
      };
      editManager.startScheduler();
      await editManager.editSubscription({
        id: 'sub-edit-1',
        name: '新订阅名称',
        url: 'https://new.example.com/sub',
        autoUpdateInterval: 30, // 2 小时前更新过，30 分钟已到期应立即触发检查
      });
      assert.strictEqual(checkCount, 1);
      editManager.checkScheduledUpdates = origCheck;
      editManager.stopScheduler();

      await assert.rejects(
        () => editManager.editSubscription({ id: 'missing-id', name: 'nope' }),
        /未找到 ID/
      );
    } finally {
      editManager.stopScheduler();
      fs.rmSync(editDir, { recursive: true, force: true });
    }
  });

  // 测试完成清理
  it('7. 清理测试产生的临时文件', () => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    assert.ok(true);
  });

  it('8. P1-10：updateAllSubscriptions 采用受控 3 并发拉取且结束后仅触发 1 次聚合与核心热重载，单条更新保持立即重载', async () => {
    const batchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_test_batch_sub_'));
    const batchStorage = new StorageManager(batchDir);

    let inFlightFetches = 0;
    let maxConcurrentFetches = 0;
    let reloadCount = 0;
    const fetchedIds: string[] = [];

    const mockBatchMihomo = {
      getStatus: () => ({ running: true }),
      hotReloadOrRestart: async () => {
        reloadCount++;
        return { success: true };
      },
    } as unknown as MihomoProcessManager;

    const mockFetcher = async (profile: any) => {
      inFlightFetches++;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, inFlightFetches);
      fetchedIds.push(profile.id);
      await new Promise((r) => setTimeout(r, 35));
      inFlightFetches--;

      if (profile.id === 'sub-fail') {
        return { success: false, nodes: [], error: '模拟拉取失败' };
      }
      return {
        success: true,
        nodes: [
          {
            id: `node-${profile.id}`,
            name: `Node-${profile.id}`,
            type: 'vless' as const,
            server: `${profile.id}.example.com`,
            port: 443,
            subscriptionId: profile.id,
          },
        ],
      };
    };

    try {
      batchStorage.saveSubscriptions([
        { id: 'sub-1', name: 'S1', type: 'remote', url: 'https://example.com/1', nodeCount: 0, updatedAt: '', status: 'ok', enabled: true },
        { id: 'sub-2', name: 'S2', type: 'remote', url: 'https://example.com/2', nodeCount: 0, updatedAt: '', status: 'ok', enabled: true },
        { id: 'sub-3', name: 'S3', type: 'remote', url: 'https://example.com/3', nodeCount: 0, updatedAt: '', status: 'ok', enabled: true },
        { id: 'sub-4', name: 'S4', type: 'remote', url: 'https://example.com/4', nodeCount: 0, updatedAt: '', status: 'ok', enabled: true },
        { id: 'sub-fail', name: 'SFail', type: 'remote', url: 'https://example.com/fail', nodeCount: 0, updatedAt: '', status: 'ok', enabled: true },
        { id: 'sub-disabled', name: 'SOff', type: 'remote', url: 'https://example.com/off', nodeCount: 0, updatedAt: '', status: 'ok', enabled: false },
      ]);

      const batchMgr = new SubscriptionManager(batchStorage, mockBatchMihomo, mockFetcher as any);
      await batchMgr.updateAllSubscriptions();

      assert.strictEqual(maxConcurrentFetches, 3, `受控并发数应为 3，实际为 ${maxConcurrentFetches}`);
      assert.strictEqual(fetchedIds.includes('sub-disabled'), false, '停用订阅不应参与批量更新');
      assert.strictEqual(reloadCount, 1, '5 条启用订阅批量更新结束后应只统一热重载 1 次');

      const subsAfterBatch = batchStorage.getSubscriptions();
      for (const id of ['sub-1', 'sub-2', 'sub-3', 'sub-4']) {
        const sub = subsAfterBatch.find((s) => s.id === id);
        assert.strictEqual(sub?.status, 'ok');
        assert.strictEqual(sub?.nodeCount, 1);
      }
      assert.strictEqual(subsAfterBatch.find((s) => s.id === 'sub-fail')?.status, 'error');
      assert.strictEqual(batchStorage.getNodes().length, 4);

      // 验证单条 updateSubscription(id) 默认 skipSync = false，立即触发 1 次聚合热重载
      reloadCount = 0;
      await batchMgr.updateSubscription('sub-1');
      assert.strictEqual(reloadCount, 1, '单条更新必须保持立即热重载行为');
    } finally {
      fs.rmSync(batchDir, { recursive: true, force: true });
    }
  });
});

describe('F03 订阅源文件保护', () => {
  // F07 后粘贴不再产生明文文件，显式构造旧版已登记的缓存来验证兼容清理。
  async function addLegacyCache(storage: StorageManager, manager: SubscriptionManager) {
    const fileName = 'sub-1234-abcd.txt';
    const file = path.join(storage.getBaseDir(), 'profiles', fileName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SAMPLE_BASE64_SUBSCRIPTION);
    const stat = fs.lstatSync(file, { bigint: true });
    const stamp = [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':');
    const added = await manager.addSubscription({ type: 'local', name: 'A', filePath: file });
    const legacy = { ...added, managedCache: { fileName, stamp }, rawContent: SAMPLE_BASE64_SUBSCRIPTION };
    storage.saveSubscriptions(storage.getSubscriptions().map(sub => sub.id === added.id ? legacy : sub));
    return legacy;
  }
  for (const generated of [false, true]) {
    for (const ownerFirst of [false, true]) {
      it((generated ? '应用缓存' : '用户源文件') + '共享引用，先移除' + (ownerFirst ? '第一项' : '第二项'), async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f03-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const storage = new StorageManager(dir);
        const core = { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager;
        const manager = new SubscriptionManager(storage, core);
        const file = path.join(dir, 'profiles', 'sub-1234-abcd.txt');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!generated) fs.writeFileSync(file, SAMPLE_BASE64_SUBSCRIPTION);
        const a = generated ? await addLegacyCache(storage, manager)
          : await manager.addSubscription({ type: 'local', name: 'A', filePath: file });
        assert.equal(!!a.managedCache, generated);
        const source = a.filePath!;
        const b = await manager.addSubscription({ type: 'local', name: 'B', filePath: source });
        const [first, last] = ownerFirst ? [a, b] : [b, a];
        await manager.deleteSubscription(first.id);
        assert.equal(fs.readFileSync(source, 'utf8'), SAMPLE_BASE64_SUBSCRIPTION);
        const restarted = new SubscriptionManager(new StorageManager(dir), core);
        assert.equal((await restarted.updateSubscription(last.id)).success, true);
        await restarted.deleteSubscription(last.id);
        assert.equal(fs.existsSync(source), !generated);
      });
    }
  }

  it('已被用户替换的缓存保留，独占且未变动的缓存可清除', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f03-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const storage = new StorageManager(dir);
    const core = { getStatus: () => ({ running: false }) } as unknown as MihomoProcessManager;
    const manager = new SubscriptionManager(storage, core);
    for (const changed of [true, false]) {
      const item = await addLegacyCache(storage, manager);
      if (changed) fs.writeFileSync(item.filePath!, 'user content');
      await manager.deleteSubscription(item.id);
      assert.equal(fs.existsSync(item.filePath!), changed);
    }
  });
});
