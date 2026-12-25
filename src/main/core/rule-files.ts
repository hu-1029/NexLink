import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Reader } from 'mmdb-lib';

const databases = ['geoip.metadb', 'Country.mmdb', 'ASN.mmdb', 'geoip.dat', 'geosite.dat'] as const;
const REQUIRED_GEOSITE_GROUPS = ['category-ads-all', 'private', 'cn'] as const;
type Database = typeof databases[number];
type Source = 'bundled' | 'existing' | 'download' | 'mihomo' | 'backup';
interface Rule {
  data: Buffer;
  sha256: string;
  buildEpoch?: number;
  databaseType?: string;
}

function readVarint(data: Buffer, pos: number, end: number): { value: number; next: number } | undefined {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= end) return undefined;
    const byte = data[pos++];
    // 64 位 varint 的第 10 个字节只能携带最低 1 位（最高位不得继续进位）
    if (i === 9 && byte > 1) return undefined;
    value += (byte & 127) * multiplier;
    if (byte < 128) return { value, next: pos };
    multiplier *= 128;
  }
  return undefined;
}

function skipProtoField(data: Buffer, wireType: number, pos: number, end: number): number | undefined {
  if (wireType === 0) {
    return readVarint(data, pos, end)?.next;
  }
  if (wireType === 1) {
    return pos + 8 <= end ? pos + 8 : undefined;
  }
  if (wireType === 2) {
    const len = readVarint(data, pos, end);
    if (!len || len.next + len.value > end) return undefined;
    return len.next + len.value;
  }
  if (wireType === 5) {
    return pos + 4 <= end ? pos + 4 : undefined;
  }
  return undefined;
}

function validGeoSiteAttribute(data: Buffer, start: number, end: number): boolean {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(data, pos, end);
    if (!tag) return false;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (fieldNumber === 0) return false;
    if (fieldNumber === 1) {
      if (wireType !== 2) return false;
      const len = readVarint(data, tag.next, end);
      if (!len || len.next + len.value > end) return false;
      pos = len.next + len.value;
    } else if (fieldNumber === 2) {
      if (wireType !== 0) return false;
      const val = readVarint(data, tag.next, end);
      if (!val || val.value > 1) return false;
      pos = val.next;
    } else if (fieldNumber === 3) {
      if (wireType !== 0) return false;
      const val = readVarint(data, tag.next, end);
      if (!val) return false;
      pos = val.next;
    } else {
      const next = skipProtoField(data, wireType, tag.next, end);
      if (next === undefined) return false;
      pos = next;
    }
  }
  return pos === end;
}

function validGeoSiteDomain(data: Buffer, start: number, end: number): boolean {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(data, pos, end);
    if (!tag) return false;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (fieldNumber === 0) return false;
    if (fieldNumber === 1) {
      // Domain.Type: Plain=0, Regex=1, Domain=2, Full=3
      if (wireType !== 0) return false;
      const val = readVarint(data, tag.next, end);
      if (!val || val.value > 3) return false;
      pos = val.next;
    } else if (fieldNumber === 2) {
      if (wireType !== 2) return false;
      const len = readVarint(data, tag.next, end);
      if (!len || len.next + len.value > end) return false;
      pos = len.next + len.value;
    } else if (fieldNumber === 3) {
      if (wireType !== 2) return false;
      const len = readVarint(data, tag.next, end);
      if (!len || len.next + len.value > end) return false;
      if (!validGeoSiteAttribute(data, len.next, len.next + len.value)) return false;
      pos = len.next + len.value;
    } else {
      const next = skipProtoField(data, wireType, tag.next, end);
      if (next === undefined) return false;
      pos = next;
    }
  }
  return pos === end;
}

// GeoIPList / GeoSiteList 的顶层均为重复的长度限定字段 1。逐组核对边界，
// 不展开数十万条域名或网段。DAT 不提供可用于比较新旧的构建时间。
function validDat(data: Buffer): boolean {
  let pos = 0;
  while (pos < data.length) {
    if (data[pos++] !== 0x0a) return false;
    const entryLen = readVarint(data, pos, data.length);
    if (!entryLen || entryLen.value < 2 || entryLen.next + entryLen.value > data.length) return false;
    if (data[entryLen.next] !== 0x0a) return false;
    pos = entryLen.next + entryLen.value;
  }
  return pos > 0;
}

