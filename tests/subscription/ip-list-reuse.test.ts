import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importIpRows, readIpList, readIpListAsync, summarizeIpList } from '../../src/services/importer/ip-port';
import { importIpNodes } from '../../src/main/subscription/ip-nodes';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { StorageManager } from '../../src/main/storage/store';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import type { IpImport } from '../../src/shared/types';

const http: IpImport = { mode: 'proxy', protocol: 'http', auth: 'none' };
const large = Array.from({ length: 25000 }, (_, i) => '192.0.2.1:' + (10000 + i)).join('\n');

test('F12 25,000 行的首次统计可直接复用，导入保留全部地址和端口顺序', async () => {
  const list = await readIpListAsync(large);
  assert.ok(list?.detected);
  const summary = summarizeIpList(list, http);
  assert.equal(summary, list.summary);
  assert.deepEqual(summary, { count: 25000, duplicates: 0, invalid: 0, hasCredentials: false });
  const result = await importIpNodes(list, 'pool', http);
  assert.equal(result.skippedEndpoints, 0);
  assert.equal(result.nodes.length, summary.count);
  assert.ok(result.nodes.every((node, i) => node.server === '192.0.2.1' && node.port === 10000 + i));
});

test('F12 切换协议、认证和端口时，缓存与直接导入的统计、顺序、备注和凭据一致', async () => {
  const raw = [
    '# comment', 'bad', '192.0.2.1:80 # first', '192.0.2.1:80 # duplicate',
    'http://192.0.2.1:80', 'https://192.0.2.1:80', '192.0.2.1:80:user:a#b # label',
    '192.0.2.1:80:user:other', 'socks5://u:p@[2001:db8::1]:443',
    '[2001:db8:0::1]:443', '[2001:db8::1]:8443', '192.0.2.1:8080',
  ].join('\r\n');
  const options: IpImport[] = [
    { mode: 'template', templateId: 't', useListPort: true },
    { mode: 'template', templateId: 't', useListPort: false },
  ];
  for (const protocol of ['auto', 'http', 'https', 'socks5'] as const) {
    options.push({ mode: 'proxy', protocol, auth: 'inline' }, { mode: 'proxy', protocol, auth: 'none' },
      { mode: 'proxy', protocol, auth: 'shared', username: 'shared', password: 'a:b#c' });
  }
  for (const text of [raw, Buffer.from(raw).toString('base64')]) {
    const list = await readIpListAsync(text);
    assert.ok(list);
    const original = structuredClone(list);
    for (const config of options) {
      const direct = readIpList(text, config, 443);
      assert.deepEqual(summarizeIpList(list, config, 443), direct.summary);
      assert.deepEqual(importIpRows(list, config, 443), direct.rows);
      assert.equal(direct.rows[0].label, 'first');
    }
    assert.deepEqual(list, original);
  }
});

test('F12 分批扫描跨批次去重，保留第一条备注并正确识别末尾的常规订阅', async () => {
  const text = large + '\n192.0.2.1:10000 # later\ntrojan://test@192.0.2.1:443';
  const list = await readIpListAsync(text);
  assert.ok(list);
  assert.deepEqual(list.summary, { count: 25000, duplicates: 1, invalid: 1, hasCredentials: false });
  assert.equal(list.rows[0].label, undefined);
  assert.equal(list.detected, false);
});

test('F12 新输入取消大列表解析，旧任务不发布部分结果', async () => {
  const controller = new AbortController();
  const previous = readIpListAsync(large, controller.signal);
  controller.abort();
  const latest = readIpList('192.0.2.2:443');
  assert.equal(await previous, undefined);
  assert.equal(latest.summary.count, 1);
  assert.equal(latest.rows[0].port, 443);
});

test('F12 文件预览、修改统一密码、切换模板和确认导入合计只拆分一次正文', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  store.saveNodes([{ id: 't', name: 'T', type: 'http', server: '192.0.2.3', port: 443 }]);
  const manager = new SubscriptionManager(store, { getStatus: () => ({ running: false }) } as MihomoProcessManager);
  const filePath = path.join(dir, 'profiles', 'list.txt');
  fs.mkdirSync(path.dirname(filePath));
  const content = '192.0.2.1:8443:user:pw\n192.0.2.1:2053\n192.0.2.1:8443';
  fs.writeFileSync(filePath, content);
  const source = { type: 'local' as const, name: 'pool', filePath };
  const split = t.mock.method(RegExp.prototype, Symbol.split);
  const preview = await manager.previewSource(source);
  assert.ok(preview);
  const options: IpImport = { ...http, auth: 'shared', username: 'shared', password: '' };
  for (const ch of 'fixture') {
    options.password += ch;
    assert.equal(manager.previewIpOptions(preview.previewId, options)?.count, 2);
  }
  assert.equal(manager.previewIpOptions(preview.previewId, {
    mode: 'template', templateId: 't', useListPort: false,
  })?.count, 1);
  const added = await manager.addSubscription({ ...source, ipImport: options }, undefined, preview.previewId);
  assert.equal(split.mock.calls.filter(c => c.arguments[0] === content).length, 1);
  assert.equal(added.nodeCount, 2);
  assert.ok(added.nodes?.every(n => n.protocolConfig && 'password' in n.protocolConfig && n.protocolConfig.password === 'fixture'));
});
