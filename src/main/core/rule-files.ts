import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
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
  for (let shift = 0; shift <= 28; shift += 7) {
    if (pos >= end) return undefined;
    const byte = data[pos++];
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return { value, next: pos };
  }
  return undefined;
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

// GeoSite 运行库除检查外层结构外，还须包含默认分流配置引用的必需分组，避免单字节篡改导致预检失败。
function hasRequiredGeoSiteGroups(data: Buffer): boolean {
  const groups = new Set<string>();
  let pos = 0;
  while (pos < data.length) {
    if (data[pos++] !== 0x0a) return false;
    const entryLen = readVarint(data, pos, data.length);
    if (!entryLen || entryLen.value < 2 || entryLen.next + entryLen.value > data.length) return false;
    const entryStart = entryLen.next;
    const entryEnd = entryStart + entryLen.value;
    if (data[entryStart] !== 0x0a) return false;
    const codeLen = readVarint(data, entryStart + 1, entryEnd);
    if (!codeLen || codeLen.value < 1 || codeLen.next + codeLen.value > entryEnd) return false;
    const code = data.toString('utf8', codeLen.next, codeLen.next + codeLen.value).trim().toLowerCase();
    if (!code || /[^\x20-\x7e]/.test(code)) return false;
    groups.add(code);
    pos = entryEnd;
  }
  return pos > 0 && REQUIRED_GEOSITE_GROUPS.every(group => groups.has(group));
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

function save(file: string, rule: Rule, source: Source, previous?: Rule, bundled?: string) {
  const { data, ...version } = rule;
  const prior = history(file);
  let backupSha256 = prior.backupSha256;
  if (previous && previous.sha256 !== rule.sha256) {
    replace(file + '.nexlink.bak', previous.data);
    backupSha256 = previous.sha256;
  }
  if (source !== 'existing' && source !== 'mihomo') replace(file, data);
  const checkedFiles = bundled ? checkedPair(file, bundled) : undefined;
  replace(file + '.nexlink.json', JSON.stringify({ source, ...version, backupSha256, checkedFiles }));
}

function checkedPair(file: string, bundled: string) {
  const active = fileKey(file);
  return active ? active + '/' + (fileKey(bundled) ?? '-') : undefined;
}

function newer(candidate: Rule, current: Rule) {
  return candidate.databaseType === current.databaseType &&
    candidate.buildEpoch !== undefined && current.buildEpoch !== undefined &&
    candidate.buildEpoch > current.buildEpoch;
}

function syncDatabase(runtime: string, bundled: string, name: Database) {
  const file = path.join(runtime, name);
  const source = path.join(bundled, name);
  const record = history(file);
  const checkedFiles = checkedPair(file, source);
  if (checkedFiles && record.sha256 && checkedFiles === record.checkedFiles) return;
  const active = read(file, name);
  if (active) {
    // 旧版升级、内核自行更新及手动导入的有效文件均可能没有对应记录。
    // 打包时间、修改时间、文件大小及摘要变化均不能单独证明内置版更新。
    if (active.buildEpoch !== undefined) {
      const candidate = read(source, name);
      if (candidate && newer(candidate, active)) return save(file, candidate, 'bundled', active, source);
    }
    if (record.sha256 !== active.sha256) save(file, active, 'existing', undefined, source);
    else replace(file + '.nexlink.json', JSON.stringify({ ...record, checkedFiles }));
    return;
  }

  const backup = record.backupSha256 ? read(file + '.nexlink.bak', name) : undefined;
  const candidate = read(source, name);
  if (backup && backup.sha256 === record.backupSha256 && (!candidate || !newer(candidate, backup))) {
    save(file, backup, 'backup', undefined, source);
  } else if (candidate) {
    save(file, candidate, 'bundled', undefined, source);
  } else if (fileKey(file)) {
    console.warn(`[规则库] ${name} 无法读取，未找到有效备份或内置库`);
  }
}

export function syncRules(bundled: string, runtime: string) {
  for (const name of databases) {
    try {
      syncDatabase(runtime, bundled, name);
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
