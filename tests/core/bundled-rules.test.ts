import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { offlinePreflight, verifyRules } from '../../scripts/verify-rules';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['geoip.metadb', 'geosite.dat']) {
    fs.copyFileSync(path.resolve('resources/rules', name), path.join(dir, name));
  }
  return dir;
}

test('F15 仅有锁定的两份数据库即可通过随包清单校验', t => {
  verifyRules(fixture(t), true);
});

test('F15 缺少任一默认库均中止，旧的可选库不能替代', t => {
  for (const name of ['geoip.metadb', 'geosite.dat']) {
    const dir = fixture(t);
    fs.renameSync(path.join(dir, name), path.join(dir, 'Country.mmdb'));
    assert.throws(() => verifyRules(dir), { message: /缺少普通文件.*(geoip\.metadb|geosite\.dat)/ });
  }
});

test('F15 同大小篡改和截断均无法通过 SHA-256 校验', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'geosite.dat');
  const data = fs.readFileSync(file);
  data[data.length - 1] ^= 1;
  fs.writeFileSync(file, data);
  assert.throws(() => verifyRules(dir), /geosite\.dat.*SHA-256/);
  fs.truncateSync(file, 0);
  assert.throws(() => verifyRules(dir), /geosite\.dat.*SHA-256/);
});

test('F15 开发机可保留额外资源，成品包拒绝携带清单外文件', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'geoip.dat'), 'optional');
  verifyRules(dir);
  assert.throws(() => verifyRules(dir, true), /清单外/);
});

test('F15 空用户目录使用默认规则和真实 Windows 内核通过离线预检',
  { skip: process.platform !== 'win32' }, () => offlinePreflight(path.resolve('resources')));
