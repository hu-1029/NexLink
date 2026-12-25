import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Reader } from 'mmdb-lib';
import { validateMihomoConfig } from '../../src/main/core/config-validator';
import { MihomoProcessManager, mihomoManager } from '../../src/main/core/mihomo-process';
import { CoreUpdaterService } from '../../src/main/services/core-updater';
import { createIpCountryLookup } from '../../src/main/subscription/ip-geo';
import {
  geoIpDatabase as original,
  geoSiteDatabase as onlineSite,
  requiredSiteEntries as bundledSite,
  siteEntry as entry,
} from '../fixtures/geo-rules';
import { buildMihomoConfig } from '../../src/main/core/config-builder';
import { DEFAULT_SETTINGS } from '../../src/main/storage/store';

const metadata = new Reader(original).metadata;
const epochOffset = original.lastIndexOf('build_epoch') + 13;
const countryOffset = original.indexOf('Bus', metadata.searchTreeSize + 16) + 1;

// 仅修改测试副本中的构建时间和国家码，使查询可以区分同样大小的两个版本。
function geoIp(delta: number) {
  const bytes = Buffer.from(original);
  assert.equal(bytes.readUInt32BE(epochOffset), metadata.buildEpoch.getTime() / 1000);
  assert.equal(bytes.toString('ascii', countryOffset, countryOffset + 2), 'us');
  bytes.writeUInt32BE(bytes.readUInt32BE(epochOffset) + delta, epochOffset);
  bytes.write('ca', countryOffset);
  return bytes;
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-rules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtime');
  const resources = path.join(root, 'resources');
  const bundled = path.join(resources, 'rules');
  fs.mkdirSync(bundled, { recursive: true });
  fs.mkdirSync(runtime);
  const ip = path.join(runtime, 'geoip.metadb');
  const site = path.join(runtime, 'geosite.dat');
  const bundledIp = path.join(bundled, 'geoip.metadb');
  fs.writeFileSync(bundledIp, original);
  fs.writeFileSync(path.join(bundled, 'geosite.dat'), bundledSite);
  t.mock.method(mihomoManager, 'getRuntimeDir', () => runtime);
  t.mock.method(mihomoManager, 'getStatus', () => ({ running: false }));
  const restart = () => new MihomoProcessManager().initialize(runtime, resources);
  const lookup = () => createIpCountryLookup(path.join(root, 'database'))('8.8.8.8')?.countryCode;
  return { runtime, bundled, ip, site, bundledIp, restart, lookup };
}

test('F08 旧版无记录的运行库优先于打包时间，连续启动两次保留同大小和不同大小的新库', t => {
  const { ip, site, restart, lookup } = fixture(t);
  const next = geoIp(60);
  fs.writeFileSync(ip, next);
  fs.writeFileSync(site, onlineSite);
  for (const file of [ip, site]) fs.utimesSync(file, 1, 1);
  for (let i = 0; i < 2; i++) {
    restart();
    assert.equal(lookup(), 'CA');
    assert.ok(fs.readFileSync(ip).equals(next));
    assert.ok(fs.readFileSync(site).equals(onlineSite));
  }
});

test('F08 直接下载后连续启动两次仍使用新库，并能在没有内置库时恢复损坏文件', async t => {
  const { bundled, ip, site, restart, lookup } = fixture(t);
  restart();
  assert.equal(lookup(), 'US');
  const next = geoIp(3600);
  const result = await new CoreUpdaterService().updateGeoDatabases({
    fetchBuffer: async url => url.endsWith('.dat') ? onlineSite : next,
  });
  assert.ok(result.success, result.message);
  for (let i = 0; i < 2; i++) {
    restart();
    assert.ok(fs.readFileSync(site).equals(onlineSite));
    assert.ok(fs.readFileSync(ip).equals(next));
    assert.equal(lookup(), 'CA');
  }
  fs.renameSync(bundled, bundled + '-unavailable');
  fs.truncateSync(ip, 8);
  fs.truncateSync(site, onlineSite.length - 1);
  restart();
  assert.equal(lookup(), 'US');
  assert.ok(fs.readFileSync(ip).equals(original));
  assert.deepEqual(fs.readFileSync(site), bundledSite);
});

