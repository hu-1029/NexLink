import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StorageManager } from '../../src/main/storage/store';
import {
  computeTrafficSummary,
  formatLocalDateKey,
  recordDailyTrafficDelta,
  sanitizeTrafficHistory,
} from '../../src/main/storage/traffic-stats';
import { computeSparklineRatios } from '../../src/renderer/components/common/SparklineChart';
import type { TrafficHistoryData } from '../../src/shared/types';

describe('周期流量持久化与统计聚合单元测试 (traffic-stats)', () => {
  it('1. 应正确累加今日 / 近7日 / 近30日 / 历史总累计，并排除超出窗口的历史天', () => {
    const now = new Date(2026, 10, 27, 16, 30, 0); // 2026-11-27
    const history: TrafficHistoryData = { daily: {}, totalUp: 0, totalDown: 0 };

    // 45天前 (10-13): 仅应计入总累计，不应计入今日/7日/30日
    recordDailyTrafficDelta(history, 1000, 2000, new Date(2026, 10, 27 - 45, 12, 0, 0));
    // 15天前 (11-12): 计入 30日 与 总累计
    recordDailyTrafficDelta(history, 300, 600, new Date(2026, 10, 27 - 15, 12, 0, 0));
    // 6天前 (11-21): 第7天边界，计入 7日 / 30日 / 总累计
    recordDailyTrafficDelta(history, 200, 400, new Date(2026, 10, 27 - 6, 12, 0, 0));
    // 7天前 (11-20): 超出7日窗口，仅计入 30日 与 总累计
    recordDailyTrafficDelta(history, 50, 100, new Date(2026, 10, 27 - 7, 12, 0, 0));
    // 今日 (11-27): 计入全部 4 项
    recordDailyTrafficDelta(history, 100, 250, now);

    const summary = computeTrafficSummary(history, now);
    assert.strictEqual(summary.todayUp, 100);
    assert.strictEqual(summary.todayDown, 250);
    assert.strictEqual(summary.sevenDayUp, 300); // 200 + 100
    assert.strictEqual(summary.sevenDayDown, 650); // 400 + 250
    assert.strictEqual(summary.thirtyDayUp, 650); // 300 + 200 + 50 + 100
    assert.strictEqual(summary.thirtyDayDown, 1350); // 600 + 400 + 100 + 250
    assert.strictEqual(summary.totalUp, 1650); // 1000 + 650
    assert.strictEqual(summary.totalDown, 3350); // 2000 + 1350
  });

  it('2. 默认永久保留全部历史按日记录与 totalUp/totalDown 历史累计，永不自动清空', () => {
    const now = new Date(2026, 10, 27, 10, 0, 0);
    const oldDate = new Date(2025, 0, 15, 10, 0, 0);
    const oldKey = formatLocalDateKey(oldDate);
    const history: TrafficHistoryData = {
      daily: {
        [oldKey]: { up: 5000, down: 9000 },
      },
      totalUp: 5000,
      totalDown: 9000,
    };

    recordDailyTrafficDelta(history, 100, 200, now);
    assert.deepStrictEqual(history.daily[oldKey], { up: 5000, down: 9000 }, '跨年旧日明细应继续完整保留');
    assert.strictEqual(history.totalUp, 5100);
    assert.strictEqual(history.totalDown, 9200);

    const summary = computeTrafficSummary(history, now);
    assert.strictEqual(summary.totalUp, 5100);
    assert.strictEqual(summary.totalDown, 9200);
  });

  it('3. sanitizeTrafficHistory 应忽略损坏字段与负数', () => {
    const clean = sanitizeTrafficHistory({
      daily: {
        '2026-11-27': { up: 123, down: -5 },
        'invalid-key': { up: 999, down: 999 },
        '2026-11-26': 'bad',
      },
      totalUp: 'NaN',
      totalDown: 456,
    });

    assert.deepStrictEqual(clean.daily, {
      '2026-11-27': { up: 123, down: 0 },
    });
    assert.strictEqual(clean.totalUp, 0);
    assert.strictEqual(clean.totalDown, 456);
  });

  it('4. StorageManager 应节流记录并支持 flushTrafficHistory 持久化与重启恢复', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink_traffic_store_'));
    try {
      const store1 = new StorageManager(tmpDir);
      const t1 = new Date(2026, 10, 27, 9, 0, 0);
      const t2 = new Date(2026, 10, 27, 9, 0, 5); // 5秒内仍在30秒节流窗口内

      const s1 = store1.recordTraffic(1024, 2048, t1, 30000);
      assert.strictEqual(s1.todayUp, 1024);
      assert.strictEqual(s1.todayDown, 2048);

      // 立即刷新一次确保测试基线已落盘，再追加5秒内的增量并验证 flushTrafficHistory
      store1.flushTrafficHistory();
      const s2 = store1.recordTraffic(512, 1024, t2, 30000);
      assert.strictEqual(s2.todayUp, 1536);
      assert.strictEqual(s2.todayDown, 3072);

      store1.flushTrafficHistory();

      // 模拟重启应用后重新加载
      const store2 = new StorageManager(tmpDir);
      const reloaded = store2.getTrafficSummary(t2);
      assert.strictEqual(reloaded.todayUp, 1536);
      assert.strictEqual(reloaded.todayDown, 3072);
      assert.strictEqual(reloaded.sevenDayUp, 1536);
      assert.strictEqual(reloaded.thirtyDayDown, 3072);
      assert.strictEqual(reloaded.totalUp, 1536);
      assert.strictEqual(reloaded.totalDown, 3072);

      // 跨天后 today 应自动清零，但 7日/30日/累计仍保留历史数据
      const nextDay = new Date(2026, 10, 28, 0, 1, 0);
      const nextDaySummary = store2.getTrafficSummary(nextDay);
      assert.strictEqual(nextDaySummary.todayUp, 0);
      assert.strictEqual(nextDaySummary.todayDown, 0);
      assert.strictEqual(nextDaySummary.sevenDayUp, 1536);
      assert.strictEqual(nextDaySummary.sevenDayDown, 3072);
      assert.strictEqual(nextDaySummary.totalUp, 1536);
      assert.strictEqual(nextDaySummary.totalDown, 3072);

      // P0-3b: 验证超过节流阈值时 recordTraffic 自动走异步队列落盘，且 flushAllAsync 可等待其持久化
      const t3 = new Date(Date.now() + 60_000);
      store2.recordTraffic(2048, 4096, t3, 1);
      await store2.flushAllAsync();
      const store3 = new StorageManager(tmpDir);
      const afterAsyncFlush = store3.getTrafficSummary(t3);
      assert.strictEqual(afterAsyncFlush.totalUp, 1536 + 2048);
      assert.strictEqual(afterAsyncFlush.totalDown, 3072 + 4096);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SparklineChart 动态基准比例尺单元测试', () => {
  it('1. 完全无流量时全部归零形成水平直线', () => {
    assert.deepStrictEqual(computeSparklineRatios([0, 0, 0, 0]), [0, 0, 0, 0]);
  });

  it('2. 低速流量波动应处于中高比例区间，高速突发到几十 MB/s 时基准同步抬高防溢出', () => {
    // 平时小流量 (峰值 12 KB/s, 当前 3 KB/s)
    const lowSpeed = computeSparklineRatios([0, 3 * 1024, 12 * 1024]);
    assert.strictEqual(lowSpeed[0], 0);
    assert.ok(lowSpeed[1] > 0.45 && lowSpeed[1] < 0.6, `3KB/12KB 应位于中段位置, got ${lowSpeed[1]}`);
    assert.ok(lowSpeed[2] > 0.9 && lowSpeed[2] < 1.0, `峰值应位于高位不越界, got ${lowSpeed[2]}`);

    // 突然飙升到 30 MB/s
    const burst = computeSparklineRatios([3 * 1024, 12 * 1024, 30 * 1024 * 1024]);
    assert.ok(burst[2] > 0.9 && burst[2] < 1.0, `30MB/s 飙升时基准上限应同步抬高使峰值留在框内, got ${burst[2]}`);
    assert.ok(burst[1] < 0.05, '小流量相对 30MB/s 应同步压缩');
  });
});
