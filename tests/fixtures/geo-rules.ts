import fs from 'node:fs';

export const geoIpDatabase = fs.readFileSync('resources/rules/geoip.metadb');
// GeoSiteList 中的一个分组，含一条域名规则。重复后满足下载器的大小下限。
export const siteEntry = Buffer.from('0a0d0a02434e120708021203612e62', 'hex');
export const geoSiteDatabase = Buffer.concat(Array(8000).fill(siteEntry));