test('F08 确认内置构建版本更高才升级，保留旧库，摘要异常的备份不能用于恢复', t => {
  const { ip, bundledIp, restart, lookup } = fixture(t);
  restart();
  const next = geoIp(600);
  fs.writeFileSync(bundledIp, next);
  fs.utimesSync(bundledIp, 1, 1);
  restart();
  assert.equal(lookup(), 'CA');
  assert.ok(fs.readFileSync(ip + '.nexlink.bak').equals(original));
  const info = JSON.parse(fs.readFileSync(ip + '.nexlink.json', 'utf8'));
  assert.equal(info.source, 'bundled');
  assert.equal(info.buildEpoch, metadata.buildEpoch.getTime() + 600000);
  fs.writeFileSync(ip + '.nexlink.bak', geoIp(1200));
  fs.writeFileSync(ip, Buffer.alloc(next.length));
  restart();
  assert.ok(fs.readFileSync(ip).equals(next));
  fs.writeFileSync(bundledIp, 'broken');
  fs.writeFileSync(ip + '.nexlink.json', '{');
  restart();
  assert.ok(fs.readFileSync(ip).equals(next));
});

test('F08 热更新保留来源和可回退版本，原子替换后即使修改时间相同也使用新查询结果', async t => {
  const { ip, site, restart, lookup } = fixture(t);
  restart();
  fs.utimesSync(ip, 42, 42);
  assert.equal(lookup(), 'US');
  const next = geoIp(60);
  t.mock.method(mihomoManager, 'getStatus', () => ({ running: true, coreRunMode: 'sidecar' }));
  t.mock.method(mihomoManager.getApiClient(), 'updateGeoDatabases', async () => {
    fs.writeFileSync(ip + '.new', next);
    fs.utimesSync(ip + '.new', 42, 42);
    fs.renameSync(ip + '.new', ip);
    fs.writeFileSync(site, onlineSite);
    return { ok: true };
  });
  const result = await new CoreUpdaterService().updateGeoDatabases();
  assert.ok(result.success, result.message);
  for (let i = 0; i < 2; i++) {
    restart();
    assert.equal(lookup(), 'CA');
    assert.equal(JSON.parse(fs.readFileSync(ip + '.nexlink.json', 'utf8')).source, 'mihomo');
    assert.ok(fs.readFileSync(ip).equals(next));
    assert.ok(fs.readFileSync(site).equals(onlineSite));
  }
  assert.ok(fs.readFileSync(ip + '.nexlink.bak').equals(original));
  assert.deepEqual(fs.readFileSync(site + '.nexlink.bak'), bundledSite);
});

test('F08 热更新中断时还原被截断的本地库，拒绝并发更新', async t => {
  const { ip, site, restart } = fixture(t);
  restart();
  const updater = new CoreUpdaterService();
  t.mock.method(mihomoManager, 'getStatus', () => ({ running: true }));
  t.mock.method(mihomoManager.getApiClient(), 'updateGeoDatabases', async () => {
    fs.truncateSync(site, 4);
    fs.unlinkSync(ip);
    throw new Error('timeout');
  });
  const pending = updater.updateGeoDatabases();
  assert.match((await updater.updateGeoDatabases()).message, /正在更新/);
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(result.message, /已恢复/);
  assert.ok(fs.readFileSync(ip).equals(original));
  assert.deepEqual(fs.readFileSync(site), bundledSite);
});

test('F08 降级下载和截断的 GeoSite 不会替换任一运行库', async t => {
  const { ip, site, restart } = fixture(t);
  restart();
  for (const [db, dat] of [[geoIp(-60), onlineSite], [geoIp(60), onlineSite.subarray(0, -1)]]) {
    const result = await new CoreUpdaterService().updateGeoDatabases({
      fetchBuffer: async url => url.endsWith('.dat') ? dat : db,
    });
    assert.equal(result.success, false);
    assert.ok(fs.readFileSync(ip).equals(original));
    assert.deepEqual(fs.readFileSync(site), bundledSite);
  }
});

test('F08 第二个库写入失败时回滚第一个库，下一次可以重新提交', async t => {
  const { ip, site, runtime, restart, lookup } = fixture(t);
  restart();
  const next = geoIp(600);
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === site) throw new Error('模拟运行库被占用');
    return rename(from, to);
  });
  const updater = new CoreUpdaterService();
  const update = () => updater.updateGeoDatabases({ fetchBuffer: async url => url.endsWith('.dat') ? onlineSite : next });
  const failed = await update();
  failure.mock.restore();
  assert.equal(failed.success, false);
  assert.match(failed.message, /模拟运行库被占用/);
  restart();
  assert.ok(fs.readFileSync(ip).equals(original));
  assert.deepEqual(fs.readFileSync(site), bundledSite);
  assert.equal(lookup(), 'US');
  assert.equal(fs.readdirSync(runtime).some(name => name.includes('.tmp.')), false);
  assert.ok((await update()).success);
  restart();
  assert.equal(lookup(), 'CA');
});

