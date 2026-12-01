import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LOG_ITEMS,
  excludeLogsByIds,
  mergeLogBatch,
} from '../../src/renderer/pages/logs/LogsPage';
import type { LogItem } from '../../src/shared/types';

function makeLog(index: number): LogItem {
  return {
    id: `log-${index}`,
    time: '12:00:00',
    level: 'info',
    message: `message-${index}`,
  };
}

describe('LogsPage 批量缓冲合并逻辑 (mergeLogBatch)', () => {
  test('1. 空缓冲输入应原样返回原数组引用，不产生多余拷贝', () => {
    const prev = [makeLog(1), makeLog(2)];
    const merged = mergeLogBatch(prev, []);
    assert.strictEqual(merged, prev);
    assert.strictEqual(merged.length, 2);
  });

  test('2. 合并后应严格保持既有日志与新批次日志的先后顺序', () => {
    const prev = [makeLog(1), makeLog(2)];
    const batch = [makeLog(3), makeLog(4), makeLog(5)];
    const merged = mergeLogBatch(prev, batch);
    assert.deepEqual(
      merged.map((item) => item.id),
      ['log-1', 'log-2', 'log-3', 'log-4', 'log-5']
    );
  });

  test('3. 超出上限 (默认 1000 条) 时丢弃最旧日志并保留最新条目', () => {
    const prev = Array.from({ length: 995 }, (_, i) => makeLog(i + 1));
    const batch = Array.from({ length: 20 }, (_, i) => makeLog(996 + i));
    const merged = mergeLogBatch(prev, batch);

    assert.strictEqual(MAX_LOG_ITEMS, 1000);
    assert.strictEqual(merged.length, 1000);
    assert.strictEqual(merged[0].id, 'log-16');
    assert.strictEqual(merged[999].id, 'log-1015');
  });

  test('4. 单批次自身超过上限时也应截断保留最新 maxItems 条', () => {
    const prev = [makeLog(1)];
    const batch = Array.from({ length: 10 }, (_, i) => makeLog(i + 2));
    const merged = mergeLogBatch(prev, batch, 5);

    assert.deepEqual(
      merged.map((item) => item.id),
      ['log-7', 'log-8', 'log-9', 'log-10', 'log-11']
    );
  });

  test('5. excludeLogsByIds 应过滤掉已在 initialLogs 中的同 ID 缓冲日志并保留后续新日志', () => {
    const initialLogs = [makeLog(1), makeLog(2), makeLog(3)];
    const buffered = [makeLog(2), makeLog(3), makeLog(4)];
    const seenIds = new Set(initialLogs.map((item) => item.id));

    const remainingBuffer = excludeLogsByIds(buffered, seenIds);
    assert.deepEqual(
      remainingBuffer.map((item) => item.id),
      ['log-4']
    );

    const finalLogs = mergeLogBatch(initialLogs, remainingBuffer);
    assert.deepEqual(
      finalLogs.map((item) => item.id),
      ['log-1', 'log-2', 'log-3', 'log-4']
    );
  });
});
