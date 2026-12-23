import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';

test('F07 Windows Electron 临时用户目录跨进程写入、恢复与删除', t => {
  const electron = path.resolve('node_modules/electron/dist/electron.exe');
  if (process.platform !== 'win32' || !fs.existsSync(electron)) return t.skip('需要 Windows Electron');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-f07-electron-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const probe = path.join(dir, 'probe.cjs');
  buildSync({ entryPoints: ['tests/fixtures/credential-probe.ts'], outfile: probe,
    platform: 'node', format: 'cjs', external: ['electron'], bundle: true });
  for (const phase of ['write', 'recover', 'removed']) {
    if (phase !== 'write') {
      for (const name of ['nodes.json', 'subscriptions.json']) {
        fs.writeFileSync(path.join(dir, 'database', name), 'truncated');
      }
    }
    const result = spawnSync(electron, ['--user-data-dir=' + path.join(dir, 'profile'), probe, phase],
      { windowsHide: true, timeout: 20000, encoding: 'utf8' });
    const report = path.join(dir, 'result.txt');
    const output = fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : result.stderr;
    assert.equal(result.status, 0, output);
    assert.ok(output.includes(phase + ' OK'), output);
  }
});