// GeoSite 运行库除检查必需分组名外，还逐条校验 protobuf wire-format（GeoSite -> Domain -> Attribute），
// 防止分组名完好但组内字段损坏的库被误判为有效并写入缓存。
function hasRequiredGeoSiteGroups(data: Buffer): boolean {
  const groups = new Set<string>();
  let pos = 0;
  while (pos < data.length) {
    if (data[pos++] !== 0x0a) return false;
    const entryLen = readVarint(data, pos, data.length);
    if (!entryLen || entryLen.value < 2 || entryLen.next + entryLen.value > data.length) return false;
    const entryStart = entryLen.next;
    const entryEnd = entryStart + entryLen.value;
    let entryPos = entryStart;
    let hasCode = false;
    while (entryPos < entryEnd) {
      const tag = readVarint(data, entryPos, entryEnd);
      if (!tag) return false;
      const fieldNumber = Math.floor(tag.value / 8);
      const wireType = tag.value & 7;
      if (fieldNumber === 0) return false;
      if (fieldNumber === 1) {
        if (wireType !== 2) return false;
        const codeLen = readVarint(data, tag.next, entryEnd);
        if (!codeLen || codeLen.value < 1 || codeLen.next + codeLen.value > entryEnd) return false;
        const code = data.toString('utf8', codeLen.next, codeLen.next + codeLen.value).trim().toLowerCase();
        if (!code || /[^\x20-\x7e]/.test(code)) return false;
        groups.add(code);
        hasCode = true;
        entryPos = codeLen.next + codeLen.value;
      } else if (fieldNumber === 2) {
        if (wireType !== 2) return false;
        const domLen = readVarint(data, tag.next, entryEnd);
        if (!domLen || domLen.value < 1 || domLen.next + domLen.value > entryEnd) return false;
        if (!validGeoSiteDomain(data, domLen.next, domLen.next + domLen.value)) return false;
        entryPos = domLen.next + domLen.value;
      } else {
        const next = skipProtoField(data, wireType, tag.next, entryEnd);
        if (next === undefined) return false;
        entryPos = next;
      }
    }
    if (!hasCode || entryPos !== entryEnd) return false;
    pos = entryEnd;
  }
  return pos > 0 && REQUIRED_GEOSITE_GROUPS.every(group => groups.has(group));
}

function resolveMihomoBinary(bundled: string, explicitPath?: string): string | undefined {
  if (explicitPath && fs.existsSync(explicitPath)) return path.resolve(explicitPath);
  const exeName = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo';
  const sibling = path.join(path.dirname(bundled), 'mihomo', exeName);
  return fs.existsSync(sibling) ? path.resolve(sibling) : undefined;
}

// 仅在规则库发生变化（未命中 checkedFiles 缓存）且可用内核存在时，于临时目录执行离线默认规则预检。
function verifyGeoSiteWithMihomo(data: Buffer, mihomoExe: string): boolean {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-rule-check-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'geosite.dat'), data);
    const configPath = path.join(tempDir, 'config.yaml');
    const lines = [
      'mode: rule',
      'geox-url:',
      '  geoip: http://127.0.0.1:1/geoip',
      '  geosite: http://127.0.0.1:1/geosite',
      '  mmdb: http://127.0.0.1:1/mmdb',
      '  asn: http://127.0.0.1:1/asn',
      'rules:',
      ...REQUIRED_GEOSITE_GROUPS.map(group => `  - GEOSITE,${group},${group === 'category-ads-all' ? 'REJECT' : 'DIRECT'}`),
      '  - MATCH,DIRECT',
    ];
    fs.writeFileSync(configPath, lines.join('\n') + '\n');
    const result = spawnSync(mihomoExe, ['-t', '-d', tempDir, '-f', configPath], {
      cwd: tempDir,
      windowsHide: true,
      timeout: 15_000,
      encoding: 'utf8',
    });
    return !result.error && result.status === 0;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function inspect(name: Database, data: Buffer): Rule | undefined {
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (name === 'geosite.dat') return hasRequiredGeoSiteGroups(data) ? { data, sha256 } : undefined;
  if (name.endsWith('.dat')) return validDat(data) ? { data, sha256 } : undefined;
  try {
    const reader = new Reader(data);
    const { buildEpoch, databaseType, searchTreeSize } = reader.metadata;
    if (!databaseType || !Number.isFinite(buildEpoch.getTime()) ||
        !(searchTreeSize > 0 && searchTreeSize + 16 < data.length)) return;
    reader.get('8.8.8.8');
    return { data, sha256, buildEpoch: buildEpoch.getTime(), databaseType };
  } catch {
    return undefined;
  }
}

