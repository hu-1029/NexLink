import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Reader, type CountryResponse } from 'mmdb-lib';
import type { ProxyNode } from '../../shared/types';

const countries = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
const cache = new Map<string, { file: string; version: string; reader: Reader<CountryResponse> }>();

function openReader(baseDir: string, name: string) {
  const file = path.resolve(baseDir, '../runtime', name);
  try {
    // 原子替换可能保留原修改时间，文件标识变化时也必须重新打开。
    const stat = fs.statSync(file, { bigint: true });
    const version = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    const cached = cache.get(name);
    if (cached?.file === file && cached.version === version) return cached.reader;
    const reader = new Reader<CountryResponse>(fs.readFileSync(file));
    cache.set(name, { file, version, reader });
    return reader;
  } catch {
    return null;
  }
}

// Meta 数据库既可能返回 "us"，也可能返回 ["us", "google"]。GeoLite 则返回国家对象。
function getCode(record: string | string[] | CountryResponse | null) {
  if (typeof record === 'string') return record;
  if (Array.isArray(record)) return record.find(item => typeof item === 'string' && /^[a-z]{2}$/i.test(item));
  return record?.country?.iso_code;
}

// 每批导入或启动修复只检查一次文件，主库没有可用国家码时再读取备用库。
export function createIpCountryLookup(baseDir?: string) {
  const readers = new Map<string, Reader<CountryResponse> | null>();
  return (server: string) => {
    if (!baseDir || !net.isIP(server)) return;
    for (const name of ['geoip.metadb', 'Country.mmdb']) {
      if (!readers.has(name)) readers.set(name, openReader(baseDir, name));
      try {
        const code = getCode(readers.get(name)?.get(server) ?? null);
        if (code && /^[a-z]{2}$/i.test(code)) {
          const countryCode = code.toUpperCase();
          return { countryCode, country: countries.of(countryCode) };
        }
      } catch { /* 单条记录无法读取时尝试备用库 */ }
    }
  };
}

export function fillMissingIpCountries(nodes: ProxyNode[], lookup: ReturnType<typeof createIpCountryLookup>) {
  let changed = false;
  for (const node of nodes) {
    if (!node || (node.countryCode && node.countryCode !== 'GLOBAL')) continue;
    const geo = lookup(node.server);
    if (!geo) continue;
    Object.assign(node, geo);
    changed = true;
  }
  return changed;
}
