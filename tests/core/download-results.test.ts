import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MihomoApiClient } from '../../src/main/core/api-client';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import {
  downloadFailure, measureHttpDownloadThroughProxy, measureTargetThroughProxy, NodeSpeedTester,
} from '../../src/main/services/speed-tester';
import { DownloadTestModal, downloadScopes } from '../../src/renderer/pages/nodes/DownloadTestModal';
import { DownloadResultView, formatDownloadSpeedText } from '../../src/renderer/pages/nodes/DownloadResultView';
import { useProxyStore } from '../../src/renderer/store/useProxyStore';
import type { ProxyNode, SpeedTestProgress } from '../../src/shared/types';

const node = (id: string): ProxyNode => ({ id, name: id, type: 'http', server: '192.0.2.1', port: 8080 });
const signal = new AbortController().signal;
const target = { host: 'test.invalid', port: 443, path: '/' };

// 模拟 CONNECT 和响应事件，不建立外部连接。超时、重试和采样仍走真实逻辑。
function fakeHttp(t: TestContext, respond: (res: EventEmitter, index: number) => void) {
  const paths: string[] = [];
  t.mock.method(http, 'request', (options: http.RequestOptions) => {
    const req = Object.assign(new EventEmitter(), { destroy() {}, end() {
      if (options.method === 'CONNECT') {
        req.emit('connect', { statusCode: 200 }, Object.assign(new EventEmitter(), { destroy() {} }));
      } else {
        const index = paths.push(String(options.path));
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, complete: true });
        queueMicrotask(() => {
          req.emit('response', res);
          respond(res, index);
        });
      }
    } });
    return req;
  });
  return paths;
}

test('F16 缺少独立核心时推送与返回一致的失败信息，不触发下载', async () => {
  const events: SpeedTestProgress[] = [];
  const result = await new NodeSpeedTester().testNodes([node('a'), node('b')], '', e => events.push(e));
  assert.equal(events.length, 2);
  assert.equal(result.a.downloadTest.end, 'core');
  assert.deepEqual(events[1], { nodeId: 'b', ...result.b });
  assert.equal(result.b.downloadTest.attempts, 0);
});

test('F16 核心在就绪前退出，未尝试切换或下载', async t => {
  const proc = Object.assign(new EventEmitter(), { kill() {} });
  t.mock.method(childProcess, 'spawn', () => proc);
  t.mock.method(MihomoApiClient.prototype, 'getVersion', async () => {
    proc.emit('exit', 1);
    throw Error('not ready');
  });
  const select = t.mock.method(MihomoApiClient.prototype, 'selectProxy', async () => false);
  const result = await new NodeSpeedTester().testNodes([node('a')], process.execPath);
  assert.equal(result.a.downloadTest.end, 'core');
  assert.equal(select.mock.calls.length, 0);
});

test('F16 切换返回 false 或抛错都不使用上一个节点下载，未通过转换的节点单独标记', async t => {
  t.mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), { kill() {} }));
  t.mock.method(MihomoApiClient.prototype, 'getVersion', async () => 'test');
  const names: string[] = [];
  t.mock.method(MihomoApiClient.prototype, 'selectProxy', async (_group: string, name: string) => {
    names.push(name);
    if (name === 'a') throw Error('selection');
    return false;
  });
  const request = t.mock.method(http, 'request', () => { throw Error('unexpected download'); });
  const result = await new NodeSpeedTester().testNodes([node('a'), node('b'), { ...node('c'), port: 0 }], process.execPath);
  assert.deepEqual(names, ['a', 'b']);
  assert.equal(request.mock.calls.length, 0);
  assert.deepEqual(Object.values(result).map(r => r.downloadTest.end), ['selection', 'selection', 'invalid']);
});