test('F08 运行库缺失或损坏时恢复内置版，其他规则文件只补缺', t => {
  const { ip, site, bundled, runtime, restart } = fixture(t);
  const target = path.join(runtime, 'custom.list');
  fs.writeFileSync(path.join(bundled, 'custom.list'), 'initial');
  restart();
  assert.equal(fs.readFileSync(target, 'utf8'), 'initial');
  fs.writeFileSync(target, 'customized');
  fs.writeFileSync(site, Buffer.alloc(bundledSite.length, 0xff));
  fs.unlinkSync(ip);
  restart();
  assert.equal(fs.readFileSync(target, 'utf8'), 'customized');
  assert.ok(fs.readFileSync(ip).equals(original));
  assert.deepEqual(fs.readFileSync(site), bundledSite);
});

test('F08 升级时重新校验旧版已缓存的坏库，即使运行文件和内置文件均未变化', t => {
  const { site, bundled, restart } = fixture(t);
  const damaged = Buffer.from(bundledSite);
  damaged[damaged.indexOf('CATEGORY-ADS-ALL') + 'CATEGORY-ADS-ALL'.length] = 0;
  fs.writeFileSync(site, damaged);
  const legacyKey = (file: string) => {
    const s = fs.lstatSync(file, { bigint: true });
    return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join(':');
  };
  fs.writeFileSync(site + '.nexlink.json', JSON.stringify({
    source: 'existing',
    sha256: createHash('sha256').update(damaged).digest('hex'),
    checkedFiles: legacyKey(site) + '/' + legacyKey(path.join(bundled, 'geosite.dat')),
  }));
  restart();
  assert.deepEqual(fs.readFileSync(site), bundledSite);
  restart();
  assert.deepEqual(fs.readFileSync(site), bundledSite);
});

test('F08 已校验且未变更的规则库在下一次启动时不重复读取', t => {
  const { restart } = fixture(t);
  restart();
  const read = t.mock.method(fs, 'readFileSync');
  restart();
  assert.equal(read.mock.calls.filter(c => /\.(dat|metadb)$/.test(String(c.arguments[0]))).length, 0);
});

test('F08 隔离目录使用随附规则和真实 Mihomo 连续两次预检更新后新增的分组', async t => {
  const exe = path.resolve('resources/mihomo/mihomo.exe');
  const rules = path.resolve('resources/rules');
  if (process.platform !== 'win32' || !fs.existsSync(exe) ||
      !['geoip.metadb', 'geosite.dat'].every(name => fs.existsSync(path.join(rules, name)))) {
    return t.skip('需要 Windows 内核及完整的本地规则库');
  }
  const { runtime, bundled, ip, site, restart, lookup } = fixture(t);
  fs.cpSync(rules, bundled, { recursive: true });
  restart();
  const extra = Buffer.from(entry);
  extra.write('ZZ', 4);
  const dat = Buffer.concat([fs.readFileSync(site), extra]);
  const next = geoIp(600);
  const result = await new CoreUpdaterService().updateGeoDatabases({
    fetchBuffer: async url => url.endsWith('.dat') ? dat : next,
  });
  assert.ok(result.success, result.message);
  const config = path.join(runtime, 'probe.yaml');
  fs.writeFileSync(config, 'rules:\n  - GEOSITE,zz,DIRECT\n  - GEOSITE,cn,DIRECT\n  - GEOIP,CN,DIRECT\n  - MATCH,REJECT\n');
  for (let i = 0; i < 2; i++) {
    restart();
    const check = await validateMihomoConfig(exe, config, runtime);
    assert.ok(check.valid, check.error);
    assert.equal(lookup(), 'CA');
    assert.ok(fs.readFileSync(ip).equals(next));
    assert.ok(fs.readFileSync(site).equals(dat));
  }
});

test('F08 默认必需 GeoSite 分组名被等长篡改后，同步会恢复内置库并通过预检', async t => {
  const exe = path.resolve('resources/mihomo/mihomo.exe');
  const rules = path.resolve('resources/rules');
  if (process.platform !== 'win32' || !fs.existsSync(exe) ||
      !['geoip.metadb', 'geosite.dat'].every(name => fs.existsSync(path.join(rules, name)))) {
    return t.skip('需要 Windows 内核及完整的本地规则库');
  }
  const { runtime, bundled, site, restart } = fixture(t);
  fs.cpSync(rules, bundled, { recursive: true });
  restart();
  const config = path.join(runtime, 'default.yaml');
  const cfg = buildMihomoConfig({ nodes: [], settings: DEFAULT_SETTINGS, apiSecret: 'test' });
  fs.writeFileSync(
    config,
    cfg + '\ngeox-url:\n' + ['geoip', 'geosite', 'mmdb', 'asn'].map(k => `  ${k}: http://127.0.0.1:1/${k}`).join('\n') + '\n'
  );
  assert.equal((await validateMihomoConfig(exe, config, runtime)).valid, true);

  const bytes = fs.readFileSync(site);
  const offset = bytes.indexOf(Buffer.from('CATEGORY-ADS-ALL'));
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  fs.writeFileSync(site, bytes);

  for (let i = 0; i < 2; i++) {
    restart();
    assert.equal(fs.readFileSync(site).equals(bytes), false);
    assert.equal(JSON.parse(fs.readFileSync(site + '.nexlink.json', 'utf8')).source, 'bundled');
    const check = await validateMihomoConfig(exe, config, runtime);
    assert.ok(check.valid, check.error);
  }
});

