import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { readIpList } from '../../src/services/importer/ip-port';
import type { IpImport, ProxyNode } from '../../src/shared/types';

const remote = { name: '远程', type: 'remote' as const, url: 'https://93.184.216.34/list' };
const template: ProxyNode = { id: 'origin', name: '母节点', server: '192.0.2.10', port: 443, type: 'http' };
const useTemplate: IpImport = { mode: 'template', templateId: template.id, useListPort: false };
const useList: IpImport = { ...useTemplate, useListPort: true };
const ports = '192.0.2.1:8443\n192.0.2.1:2053';
const mixed = [ports, 'http://192.0.2.1:8443', '192.0.2.1:8443:foo:bar',
  '192.0.2.1:8443:foo:secret', '192.0.2.1:8443', 'bad'].join('\n');

function setup(t: TestContext, data = ports) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StorageManager(dir);
  store.saveNodes([template]);
  const manager = new SubscriptionManager(store, { getStatus: () => ({ running: false }) } as MihomoProcessManager);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(data));
  fs.mkdirSync(path.join(dir, 'profiles'));
  const filePath = path.join(dir, 'profiles', 'pool.txt');
  fs.writeFileSync(filePath, data);
  return { store, manager, fetch, file: { type: 'local' as const, name: '文件', filePath } };
}

for (const kind of ['remote', 'file'] as const) {
  test('F11 ' + kind + ' 切换端口策略，动态来源变化后仍导入预览的原始内容', async t => {
    const { manager, fetch, file } = setup(t);
    const source = kind === 'file' ? file : remote;
    const preview = await manager.previewSource(source);
    assert.equal(preview?.count, 2);
    const { previewId } = preview;
    fs.writeFileSync(file.filePath, '192.0.2.99:8080');
    fetch.mock.mockImplementation(async () => new Response('192.0.2.99:8080'));
    for (const option of [useList, useTemplate, useList, useTemplate]) {
      const summary = manager.previewIpOptions(previewId, option);
      assert.deepEqual(summary, readIpList(ports, option, 443).summary);
      assert.equal(summary?.count, option.useListPort ? 2 : 1);
    }
    const sub = await manager.addSubscription({ ...source, ipImport: useTemplate }, undefined, previewId);
    assert.deepEqual(sub.nodes?.map(n => [n.server, n.port]), [['192.0.2.1', 443]]);
    assert.equal('previewId' in sub, false);
    assert.equal(manager.previewIpOptions(previewId, useList), null);
    assert.equal(fetch.mock.callCount(), kind === 'file' ? 0 : 1);
  });
}

test('F11 三种来源的协议、认证和模板选项统计与实际导入一致，预览不带原文或凭据', async t => {
  const { manager, file, fetch } = setup(t, mixed);
  const cases: [IpImport, number][] = [
    [{ mode: 'proxy', protocol: 'http', auth: 'inline' }, 4],
    [{ mode: 'proxy', protocol: 'http', auth: 'none' }, 2],
    [{ mode: 'proxy', protocol: 'http', auth: 'shared', username: 'shared-user', password: 'secret' }, 2],
    [{ mode: 'proxy', protocol: 'https', auth: 'inline' }, 5],
    [{ mode: 'proxy', protocol: 'socks5', auth: 'none' }, 3],
    [useList, 2], [useTemplate, 1],
  ];
  for (const [ipImport, count] of cases) {
    const expected = { count, duplicates: 6 - count, invalid: 1, hasCredentials: true };
    assert.deepEqual(readIpList(mixed, ipImport, 443).summary, expected);
    for (const source of [remote, file, { type: 'local' as const, name: '粘贴', rawContent: mixed }]) {
      const preview = 'rawContent' in source ? null : await manager.previewSource(source);
      if (preview) {
        assert.doesNotMatch(JSON.stringify(preview), /192\.0|foo|secret|rawText/);
        assert.deepEqual(manager.previewIpOptions(preview.previewId, ipImport), expected);
      } else assert.ok('rawContent' in source);
      const sub = await manager.addSubscription({ ...source, ipImport }, undefined, preview?.previewId);
      assert.equal(sub.nodeCount, count);
      if (ipImport.mode === 'proxy' && ipImport.auth === 'shared') {
        assert.ok(sub.nodes?.every(n => n.protocolConfig && 'username' in n.protocolConfig &&
          n.protocolConfig.username === 'shared-user'));
      }
    }
  }
  assert.equal(fetch.mock.callCount(), cases.length);
});

test('F11 同地址的新预览替换旧预览，旧编号、其他地址与过期编号不能触发隐式重读', async t => {
  const { manager, store, fetch } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await manager.previewSource(remote);
  const second = await manager.previewSource(remote);
  assert.ok(first && second && first.previewId !== second.previewId);
  const data = { ...remote, ipImport: useTemplate };
  assert.equal(manager.previewIpOptions(first.previewId, useTemplate), null);
  await assert.rejects(manager.addSubscription(data, undefined, first.previewId), /预览已失效/);
  await assert.rejects(manager.addSubscription({ ...data, url: remote.url + '2' }, undefined, second.previewId), /预览已失效/);
  t.mock.timers.tick(120001);
  assert.equal(manager.previewIpOptions(second.previewId, useTemplate), null);
  await assert.rejects(manager.addSubscription(data, undefined, second.previewId), /预览已失效/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(store.getSubscriptions().length, 0);
});

test('F11 母节点被移除时不使用列表端口兜底，修正选项可以复用之前的读取', async t => {
  const { manager, store, fetch } = setup(t);
  const preview = await manager.previewSource(remote);
  assert.ok(preview);
  store.saveNodes([]);
  assert.throws(() => manager.previewIpOptions(preview.previewId, useTemplate), /母节点/);
  await assert.rejects(manager.addSubscription({ ...remote, ipImport: useTemplate }, undefined, preview.previewId), /母节点/);
  const ipImport: IpImport = { mode: 'proxy', protocol: 'http', auth: 'none' };
  assert.equal(manager.previewIpOptions(preview.previewId, ipImport)?.count, 2);
  assert.equal((await manager.addSubscription({ ...remote, ipImport }, undefined, preview.previewId)).nodeCount, 2);
  assert.equal(fetch.mock.callCount(), 1);
});

test('F11 手动指定 IP 格式可以预览混合内容，自动识别仍支持常规订阅', async t => {
  const { manager, file } = setup(t, ports + '\ntrojan://demo@192.0.2.2:443#test');
  assert.equal(await manager.previewSource(file), null);
  const preview = await manager.previewSource(file, undefined, true);
  assert.ok(preview);
  assert.equal(preview.invalid, 1);
  assert.equal(manager.previewIpOptions(preview.previewId, useTemplate)?.count, 1);
  const added = await manager.addSubscription({ ...file, ipImport: useTemplate }, undefined, preview.previewId);
  assert.equal(added.nodeCount, 1);
});
