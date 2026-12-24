/* global process, console */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { root, selectFiles, systemRunId } from './test-groups.mjs';

function run() {
  const [group = 'unit', ...args] = process.argv.slice(2);
  const list = args[0] === '--list';
  const files = selectFiles(group, list ? args.slice(1) : args);
  if (list) {
    console.log(files.join('\n'));
    return 0;
  }
  if (group === 'system') systemRunId(process.platform, process.env);
  if (group !== 'unit' && (process.platform !== 'win32' || !fs.existsSync(path.join(root, 'resources/mihomo/mihomo.exe')))) {
    throw new Error('Integration tests require Windows and resources/mihomo/mihomo.exe');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-'));
  try {
    const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    delete env.PSModulePath;
    const flags = ['--import', 'tsx'];
    if (group === 'unit') {
      env.ELECTRON_OVERRIDE_DIST_PATH = tmp;
      flags.push('--import', './tests/fixtures/offline.mjs');
    }
    const result = spawnSync(process.execPath, [...flags, '--test', '--test-concurrency=1', ...files], {
      cwd: root, stdio: 'inherit', env,
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

try {
  process.exitCode = run();
} catch (error) {
  console.error('[run-tests]', error.message);
  process.exitCode = 1;
}
