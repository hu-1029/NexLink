import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StorageManager } from '../../src/main/storage/store';
import type { KeyProtection } from '../../src/main/storage/private-files';
import { SubscriptionManager } from '../../src/main/subscription/manager';
import { MihomoProcessManager } from '../../src/main/core/mihomo-process';
import { MihomoLogBuffer } from '../../src/main/core/log-buffer';

const marker = 'NexLink_F07_Synthetic_Only';
const source = 'trojan://' + marker + '@192.0.2.1:443#Test';
const core = { getStatus: () => ({ running: false }) } as MihomoProcessManager;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f07-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 仅模拟操作系统密钥托管，文件读写和加解密均调用项目实现。
  const secrets = new Map<string, string>();
  const protection: KeyProtection = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => {
      const handle = 'test-' + secrets.size;
      secrets.set(handle, value);
      return Buffer.from(handle);
    },
    decryptStringAsync: async bytes => {
      const result = secrets.get(bytes.toString());
      if (!result) throw new Error('无法解锁');
      return { result, shouldReEncrypt: false };
    },
  };
  const file = (name: string) => path.join(dir, name);
  const open = async () => {
    const store = new StorageManager();
    await store.initializeProtected(dir, protection);
    return store;
  };
  const clean = () => {
    for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (fs.statSync(file(name)).isFile()) assert.ok(!fs.readFileSync(file(name)).includes(marker), name);
    }
  };
  return { dir, file, protection, open, clean };
}

test('F07 旧库、明文备份及已登记的独占缓存迁移，删除后从镜像恢复也不会找回凭据', async t => {
  const { dir, file, open, clean } = fixture(t);
  const legacy = new StorageManager(dir);
  const generated = 'sub-123-abcd.txt';
  fs.mkdirSync(file('profiles'));
  const cache = file('profiles/' + generated);
  fs.writeFileSync(cache, source);
  const stat = fs.lstatSync(cache, { bigint: true });
  const stamp = [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':');
  const added = await new SubscriptionManager(legacy, core).addSubscription({ name: 'A', type: 'local', filePath: cache });
  legacy.saveSubscriptions([{ ...added, rawContent: source, managedCache: { fileName: generated, stamp } }]);
  fs.writeFileSync(file('subscriptions.json.bak.tmp_1798000000000_1234_abc123'), source);
  fs.writeFileSync(file('nodes.json.tmp_1798000000000_1234_abc123'), source);
  fs.writeFileSync(file('nodes.json.tmp_notes'), 'keep');
  for (const name of ['subscriptions.json', 'nodes.json']) {
    fs.copyFileSync(file(name), file(name + '.bak'));
    assert.ok(fs.readFileSync(file(name)).includes(marker));
  }
  const store = await open();
  assert.equal(fs.readFileSync(file('nodes.json.tmp_notes'), 'utf8'), 'keep');
  const manager = new SubscriptionManager(store, core);
  manager.migrateManagedCaches();
  assert.equal(fs.existsSync(cache), false);
  assert.equal((await manager.updateSubscription(added.id)).success, true);
  assert.ok(JSON.stringify(store.getNodes()).includes(marker));
  clean();
  const stale = store.getNodes();
  await manager.deleteSubscription(added.id);
  await store.saveNodesAsync(stale);
  assert.deepEqual(store.getNodes(), []);
  clean();
  fs.unlinkSync(file('subscriptions.json'));
  fs.writeFileSync(file('nodes.json'), 'interrupted');
  const restored = await open();
  assert.deepEqual(restored.getSubscriptions(), []);
  assert.deepEqual(restored.getNodes(), []);
  clean();
});

test('F07 新粘贴不产生文本缓存，密钥及数据主文件损坏可恢复，退出刷盘不回退', async t => {
  const { file, open, clean } = fixture(t);
  const store = await open();
  const added = await new SubscriptionManager(store, core).addSubscription({ name: 'A', type: 'local', rawContent: source });
  assert.equal(added.filePath, undefined);
  assert.equal(added.status, 'ok');
  assert.equal(fs.existsSync(file('profiles')), false);
  const pending = store.saveNodesAsync(store.getNodes().map(n => ({ ...n, delay: 44 })));
  store.flushAllSync();
  await pending;
  clean();
  for (const name of ['nodes.json', 'subscriptions.json', 'credentials.key']) fs.writeFileSync(file(name), 'truncated');
  const recovered = await open();
  assert.equal(recovered.getNodes()[0].delay, 44);
  assert.equal(recovered.getSubscriptions()[0].rawContent, source);
  assert.equal((await new SubscriptionManager(recovered, core).updateSubscription(added.id)).success, true);
  clean();
});

