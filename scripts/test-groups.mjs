import fs from 'node:fs';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const groups = JSON.parse(fs.readFileSync(path.join(root, 'tests/groups.json'), 'utf8'));
export const discovered = fs.readdirSync(path.join(root, 'tests'), { recursive: true })
  .filter(file => file.endsWith('.test.ts'))
  .map(file => 'tests/' + file.replaceAll('\\', '/'));

export function selectFiles(group, args, manifest = groups, files = discovered) {
  const names = ['unit', 'loopback', 'system'];
  if (!names.includes(group)) throw new Error(`Unknown test group: ${group}`);
  const remaining = new Set(files);
  for (const name of names) {
    for (const file of manifest[name]) {
      if (!remaining.delete(file)) throw new Error(`Duplicate or missing test: ${file}`);
    }
  }
  if (remaining.size) throw new Error(`Assign new tests in tests/groups.json: ${[...remaining]}`);
  const selected = args.length ? args.map(arg => {
    const fullPath = path.resolve(root, arg.replaceAll('\\', '/'));
    return path.relative(root, fullPath).replaceAll('\\', '/');
  }) : manifest[group];
  for (const file of selected) {
    if (!manifest[group].includes(file)) throw new Error(`Outside test group "${group}": ${file}`);
  }
  if (!selected.length) throw new Error(`Empty test group: ${group}`);
  return selected;
}

export function requireSystemRunner(platform, env) {
  if (platform !== 'win32' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || !/^[a-f0-9]{32}$/.test(env.NEXLINK_SYSTEM_RUN_ID ?? '')) {
    throw new Error('System tests require the isolated Windows job in .github/workflows/system-tests.yml');
  }
}

export function systemRunId(platform, env) {
  requireSystemRunner(platform, env);
  const id = env.NEXLINK_SYSTEM_RUN_ID;
  const baseline = path.join(env.RUNNER_TEMP, 'nexlink-' + id, 'before.json');
  if (!fs.existsSync(baseline)) throw new Error('Missing system test baseline');
  return id;
}
