import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { inputKind, readIpList, validateIpImport } from '../../src/services/importer/ip-port';
import { detectProxyProtocol, importIpNodes } from '../../src/main/subscription/ip-nodes';
import { proxyNodeToMihomo } from '../../src/services/converter/mihomo-generator';
import { nodeToShareUri } from '../../src/services/converter/uri-serializer';
import { getNodeCountry } from '../../src/services/parser/country';
import { StorageManager } from '../../src/main/storage/store';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { fetchSubscription } from '../../src/main/subscription/fetcher';
import type { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import type { IpImport, ProxyNode } from '../../src/shared/types';

const fixed: IpImport = { mode: 'proxy', protocol: 'http', auth: 'inline' };
const auto: IpImport = { mode: 'proxy', protocol: 'auto', auth: 'inline' };
const templateOptions: IpImport = { mode: 'template', templateId: 'origin', useListPort: true };
const template: ProxyNode = {
  name: '母节点', id: 'origin', type: 'vless', server: 'origin.example.com', port: 443,
  protocolConfig: { uuid: '00000000-0000-4000-8000-000000000000', security: 'tls',
    network: 'ws', sni: 'tls.example.com', ws: { path: '/test', headers: { Host: 'host.example.com' } } },
  rawUri: 'vless://old@origin.example.com:443', delay: 88, downloadSpeed: 77, isAlive: true,
};
const core = { getStatus: () => ({ running: false }) } as MihomoProcessManager;

describe('IP + 端口导入', () => {
  it('用随附的 GeoIP 库识别字符串和数组记录，启动时补齐旧订阅及卡片国旗', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-ip-geo-'));
    try {
      const baseDir = path.join(dir, 'database');
      const runtime = path.join(dir, 'runtime');
      fs.mkdirSync(runtime);
      fs.copyFileSync(path.resolve('resources/rules/geoip.metadb'), path.join(runtime, 'geoip.metadb'));
      const { nodes } = await importIpNodes('64.188.29.191:8080\n8.8.8.8:443', 'pool', fixed, { baseDir });
      assert.deepEqual(nodes.map(n => getNodeCountry(n).countryCode), ['US', 'US']);
      assert.equal(nodes[0].country, '美国');

      const old = { ...nodes[0], country: undefined, countryCode: undefined, delay: 147 };
      const storage = new StorageManager(baseDir);
      storage.saveSubscriptions([{
        id: 'pool', name: '代理池', ipImport: fixed, type: 'local', status: 'ok',
        updatedAt: '', nodeCount: 1, nodes: [old],
      }]);
      storage.saveNodes([{ ...old, countryCode: 'GLOBAL' }, { ...old, id: 'manual', subscriptionId: undefined }]);
      const restored = new StorageManager(baseDir);
      assert.deepEqual(getNodeCountry(restored.getNodes()[0]), { countryCode: 'US', flag: '🇺🇸' });
      assert.equal(restored.getNodes()[0].delay, 147);
      assert.equal(restored.getNodes()[1].countryCode, undefined);
      assert.equal(restored.getSubscriptions()[0].nodes?.[0].countryCode, 'US');
      fs.unlinkSync(path.join(runtime, 'geoip.metadb'));
      const saved = new StorageManager(baseDir);
      assert.equal(saved.getNodes()[0].countryCode, 'US');
      assert.equal(saved.getSubscriptions()[0].nodes?.[0].countryCode, 'US');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('识别纯文本、Base64、IPv6、重复与错误行，不误判常规订阅', () => {
    const text = [
      '# comment', '// comment', '', '192.0.2.13:80', '192.0.2.13:80 # duplicate',
      '[2001:db8::1]:443', '[2001:db8:0::1]:443', '1111.11.1:8080', '10.1.0.1:65536',
      '1.2.3.4:0', '12.0.0.1:80xyz', '[bad]:500',
    ].join('\r\n');
    for (const content of [text, Buffer.from(text).toString('base64')]) {
      const result = readIpList(content);
      assert.equal(result.detected, true);
      assert.deepEqual(result.summary, { count: 2, invalid: 5, duplicates: 2, hasCredentials: false });
    }
    assert.equal(readIpList('proxies:\n  - name: Example').detected, false);
    assert.equal(readIpList('vless://id@example.org:80\nhttp://192.0.2.1:80').detected, false);
    assert.equal(inputKind('http://192.0.2.1:80', 'auto'), 'text');
    assert.equal(inputKind('http://192.0.2.1:80', 'standard'), 'remote');
    assert.equal(inputKind('https://192.0.2.1:443/list.txt', 'ip-port'), 'remote');
    assert.equal(inputKind('https://example.org/list', 'auto'), 'remote');
    assert.equal(inputKind('http://user:pass@example.org:80', 'auto'), 'text');
  });

  it('解析两种认证格式，保留显式协议，区分 TLS 和 SOCKS5', async () => {
    const list = [
      '192.0.2.1:80:alice:pass:word', 'alice:pass%3Aword@192.0.2.1:80',
      'https://alice:pass%3Aword@192.0.2.1:80', 'socks5://bob:test@[2001:db8::2]:1080',
    ].join('\n');
    const { nodes } = await importIpNodes(list, 's', fixed);
    assert.equal(nodes.length, 3);
    assert.equal(new Set(nodes.map(n => n.id)).size, 3);
    assert.equal(proxyNodeToMihomo(nodes[0]).password, 'pass:word');
    assert.equal(proxyNodeToMihomo(nodes[1]).tls, true);
    assert.equal(proxyNodeToMihomo(nodes[2]).type, 'socks5');
    assert.match(nodeToShareUri(nodes[2]), /^socks5:\/\/bob:test@\[2001:db8::2\]:1080/);
    assert.equal(nodes.some(n => n.name.includes('pass')), false);
    const shared = await importIpNodes(list, 's', { ...fixed, auth: 'shared', username: 'user', password: '123' });
    assert.equal(proxyNodeToMihomo(shared.nodes[2]).username, 'user');
    assert.throws(() => validateIpImport({ ...fixed, auth: 'shared' }), /账号/);
    assert.throws(() => validateIpImport({ ...fixed, protocol: 'ftp' }), /协议/);
    assert.deepEqual(validateIpImport({ ...fixed, password: 'unused' }), fixed);
  });

  it('母节点配置不变，正确导出新 IP，不继承旧测速，使用母端口时重新去重', async () => {
    const text = '192.0.2.8:8443\n192.0.2.8:2053';
    const { nodes } = await importIpNodes(text, 's', templateOptions, { template });
    assert.equal(nodes.length, 2);
    assert.equal(nodes[0].delay, undefined);
    assert.equal(nodes[0].downloadSpeed, undefined);
    assert.equal(nodes[0].rawUri, undefined);
    assert.equal(nodes[0].subscriptionId, 's');
    const config = proxyNodeToMihomo(nodes[0]);
    assert.equal(config.server, '192.0.2.8');
    assert.equal(config.port, 8443);
    assert.equal(config.servername, 'tls.example.com');
    assert.equal(config['ws-opts'].headers.Host, 'host.example.com');
    assert.equal(config['ws-opts'].path, '/test');
    assert.equal(config.tls, true);
    assert.match(nodeToShareUri(nodes[0]), /@192\.0\.2\.8:8443\?/);
    assert.equal(template.server, 'origin.example.com');
    assert.equal(template.delay, 88);
    const same = await importIpNodes(text, 's', { ...templateOptions, useListPort: false }, { template });
    assert.equal(same.nodes.length, 1);
    assert.equal(same.nodes[0].port, 443);
    await assert.rejects(importIpNodes(text, 's', templateOptions), /母节点/);
  });

  it('尾部密码中的井号不作为备注，避免在节点名称中展示密码', () => {
    const [item] = readIpList('192.0.2.1:8080:user:p#ss # 香港').rows;
    assert.equal(item.password, 'p#ss');
    assert.equal(item.label, '香港');
  });

  it('停止自动识别后关闭握手连接，不写入订阅和节点', { timeout: 4000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-ip-cancel-'));
    const controller = new AbortController();
    const server = net.createServer();
    const closed = new Promise<void>(resolve => server.once('connection', socket => {
      socket.once('close', () => resolve());
      socket.once('data', () => controller.abort());
    }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const storage = new StorageManager(dir);
      const manager = new SubscriptionManager(storage, core);
      const progress: number[] = [];
      await assert.rejects(manager.addSubscription({
        name: '取消测试', type: 'local', ipImport: auto,
        rawContent: 'http://192.0.2.1:8080\n127.0.0.1:' + (server.address() as net.AddressInfo).port,
      }, { signal: controller.signal, onProgress: done => progress.push(done) }), /已停止识别/);
      await closed;
      assert.deepEqual(progress, [0, 1]);
      assert.equal(storage.getSubscriptions().length, 0);
      assert.equal(storage.getNodes().length, 0);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('自动探测复用相同地址，跳过未识别项且不发送认证信息', async () => {
    const calls: unknown[] = [];
    const result = await importIpNodes('192.0.2.1:80:a:b\n192.0.2.1:80:c:d\n192.0.2.2:443\nhttp://192.0.2.3:3128', 's', auto, {
      detect: async entry => {
        calls.push(entry);
        return entry.port === 80 ? 'socks5' : undefined;
      },
    });
    assert.deepEqual(calls, [{ server: '192.0.2.1', port: 80 }, { server: '192.0.2.2', port: 443 }]);
    assert.equal(result.nodes.length, 3);
    assert.equal(result.skippedEndpoints, 1);
    assert.equal(result.nodes[0].type, 'socks5');
    assert.equal(result.nodes[2].type, 'http');
    await assert.rejects(importIpNodes('192.0.2.1:80', 's', auto, { detect: async () => undefined }), /指定/);
  });

  it('用回环代理验证 HTTP 认证响应、SOCKS5 协商和远程列表内网保护', async () => {
    let socks = false;
    let connections = 0;
    const server = net.createServer(socket => {
      connections++;
      socket.on('error', () => {});
      socket.once('data', data => {
        if (data[0] === 5 && socks) socket.end(Buffer.from([5, 2]));
        else if (!socks && data.toString().startsWith('CONNECT ')) socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        else socket.destroy();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = { server: '127.0.0.1', port: (server.address() as net.AddressInfo).port };
      assert.equal(await detectProxyProtocol(endpoint), 'http');
      socks = true;
      assert.equal(await detectProxyProtocol(endpoint), 'socks5');
      const before = connections;
      const result = await fetchSubscription({
        type: 'remote', id: 'sub', url: 'https://example.org/list', ipImport: auto,
        name: 'Test', status: 'ok', updatedAt: '', nodeCount: 0,
      }, { preparedSource: { success: true, nodes: [], rawText: '127.0.0.1:' + endpoint.port } });
      assert.equal(result.success, false);
      assert.equal(connections, before);
    } finally {
      server.close();
    }
  });

  it('本地持久化后刷新复用协议，原地址保留测速，空列表不覆盖已有节点', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-ip-test-'));
    try {
      const manager = new SubscriptionManager(new StorageManager(dir), core);
      fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
      const filePath = path.join(dir, 'profiles', 'pool.txt');
      fs.writeFileSync(filePath, '192.0.2.1:8080');
      const sub = await manager.addSubscription({
        name: '本地池', type: 'local', filePath, ipImport: fixed,
      });
      const storage = new StorageManager(dir);
      const reloaded = new SubscriptionManager(storage, core);
      assert.deepEqual(storage.getSubscriptions()[0].ipImport, fixed);
      const first = storage.getNodes()[0];
      storage.saveNodes([{ ...first, delay: 46 }]);
      fs.writeFileSync(sub.filePath!, '192.0.2.1:8080\n192.0.2.2:8080');
      assert.equal((await reloaded.updateSubscription(sub.id)).success, true);
      assert.equal(storage.getNodes()[0].id, first.id);
      assert.equal(storage.getNodes()[0].delay, 46);
      assert.equal(storage.getNodes().length, 2);
      fs.writeFileSync(sub.filePath!, '');
      assert.equal((await reloaded.updateSubscription(sub.id)).success, false);
      assert.equal(storage.getNodes().length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('取消读取远程订阅后不会重试或保存', { timeout: 4000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-ip-preview-'));
    const controller = new AbortController();
    const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return new Response('192.0.2.1:8080');
    });
    try {
      const storage = new StorageManager(dir);
      const manager = new SubscriptionManager(storage, core);
      const source = { name: '远程池', type: 'remote' as const, url: 'https://93.184.216.34/list' };
      await assert.rejects(manager.previewSource(source, controller.signal), /已停止读取/);
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(storage.getSubscriptions().length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('远程预览只拉取一次，后续更新重新读取，缺失母节点时保留已有结果', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-ip-test-'));
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => new Response('192.0.2.' + (++calls) + ':8443'));
    try {
      const storage = new StorageManager(dir);
      storage.saveNodes([template]);
      const manager = new SubscriptionManager(storage, core);
      const source = { name: '远程池', type: 'remote' as const, url: 'https://93.184.216.34/list' };
      const summary = await manager.previewSource(source);
      assert.equal(summary?.count, 1);
      assert.equal(storage.getSubscriptions().length, 0);
      const sub = await manager.addSubscription({ ...source, ipImport: templateOptions });
      assert.equal(calls, 1);
      assert.equal(sub.nodes?.[0].server, '192.0.2.1');
      assert.equal((await manager.updateSubscription(sub.id)).success, true);
      assert.equal(storage.getSubscriptions()[0].nodes?.[0].server, '192.0.2.2');
      storage.saveNodes(storage.getNodes().filter(n => n.id !== template.id));
      assert.equal((await manager.updateSubscription(sub.id)).success, false);
      assert.equal(storage.getSubscriptions()[0].nodes?.[0].server, '192.0.2.2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