test('F07 删除订阅后、写节点前中断，重启修复节点库和镜像，其他订阅仍可用', async t => {
  const { open, file, clean } = fixture(t);
  const store = await open();
  const manager = new SubscriptionManager(store, core);
  const a = await manager.addSubscription({ name: 'A', type: 'local', rawContent: source });
  const b = await manager.addSubscription({ name: 'B', type: 'local', rawContent: source.replace(marker, 'other') });
  const old = fs.readFileSync(file('subscriptions.json'));
  store.saveSubscriptions(store.getSubscriptions().filter(s => s.id !== a.id));
  fs.writeFileSync(file('subscriptions.json.bak'), old);
  const recovered = await open();
  assert.deepEqual(recovered.getNodes().map(n => n.subscriptionId), [b.id]);
  assert.ok(!JSON.stringify(recovered.getData()).includes(marker));
  fs.unlinkSync(file('subscriptions.json'));
  fs.unlinkSync(file('nodes.json'));
  assert.ok(!JSON.stringify((await open()).getData()).includes(marker));
  clean();
});

test('F07 保护不可用或密钥无法解锁时禁止回退明文、覆盖原库', async t => {
  const { dir, protection, file, open } = fixture(t);
  const store = await open();
  await new SubscriptionManager(store, core).addSubscription({ name: 'A', type: 'local', rawContent: source });
  const original = fs.readFileSync(file('subscriptions.json'));
  await assert.rejects(new StorageManager().initializeProtected(dir, {
    ...protection, isAsyncEncryptionAvailable: async () => false,
  }));
  await assert.rejects(new StorageManager().initializeProtected(dir, {
    ...protection, decryptStringAsync: async () => { throw new Error(); },
  }));
  assert.throws(() => new StorageManager(dir));
  assert.deepEqual(fs.readFileSync(file('subscriptions.json')), original);
  fs.unlinkSync(file('credentials.key'));
  assert.throws(() => new StorageManager(dir));
  fs.unlinkSync(file('credentials.key.bak'));
  fs.writeFileSync(file('subscriptions.json.bak'), '[]');
  await assert.rejects(open());
  assert.deepEqual(fs.readFileSync(file('subscriptions.json')), original);
  assert.equal(fs.existsSync(file('credentials.key')), false);
});

test('F07 只有节点库的历史安装保留节点，未登记的本地文件不自动删除', async t => {
  const { file, open } = fixture(t);
  fs.writeFileSync(file('nodes.json'), JSON.stringify([{
    id: 'old', name: 'A', type: 'http', server: '192.0.2.1', port: 80, subscriptionId: 'unknown',
  }]));
  const store = await open();
  assert.equal(store.getNodes()[0].id, 'old');
  fs.mkdirSync(file('profiles'));
  const input = file('profiles/sub-123-abcd.txt');
  fs.writeFileSync(input, source);
  store.saveSubscriptions([{
    id: 'unknown', name: 'A', type: 'local', filePath: input, rawContent: source,
    updatedAt: '', status: 'ok', nodeCount: 1,
  }]);
  const manager = new SubscriptionManager(store, core);
  manager.migrateManagedCaches();
  await manager.deleteSubscription('unknown');
  assert.equal(fs.readFileSync(input, 'utf8'), source);
});

test('F07 普通订阅同步省略完整地址、正文、节点副本和统一账号，日志隐藏链接及认证字段', async t => {
  const { open, clean } = fixture(t);
  const store = await open();
  store.saveSubscriptions([{
    type: 'remote', name: 'A', id: 'a', url: 'https://example.org/sub?token=' + marker,
    updatedAt: '', status: 'ok', nodeCount: 0, rawContent: source, nodes: [], errorMessage: '错误 ' + source,
    ipImport: { mode: 'proxy', protocol: 'http', auth: 'shared', username: marker, password: marker },
  }]);
  const data = store.getRendererData();
  assert.equal(data.subscriptions[0].url, 'https://example.org/…');
  assert.equal(data.subscriptions[0].nodes, undefined);
  assert.ok(!JSON.stringify(data).includes(marker));
  const logs = new MihomoLogBuffer();
  logs.pushLog('error', source);
  logs.pushLog('warn', 'Authorization: Bearer ' + marker);
  assert.ok(!JSON.stringify(logs.getLogs()).includes(marker));
  assert.ok(!logs.parseLogLine('url=https://example.org/' + marker)?.message.includes(marker));
  clean();
});

test('F07 重启清理客户端残留运行配置，保留用户规则', t => {
  const { dir, file, clean } = fixture(t);
  fs.mkdirSync(file('runtime'));
  for (const name of ['config.yaml', 'config.test.yaml', 'config.pending.yaml']) {
    fs.writeFileSync(file('runtime/' + name), source);
  }
  fs.writeFileSync(file('runtime/custom.yaml'), 'keep');
  new MihomoProcessManager().initialize(dir, file('resources'));
  clean();
  assert.equal(fs.readFileSync(file('runtime/custom.yaml'), 'utf8'), 'keep');
});