test('F16 无首包超时与主动停止分别报告', async t => {
  fakeHttp(t, () => {});
  const timeout = await measureTargetThroughProxy(1234, target, signal, 15);
  assert.equal(timeout.downloadTest.end, 'timeout');
  const controller = new AbortController();
  const pending = measureTargetThroughProxy(1234, target, controller.signal);
  controller.abort();
  assert.equal((await pending).downloadTest.end, 'cancelled');
});

test('F16 轻量模式请求 1 MiB 且响应错误不重试', async t => {
  const request = t.mock.method(http, 'request', (options: http.RequestOptions) => {
    const req = Object.assign(new EventEmitter(), { destroy() {}, end() {
      if (options.method === 'CONNECT') req.emit('connect', {statusCode: 200}, req);
      else req.emit('response', Object.assign(new EventEmitter(), { statusCode: 503, headers: {} }));
    } });
    return req;
  });
  const r = await measureHttpDownloadThroughProxy(1234, signal, 'light');
  assert.equal(request.mock.calls.length, 2);
  assert.equal((request.mock.calls[1].arguments[0] as http.RequestOptions).path, '/__down?bytes=1048576');
  assert.equal(r.downloadTest.end, 'response');
  assert.equal(r.downloadTest.status, 503);
  assert.equal(r.downloadTest.sampleBytes, 0);
  assert.equal(r.downloadSpeed, -1);
});

test('F16 标准模式重试后只统计最终源的有效正文和时间', async t => {
  const paths = fakeHttp(t, (res, i) => {
    res.emit('data', Buffer.alloc(i === 1 ? 2048 : 128 * 1024));
    res.emit('end');
  });
  const r = await measureHttpDownloadThroughProxy(1234, signal, 'standard');
  assert.equal(paths.length, 2);
  assert.equal(r.downloadTest.attempts, 2);
  assert.equal(r.downloadTest.end, 'complete');
  assert.equal(r.downloadTest.source, 'ash-speed.hetzner.com');
  assert.equal(r.downloadTest.sampleBytes, 128 * 1024);
  assert.ok(r.downloadSpeed > 0);
});

test('F16 计时结束时有足量正文则成功，样本不足与超时分开', async t => {
  fakeHttp(t, (res, i) => res.emit('data', Buffer.alloc(i === 1 ? 65536 : 32)));
  const [full, short] = await Promise.all([1, 2].map(() => measureTargetThroughProxy(1234, target, signal, 4500, 'light')));
  assert.equal(full.downloadTest.end, 'window');
  assert.ok(full.downloadTest.sampleMs >= 1900);
  assert.ok(full.downloadSpeed > 0);
  assert.equal(short.downloadTest.end, 'insufficient');
  assert.equal(short.downloadSpeed, -1);
});

test('F16 达到小流量目标时截断最后一块，不采用多余的字节', async t => {
  fakeHttp(t, res => {
    res.emit('data', Buffer.alloc(1000000));
    res.emit('data', Buffer.alloc(60000));
  });
  const r = await measureHttpDownloadThroughProxy(1234, signal, 'light');
  assert.equal(r.downloadTest.end, 'limit');
  assert.equal(r.downloadTest.sampleBytes, 1048576);
  assert.ok(r.downloadSpeed > 0);
});

