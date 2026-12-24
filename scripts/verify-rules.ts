import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMihomoConfig } from '../src/main/core/config-builder';
import { syncRules } from '../src/main/core/rule-files';
import { DEFAULT_SETTINGS } from '../src/main/storage/store';
import manifest from '../resources/rules-manifest.json';

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), '..');
const source = path.join(root, 'resources');
const names = ['geoip.metadb', 'geosite.dat'] as const;
const core = 'mihomo/mihomo.exe';

function digest(file: string) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`缺少普通文件 ${file}，请从同一版本恢复资源后重试`);
  }
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 以源码清单为准，不能仅用包内清单校验包内文件。
export function verifyRules(dir: string, exact = false) {
  assert.deepEqual(Object.keys(manifest).sort(), names, '默认规则清单不完整');
  for (const name of names) {
    const { version, sha256 } = manifest[name];
    assert.ok(version, `${name} 缺少版本`);
    assert.equal(digest(path.join(dir, name)), sha256, `${name} (${version}) SHA-256 不匹配，请恢复对应版本`);
  }
  if (exact) assert.deepEqual(fs.readdirSync(dir).sort(), names, '发布包规则目录包含清单外的文件');
}

function isolated(run: (dir: string) => void) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-preflight-'));
  try {
    run(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function offlinePreflight(resources: string) {
  if (process.platform !== 'win32') throw new Error('离线预检必须使用 Windows 版 Mihomo');
  isolated(user => {
    // 只提供随包资源，避免旧运行库、用户内核和开发机的可选库掩盖缺失。
    const bundled = path.join(user, 'bundled');
    const runtime = path.join(user, 'runtime');
    fs.mkdirSync(bundled);
    fs.mkdirSync(runtime);
    for (const name of names) {
      fs.copyFileSync(path.join(resources, 'rules', name), path.join(bundled, name));
    }
    syncRules(bundled, runtime);
    verifyRules(runtime);
    const file = path.join(runtime, 'config.yaml');
    const config = buildMihomoConfig({ settings: DEFAULT_SETTINGS, nodes: [], apiSecret: 'offline-check' });
    // 保留默认分流和 DNS 设置。即便内核尝试补库，也只能访问本机无服务端口。
    const urls = ['geoip', 'geosite', 'mmdb', 'asn'].map(key => `  ${key}: http://127.0.0.1:1/${key}`);
    fs.writeFileSync(file, [config, 'geox-url:', ...urls, ''].join('\n'));
    const output = execFileSync(path.join(resources, core), ['-t', '-d', runtime, '-f', file], {
      cwd: runtime, windowsHide: true, timeout: 30000, encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, USERPROFILE: user, HOME: user, TEMP: user, TMP: user },
    });
    assert.doesNotMatch(output, /start download/i, '离线预检触发规则下载');
    verifyRules(runtime);
  });
}

async function verifyPackages(out: string) {
  const { getPath7za } = await import('app-builder-lib/out/toolsets/7zip.js');
  const sevenZip = await getPath7za();
  const coreHash = digest(path.join(source, core));
  for (const kind of ['Setup', 'Portable']) {
    const file = path.join(out, `Windows-NexLink-${kind}.exe`);
    isolated(dir => {
      // NSIS 外壳中嵌入的 x64 应用为 7z，直接提取，不执行安装器。
      execFileSync(sevenZip, ['x', '-t7z', '-y', '-o' + dir, file,
        'resources/resources/rules/*', 'resources/resources/rules-manifest.json',
        'resources/resources/mihomo/mihomo.exe'], { windowsHide: true, timeout: 120000 });
      const resources = path.join(dir, 'resources', 'resources');
      assert.equal(digest(path.join(resources, core)), coreHash, `${kind} 内核与构建输入不一致`);
      assert.equal(digest(path.join(resources, 'rules-manifest.json')),
        digest(path.join(source, 'rules-manifest.json')), `${kind} 规则清单与构建输入不一致`);
      verifyRules(path.join(resources, 'rules'), true);
      offlinePreflight(resources);
      console.log(`[rules] ${kind} 资源清单、内核摘要和空目录离线预检通过`);
    });
  }
}

if (process.argv[1] && path.relative(process.argv[1], script) === '') {
  verifyRules(path.join(source, 'rules'));
  for (const name of names) console.log('[rules]', name, manifest[name].version, manifest[name].sha256);
  const [mode, output] = process.argv.slice(2);
  if (mode === '--packages') await verifyPackages(path.resolve(output || 'release'));
  else if (mode === '--offline') {
    offlinePreflight(source);
    console.log('[rules] 默认配置空目录离线预检通过');
  } else if (mode) throw new Error(`未知校验选项 ${mode}`);
}
