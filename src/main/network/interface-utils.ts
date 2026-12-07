import os from 'os';

export interface PhysicalIPv4Info {
  name: string;
  address: string;
}

const VIRTUAL_INTERFACE_PATTERNS: RegExp[] = [
  /meta/i,
  /nexlink/i,
  /wintun/i,
  /utun/i,
  /vethernet/i,
  /(?:^|[^a-z0-9])wsl(?:$|[^a-z0-9])/i,
  /docker/i,
  /vmware/i,
  /virtualbox/i,
  /vbox/i,
  /tailscale/i,
  /zerotier/i,
  /clash/i,
  /wireguard/i,
  /hyper-v/i,
  /loopback/i,
  /(?:^|[^a-z0-9])tun\d*(?:$|[^a-z0-9])/i,
  /(?:^|[^a-z0-9])tap\d*(?:$|[^a-z0-9])/i,
];

const PREFERRED_PHYSICAL_NAME_PATTERNS: RegExp[] = [
  /wi-?fi/i,
  /wlan/i,
  /ethernet/i,
  /以太网/,
];

function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_INTERFACE_PATTERNS.some((pattern) => pattern.test(name));
}

function isPreferredPhysicalName(name: string): boolean {
  return PREFERRED_PHYSICAL_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

function isIpv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4;
}

function getAddressPriority(address: string): number {
  if (address.startsWith('192.168.')) return 300;
  if (address.startsWith('10.')) return 200;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 100;
  return 10;
}

function isDisallowedAddress(address: string, allowLinkLocal: boolean): boolean {
  if (address.startsWith('127.')) return true;
  if (address.startsWith('198.18.')) return true;
  if (!allowLinkLocal && address.startsWith('169.254.')) return true;
  return false;
}

/**
 * 统一探测首选物理网卡及局域网 IPv4 地址。
 * 过滤虚拟网卡、回环、链路本地及 Fake-IP 地址，优先返回私网物理网卡；
 * 若所有网卡均命中虚拟黑名单（例如纯虚拟机环境），回退返回首个非回环非 198.18.* 的外部 IPv4。
 */
export function getPreferredPhysicalIPv4(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>
): PhysicalIPv4Info | null {
  try {
    const ifaces = interfaces ?? os.networkInterfaces();
    const physicalCandidates: Array<PhysicalIPv4Info & { score: number }> = [];
    const fallbackCandidates: Array<PhysicalIPv4Info & { score: number }> = [];

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs || addrs.length === 0) continue;
      const virtualName = isVirtualInterfaceName(name);
      const nameBonus = isPreferredPhysicalName(name) ? 50 : 0;

      for (const addr of addrs) {
        if (!isIpv4Family(addr.family) || addr.internal) continue;
        if (isDisallowedAddress(addr.address, false)) continue;

        const score = getAddressPriority(addr.address) + nameBonus;
        if (!virtualName) {
          physicalCandidates.push({ name, address: addr.address, score });
        } else {
          fallbackCandidates.push({ name, address: addr.address, score });
        }
      }
    }

    if (physicalCandidates.length > 0) {
      physicalCandidates.sort((a, b) => b.score - a.score);
      const best = physicalCandidates[0];
      return { name: best.name, address: best.address };
    }

    if (fallbackCandidates.length > 0) {
      fallbackCandidates.sort((a, b) => b.score - a.score);
      const best = fallbackCandidates[0];
      return { name: best.name, address: best.address };
    }
  } catch {
    // ignore
  }

  return null;
}