test('F16 取消保留完成结果和实际延迟方法，未完成节点保留旧值，延迟测试不改下载记录', async t => {
  const previous = useProxyStore.getState();
  const original = globalThis.window;
  t.after(() => { useProxyStore.setState(previous, true); globalThis.window = original; });
  const snapshots: ProxyNode[][] = [];
  let send!: (data: SpeedTestProgress) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const result = downloadFailure('response', 'light');
  const state = useProxyStore.getState;
  (globalThis as any).window = { nexlinkAPI: {
    storage: { saveNodes: async (nodes: ProxyNode[]) => { snapshots.push(nodes); } },
    core: {
      testNodeDelay: async () => 12,
      onSpeedTestProgress: (callback: typeof send) => { send = callback; },
      testBatchSpeed: async (_nodes: ProxyNode[], runId: number, mode: string) => {
        assert.equal(mode, 'light');
        send({ ...result, runId, nodeId: 'a' });
        started();
        await pending;
        send({ ...result, runId, nodeId: 'b' });
        return { b: result };
      },
    },
  } };
  useProxyStore.setState({ nodes: [{ ...node('a'), type: 'hysteria2' }, { ...node('b'), downloadSpeed: 1234 }] });
  const run = state().testAllSpeeds(state().nodes, 'light');
  await ready;
  await state().cancelDownloadSpeedTest();
  release();
  await run;
  const test = state().nodes[0].downloadTest;
  assert.equal(test?.delayMethod, 'ICMP');
  assert.equal(test?.testedAt, result.downloadTest.testedAt);
  assert.equal(snapshots[0][0].downloadTest?.end, 'response');
  assert.equal(state().nodes[1].downloadSpeed, 1234);
  state().setDelayTestMethod('CONNECT');
  await state().testAllDelays(true);
  assert.equal(state().nodes[0].downloadTest, test);
  assert.equal(state().nodes[0].delayMethod, 'CONNECT');
});

test('F16 明细展示历史时间、状态码和采样来源，旧版失败不推断为超时', () => {
  const result = downloadFailure('response', 'standard');
  Object.assign(result.downloadTest, { source: 'test.invalid', attempts: 2, status: 503, delayMethod: 'TCP' });
  const html = renderToStaticMarkup(createElement(DownloadResultView, { node: { ...node('a'), ...result } }));
  for (const value of ['响应异常', 'HTTP 503', 'test.invalid', 'TCP', String(new Date().getFullYear())]) assert.ok(html.includes(value));
  assert.equal(formatDownloadSpeedText(-1), '失败');
  assert.match(renderToStaticMarkup(createElement(DownloadResultView, {node: {...node('a'), downloadSpeed: -1}})), /时间未知/);
});

test('F16 仅复测失败或未测节点，100 节点预估量为 1.46 GiB', () => {
  const nodes = Array.from({length: 100}, (_, i) => node(String(i)));
  nodes[0].downloadSpeed = -1;
  nodes[1].downloadSpeed = 123;
  assert.deepEqual(downloadScopes(nodes).failed, [nodes[0]]);
  assert.deepEqual(downloadScopes(nodes).untested, nodes.slice(2));
  const html = renderToStaticMarkup(createElement(DownloadTestModal, {
    nodes, single: false, method: 'CONNECT', coreRunning: false, onStart() {}, onClose() {},
  }));
  assert.match(html, /1.46 GiB/);
  assert.match(html, /跳过 CONNECT/);
});

test('F16 重启并重新聚合时保留时间和失败原因，同一 ID 指向不同端口则清除', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f16-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  const item = { ...node('a'), subscriptionId: 's' };
  const sub = { id: 's', name: 'S', type: 'local' as const, status: 'ok' as const,
    nodeCount: 1, updatedAt: '', nodes: [item] };
  store.saveSubscriptions([sub]);
  const result = downloadFailure('selection', 'light');
  store.saveNodes([{ ...item, ...result, delay: 10, delayMethod: 'TCP', delayTestedAt: 123 }]);
  const reopened = new StorageManager(dir);
  const manager = new SubscriptionManager(reopened, { getStatus: () => ({ running: false }) } as MihomoProcessManager);
  const [same] = await manager.reaggregateAndSyncCore();
  assert.deepEqual(same.downloadTest, result.downloadTest);
  assert.equal(same.delayTestedAt, 123);
  reopened.saveSubscriptions([{ ...sub, nodes: [{ ...item, port: 8090 }] }]);
  const [changed] = await manager.reaggregateAndSyncCore();
  assert.equal(changed.downloadTest, undefined);
  assert.equal(changed.downloadSpeed, undefined);
  assert.equal(changed.delayTestedAt, undefined);
});