// 文件标识只用于复用校验结果。是否升级始终由库内的版本决定。
function fileKey(file: string): string | undefined {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`${path.basename(file)} 为符号链接，已拒绝覆盖`);
  if (!stat.isFile()) throw new Error(`${path.basename(file)} 不是普通文件`);
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

function read(file: string, name: Database) {
  return fileKey(file) ? inspect(name, fs.readFileSync(file)) : undefined;
}

function replace(file: string, data: Buffer | string) {
  fileKey(file);
  const temp = file + '.tmp.' + randomUUID();
  try {
    fs.writeFileSync(temp, data, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function history(file: string): { sha256?: string; backupSha256?: string; checkedFiles?: string } {
  const record = file + '.nexlink.json';
  if (!fileKey(record)) return {};
  try {
    return JSON.parse(fs.readFileSync(record, 'utf8')) ?? {};
  } catch {
    // 旧版没有记录，记录损坏也不代表运行库损坏。
    return {};
  }
}

function save(file: string, rule: Rule, source: Source, previous?: Rule, bundled?: string, mihomoExe?: string) {
  const { data, ...version } = rule;
  const prior = history(file);
  let backupSha256 = prior.backupSha256;
  if (previous && previous.sha256 !== rule.sha256) {
    replace(file + '.nexlink.bak', previous.data);
    backupSha256 = previous.sha256;
  }
  if (source !== 'existing' && source !== 'mihomo') replace(file, data);
  const checkedFiles = bundled ? checkedPair(file, bundled, mihomoExe) : undefined;
  replace(file + '.nexlink.json', JSON.stringify({ source, ...version, backupSha256, checkedFiles }));
}

function checkedPair(file: string, bundled: string, mihomoExe?: string) {
  const active = fileKey(file);
  if (!active) return undefined;
  const pair = active + '/' + (fileKey(bundled) ?? '-');
  if (path.basename(file) !== 'geosite.dat') return pair;
  // v2 逐条检查组内数据。旧缓存、仅结构检查和更换内核后的校验结果不能混用。
  return `geosite-v2/${mihomoExe ? fileKey(mihomoExe) : 'structure'}/${pair}`;
}

function newer(candidate: Rule, current: Rule) {
  return candidate.databaseType === current.databaseType &&
    candidate.buildEpoch !== undefined && current.buildEpoch !== undefined &&
    candidate.buildEpoch > current.buildEpoch;
}

function verifyRule(name: Database, rule: Rule | undefined, mihomoExe?: string): Rule | undefined {
  if (!rule) return undefined;
  if (name === 'geosite.dat' && mihomoExe && !verifyGeoSiteWithMihomo(rule.data, mihomoExe)) {
    return undefined;
  }
  return rule;
}

function syncDatabase(runtime: string, bundled: string, name: Database, mihomoExe?: string) {
  const file = path.join(runtime, name);
  const source = path.join(bundled, name);
  const record = history(file);
  const checkedFiles = checkedPair(file, source, mihomoExe);
  if (checkedFiles && record.sha256 && checkedFiles === record.checkedFiles) return;
  const active = verifyRule(name, read(file, name), mihomoExe);
  if (active) {
    // 旧版升级、内核自行更新及手动导入的有效文件均可能没有对应记录。
    // 打包时间、修改时间、文件大小及摘要变化均不能单独证明内置版更新。
    if (active.buildEpoch !== undefined) {
      const candidate = read(source, name);
      if (candidate && newer(candidate, active)) return save(file, candidate, 'bundled', active, source);
    }
    if (record.sha256 !== active.sha256) save(file, active, 'existing', undefined, source, mihomoExe);
    else replace(file + '.nexlink.json', JSON.stringify({ ...record, checkedFiles }));
    return;
  }

  const backup = record.backupSha256 ? read(file + '.nexlink.bak', name) : undefined;
  const validBackup = backup && backup.sha256 === record.backupSha256
    ? verifyRule(name, backup, mihomoExe)
    : undefined;
  const rawCandidate = read(source, name);
  const validCandidate = validBackup && (!rawCandidate || !newer(rawCandidate, validBackup))
    ? undefined
    : verifyRule(name, rawCandidate, mihomoExe);
  if (validBackup && !validCandidate) {
    save(file, validBackup, 'backup', undefined, source, mihomoExe);
  } else if (validCandidate) {
    save(file, validCandidate, 'bundled', undefined, source, mihomoExe);
  } else if (fileKey(file)) {
    console.warn(`[规则库] ${name} 无法读取，未找到有效备份或内置库`);
  }
}

export function syncRules(bundled: string, runtime: string, options?: { mihomoExePath?: string }) {
  const mihomoExe = resolveMihomoBinary(bundled, options?.mihomoExePath);
  for (const name of databases) {
    try {
      syncDatabase(runtime, bundled, name, mihomoExe);
    } catch (error) {
      console.warn(`[规则库] 同步 ${name} 失败`, error);
    }
  }
  // 其他随包规则没有版本信息，仅补齐缺失文件。
  if (!fs.existsSync(bundled)) return;
  for (const name of fs.readdirSync(bundled)) {
    if (name === '.gitkeep' || databases.some(db => db.toLowerCase() === name.toLowerCase())) continue;
    const source = path.join(bundled, name);
    const target = path.join(runtime, name);
    if (!fileKey(target) && fileKey(source)) replace(target, fs.readFileSync(source));
  }
}

export function installGeoUpdate(runtime: string, ip: Buffer, site: Buffer) {
  const updates = (['geoip.metadb', 'geosite.dat'] as const).map(name => {
    const file = path.join(runtime, name);
    const rule = inspect(name, name === 'geoip.metadb' ? ip : site);
    if (!rule) throw new Error(`${name} 数据库格式校验失败，已放弃覆盖`);
    const original = fileKey(file) ? fs.readFileSync(file) : undefined;
    const previous = original && inspect(name, original);
    if (previous && newer(previous, rule)) throw new Error(`${name} 下载版本早于运行库，已拒绝降级`);
    fileKey(file + '.nexlink.json');
    fileKey(file + '.nexlink.bak');
    return { file, rule, previous, original };
  });
  try {
    for (const { file, rule, previous } of updates) save(file, rule, 'download', previous);
  } catch (error) {
    // 第二个文件或记录写入失败时，不能留下混用新旧版本的运行库。
    for (const { file, rule, original } of updates) {
      if (original?.equals(rule.data) || !fileKey(file) || !fs.readFileSync(file).equals(rule.data)) continue;
      // 记录中的文件标识会失效，下次启动时按实际文件重新校验。
      if (original) replace(file, original);
      else fs.unlinkSync(file);
    }
    throw error;
  }
}

// 热更新由 Mihomo 直接写文件。即使 API 失败，也可能已有部分库被替换。
export async function runGeoHotUpdate(
  runtime: string, update: () => Promise<{ ok: boolean; error?: string }>
) {
  const before = databases.map(name => {
    const file = path.join(runtime, name);
    return { file, name, key: fileKey(file), previous: read(file, name) };
  });
  const result = await update().catch((error: Error) => ({ ok: false, error: error.message }));
  const failed: string[] = [];
  for (const { file, name, previous, key } of before) {
    const updatedKey = fileKey(file);
    if (updatedKey === key) continue;
    const current = read(file, name);
    if (previous && (!current || newer(previous, current))) {
      replace(file, previous.data);
      failed.push(name);
    } else if (current && current.sha256 !== previous?.sha256) {
      save(file, current, 'mihomo', previous);
    } else if (!current && updatedKey) {
      failed.push(name);
    }
  }
  if (failed.length) throw new Error(`${failed.join('、')} 热更新校验失败，已有的有效文件已恢复，请重启内核`);
  return result;
}