test('F08 GeoSite 分组名完好但组内字段损坏时，同步会恢复备份或内置库并连续两次通过预检', async t => {
  const exe = path.resolve('resources/mihomo/mihomo.exe');
  const rules = path.resolve('resources/rules');
  if (process.platform !== 'win32' || !fs.existsSync(exe) ||
      !['geoip.metadb', 'geosite.dat'].every(name => fs.existsSync(path.join(rules, name)))) {
    return t.skip('需要 Windows 内核及完整的本地规则库');
  }
  const { runtime, bundled, site, restart } = fixture(t);
  fs.cpSync(rules, bundled, { recursive: true });
  restart();
  const config = path.join(runtime, 'default.yaml');
  const cfg = buildMihomoConfig({ nodes: [], settings: DEFAULT_SETTINGS, apiSecret: 'test' });
  fs.writeFileSync(
    config,
    cfg + '\ngeox-url:\n' + ['geoip', 'geosite', 'mmdb', 'asn'].map(k => `  ${k}: http://127.0.0.1:1/${k}`).join('\n') + '\n'
  );
  assert.equal((await validateMihomoConfig(exe, config, runtime)).valid, true);

  const validOriginal = fs.readFileSync(site);
  const bytes = Buffer.from(validOriginal);
  const offset = bytes.indexOf(Buffer.from('CATEGORY-ADS-ALL'));
  assert.ok(offset >= 0);
  const fieldIndex = offset + 'CATEGORY-ADS-ALL'.length;
  assert.equal(bytes[fieldIndex], 0x12);
  bytes[fieldIndex] = 0x00; // 分组名完好，首条规则字段损坏

  // 1) 无有效备份时应恢复内置库，连续两次同步均通过预检
  fs.writeFileSync(site, bytes);
  for (let i = 0; i < 2; i++) {
    restart();
    assert.equal(fs.readFileSync(site).equals(bytes), false);
    assert.equal(JSON.parse(fs.readFileSync(site + '.nexlink.json', 'utf8')).source, 'bundled');
    const check = await validateMihomoConfig(exe, config, runtime);
    assert.ok(check.valid, check.error);
  }

  // 2) 存在已验证的较新在线备份时，损坏运行库应优先从备份恢复而非退回内置库
  const extra = Buffer.from(entry);
  extra.write('ZZ', 4);
  const onlineDat = Buffer.concat([validOriginal, extra]);
  const nextIp = geoIp(600);
  const updated = await new CoreUpdaterService().updateGeoDatabases({
    fetchBuffer: async url => url.endsWith('.dat') ? onlineDat : nextIp,
  });
  assert.ok(updated.success, updated.message);
  // 再触发一次热更新写入 onlineDat -> backup（通过再次下载另一个有效库），然后模拟运行库组内字段损坏
  const extra2 = Buffer.from(entry);
  extra2.write('ZY', 4);
  const onlineDat2 = Buffer.concat([onlineDat, extra2]);
  const updated2 = await new CoreUpdaterService().updateGeoDatabases({
    fetchBuffer: async url => url.endsWith('.dat') ? onlineDat2 : geoIp(1200),
  });
  assert.ok(updated2.success, updated2.message);
  const damagedOnline = Buffer.from(onlineDat2);
  const onlineFieldIdx = damagedOnline.indexOf(Buffer.from('CATEGORY-ADS-ALL')) + 'CATEGORY-ADS-ALL'.length;
  assert.equal(damagedOnline[onlineFieldIdx], 0x12);
  damagedOnline[onlineFieldIdx] = 0x00;
  fs.writeFileSync(site, damagedOnline);

  restart();
  assert.equal(JSON.parse(fs.readFileSync(site + '.nexlink.json', 'utf8')).source, 'backup');
  assert.ok(fs.readFileSync(site).equals(onlineDat));
  assert.equal((await validateMihomoConfig(exe, config, runtime)).valid, true);
  // 3) 即使更新下载拿到组内字段损坏的 GeoSite，也必须直接拒绝覆盖
  const rejected = await new CoreUpdaterService().updateGeoDatabases({
    fetchBuffer: async url => url.endsWith('.dat') ? damagedOnline : geoIp(1800),
  });
  assert.equal(rejected.success, false);
  assert.ok(fs.readFileSync(site).equals(onlineDat));
});
