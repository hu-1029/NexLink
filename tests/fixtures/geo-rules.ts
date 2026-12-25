import fs from 'node:fs';

function buildSiteEntry(groupName: string, domain = 'a.b'): Buffer {
  const nameBuf = Buffer.from(groupName, 'utf8');
  const domainBuf = Buffer.from(domain, 'utf8');
  const domainMsg = Buffer.concat([Buffer.from([0x08, 0x02, 0x12, domainBuf.length]), domainBuf]);
  const entryBody = Buffer.concat([
    Buffer.from([0x0a, nameBuf.length]),
    nameBuf,
    Buffer.from([0x12, domainMsg.length]),
    domainMsg,
  ]);
  return Buffer.concat([Buffer.from([0x0a, entryBody.length]), entryBody]);
}

export const geoIpDatabase = fs.readFileSync('resources/rules/geoip.metadb');
// GeoSiteList 中的分组样例，保留单条 CN 分组供新增测试复用；完整样例覆盖默认分流引用的必需分组。
export const siteEntry = Buffer.from('0a0d0a02434e120708021203612e62', 'hex');
export const requiredSiteEntries = Buffer.concat([
  siteEntry,
  buildSiteEntry('PRIVATE', 'local'),
  buildSiteEntry('CATEGORY-ADS-ALL', 'ads.test'),
]);
export const geoSiteDatabase = Buffer.concat([...Array(7998).fill(siteEntry), requiredSiteEntries.subarray(siteEntry.length)]);
