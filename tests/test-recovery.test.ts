import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('F17 异常退出后只清理本次测试残留，报告差异并返回失败', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseline = path.join(dir, 'before.json');
  fs.writeFileSync(baseline, JSON.stringify({ ProxyEnable: 'old', Routes: 'same' }));
  const crash = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    fs.writeFileSync('registry.txt', 'fixture');
    fs.mkdirSync('acl');
    fs.writeFileSync('acl/mihomo.exe', 'fixture');
    process.exit(42);
  `], { cwd: dir });
  assert.equal(crash.status, 42);

  // Replace registry and Program Files with ordinary temporary paths.
  const recover = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    . ./scripts/test-state.ps1
    function Get-TestState { return @{ ProxyEnable = 'new'; Routes = 'same' } }
    $dir = $env:NEXLINK_RECOVERY_FIXTURE
    Complete-TestRun $dir (Join-Path $dir registry.txt) (Join-Path $dir acl)
  `], { encoding: 'utf8', windowsHide: true, env: { ...process.env, NEXLINK_RECOVERY_FIXTURE: dir } });
  const failed = recover();
  assert.equal(failed.status, 1, failed.stderr);
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, ''));
  assert.deepEqual(read('diff.json'), {
    Leftovers: ['RegistryFixture', 'AclFixture'], CleanupFailed: [], Changed: ['ProxyEnable'],
  });
  assert.equal(fs.existsSync(path.join(dir, 'registry.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'acl')), false);
  assert.equal(read('before.json').ProxyEnable, 'old');
  assert.equal(read('after.json').ProxyEnable, 'new');

  fs.copyFileSync(path.join(dir, 'after.json'), baseline);
  const clean = recover();
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(read('diff.json'), { Leftovers: [], CleanupFailed: [], Changed: [] });
});
