/**
 * Mihomo 运行时完整配置文件动态生成器
 * 将标准 ProxyNode 列表与运行时设置组装为标准的 config.yaml
 */

import YAML from 'yaml';
import type { AppSettings, ProxyNode } from '../../shared/types';
import {
  formatChainOutboundName,
  PAUSED_AUTO,
  PAUSED_CHAIN,
  PROXY_GROUP_AUTO,
  PROXY_GROUP_CHAIN,
  PROXY_GROUP_FALLBACK,
  PROXY_GROUP_SELECT,
  RESERVED_PROXY_GROUP_NAMES,
} from '../../shared/constants';
import { proxyNodeToMihomo } from '../../services/converter/mihomo-generator';
import { createNodeNameAllocator } from '../../services/node/dedup';
import { isValidPort, isValidServer } from '../../services/node/node-utils';

export interface DerivedPortsConfig {
  httpPort?: number | false;
  socksPort?: number | false;
  dnsListenPort?: number;
}

export interface BuildConfigOptions {
  nodes: ProxyNode[];
  settings: AppSettings;
  apiSecret: string;
  selectedNodeName?: string;
  derivedPorts?: DerivedPortsConfig;
}

export interface SkippedProxyNode {
  node: ProxyNode;
  reason: string;
}

export interface BuildConfigResult {
  yaml: string;
  allSelectableProxies: string[];
  skippedNodes: SkippedProxyNode[];
}

export function getNodeConversionError(node: ProxyNode): string | undefined {
  if (!node.server || !node.port || !isValidServer(node.server) || !isValidPort(node.port)) {
    return `非法参数坏节点 (${node.server}:${node.port})`;
  }
  try {
    proxyNodeToMihomo(node);
    return undefined;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function canConvertNodeToMihomo(node: ProxyNode): boolean {
  return getNodeConversionError(node) === undefined;
}

export function buildMihomoConfigResult(options: BuildConfigOptions): BuildConfigResult {
  const { nodes, settings, apiSecret, selectedNodeName, derivedPorts } = options;

  // 将所有有效节点转换为 Mihomo 原生 Proxy 字典，并强制全局名称去重防止 Mihomo 启动报错
  const rawProxies: Record<string, any>[] = [];
  const nodeNames: string[] = [];
  const nodeMap = new Map<string, Record<string, any>>();
  const skippedNodes: SkippedProxyNode[] = [];
  const usedNames = new Set<string>(RESERVED_PROXY_GROUP_NAMES);
  const allocateName = createNodeNameAllocator(usedNames);

  for (const node of nodes) {
    if (!node.server || !node.port || !isValidServer(node.server) || !isValidPort(node.port)) {
      const reason = `非法参数坏节点 (${node.server}:${node.port})`;
      console.warn(`[ConfigBuilder] 过滤掉非法参数坏节点: ${node.name} (${node.server}:${node.port})`);
      skippedNodes.push({ node, reason });
      continue;
    }
    try {
      const mihomoProxy = proxyNodeToMihomo(node);
      const uniqueName = allocateName((mihomoProxy.name || node.name || 'Node').trim());
      mihomoProxy.name = uniqueName;
      rawProxies.push(mihomoProxy);
      nodeNames.push(uniqueName);
      nodeMap.set(node.id, mihomoProxy);
    } catch (err: any) {
      const reason = err?.message || String(err);
      console.warn(`[ConfigBuilder] 节点 ${node.name} 转换失败:`, reason);
      skippedNodes.push({ node, reason });
    }
  }

  // 必须至少保留一个出站（若无节点，使用 DIRECT 兜底）
  const fallbackList = nodeNames.length > 0 ? nodeNames : ['DIRECT'];

  // Mihomo 已移除 relay。每一跳使用前一跳拨号，复制后续节点以保留原节点的独立出站。
  const validChainNames: string[] = [];
  const chains = Array.isArray(settings.proxyChains) ? settings.proxyChains.filter(c => c.enabled !== false) : [];
  for (const chain of chains) {
    const name = formatChainOutboundName(chain.name);
    if (usedNames.has(name)) throw new Error(`代理链名称冲突，请修改名称：${name}`);
    usedNames.add(name);
  }
  for (const chain of chains) {
    const name = formatChainOutboundName(chain.name);
    const hops = Array.isArray(chain.nodeIds) ? chain.nodeIds.map(id => nodeMap.get(id)) : [];
    if (hops.length < 2 || hops.some(hop => !hop)) {
      if (selectedNodeName === name) throw new Error(`代理链节点不可用：${name}`);
      continue;
    }
    let previous = hops[0]!.name;
    for (let i = 1; i < hops.length; i++) {
      let hopName = name;
      if (i < hops.length - 1) {
        hopName = `${name} · 第 ${i + 1} 跳`;
        while (usedNames.has(hopName)) hopName += '_';
        usedNames.add(hopName);
      }
      rawProxies.push({ ...hops[i], name: hopName, 'dialer-proxy': previous });
      previous = hopName;
    }
    validChainNames.push(name);
  }

  // 可选出站代理总池 (包含普通节点与启用的链式代理)
  const allSelectableProxies = [...validChainNames, ...fallbackList];
  const paused = selectedNodeName === PAUSED_CHAIN || selectedNodeName === PAUSED_AUTO;
  if (paused) allSelectableProxies.unshift(selectedNodeName);

  // 默认节点选择（若指定了选中节点则置于策略组列表首位，严格遵循 Mihomo 标准 YAML 规范）
  const defaultSelected = selectedNodeName && allSelectableProxies.includes(selectedNodeName)
    ? selectedNodeName
    : allSelectableProxies[0];
  const orderedSelectableProxies =
    defaultSelected
      ? [defaultSelected, ...allSelectableProxies.filter((p) => p !== defaultSelected)]
      : allSelectableProxies;

  // 构建标准策略组
  const proxyGroups: Record<string, any>[] = [
    {
      name: PROXY_GROUP_SELECT,
      type: 'select',
      proxies: [...orderedSelectableProxies, PROXY_GROUP_AUTO, 'DIRECT'],
    },
    {
      name: PROXY_GROUP_AUTO,
      type: 'url-test',
      url: 'http://cp.cloudflare.com/generate_204',
      interval: 120,
      tolerance: 100,
      lazy: false,
      proxies: [...fallbackList],
    },
    {
      name: PROXY_GROUP_FALLBACK,
      type: 'select',
      proxies: [PROXY_GROUP_SELECT, 'DIRECT'],
    },
  ];

  // 缺跳或优选范围为空时，节点选择和 GLOBAL 都明确指向拒绝出站。
  if (paused) {
    proxyGroups.push({ name: selectedNodeName, type: 'select', proxies: ['REJECT'] });
  }
  if (validChainNames.length > 0) {
    proxyGroups.push({
      name: PROXY_GROUP_CHAIN,
      type: 'select',
      proxies: [...validChainNames],
    });
  }

  const mixedPort = settings.mixedPort || 7890;
  const apiPort = settings.apiPort || 9097;
  const dnsListenPort =
    derivedPorts?.dnsListenPort && derivedPorts.dnsListenPort >= 1 && derivedPorts.dnsListenPort <= 65535
      ? derivedPorts.dnsListenPort
      : 1053;

  const dnsEnable = Boolean(settings.tunMode) || (typeof settings.dns?.enable === 'boolean' ? settings.dns.enable : true);

  // 基础运行字典
  const configObj: Record<string, any> = {
    'mixed-port': mixedPort,
    'allow-lan': Boolean(settings.allowLan),
    mode: settings.mode || 'rule',
    // 日志级别默认采用 info（可通过系统设置随时切换为 warning/error 减少记录，或 debug 排查问题）
    'log-level': settings.logLevel || 'info',
    ipv6: Boolean(settings.ipv6),

    // 安全约束：API 严格仅监听 127.0.0.1 本地回环地址，严禁暴露公网
    'external-controller': `127.0.0.1:${apiPort}`,
    secret: apiSecret,

    dns: {
      // TUN 模式强依赖内置 DNS（198.18.0.2），开启 TUN 时强制启用，杜绝 DNS server failure 回退污染 DNS
      enable: dnsEnable,
      // 仅在显式开启局域网共享 (allowLan) 时监听 0.0.0.0，默认仅绑定本地回环
      listen: settings.allowLan ? `0.0.0.0:${dnsListenPort}` : `127.0.0.1:${dnsListenPort}`,
      ipv6: Boolean(settings.ipv6),
      'enhanced-mode': settings.dns?.enhancedMode || 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      // 对齐标准网络健康白名单：微软 Windows 连通性探测域名与局域网不走 Fake-IP，彻底杜绝系统判定“无 Internet”
      'fake-ip-filter': [
        '*.lan',
        '*.local',
        '*.arpa',
        'time.*.com',
        'ntp.*.com',
        '*.msftncsi.com',
        'www.msftconnecttest.com',
        'localhost.ptlogin2.qq.com',
        '+.market.xiaomi.com',
      ],
      'default-nameserver': [
        '223.5.5.5',
        '119.29.29.29',
      ],
      'proxy-server-nameserver': [
        'https://dns.alidns.com/dns-query',
        'https://doh.pub/dns-query',
      ],
      nameserver: settings.dns?.nameservers?.length
        ? settings.dns.nameservers
        : [
            '223.5.5.5',
            '119.29.29.29',
            'https://dns.alidns.com/dns-query',
            'https://doh.pub/dns-query',
          ],
      fallback: settings.dns?.fallbacks?.length
        ? settings.dns.fallbacks
        : [
            'https://1.1.1.1/dns-query',
            'https://8.8.8.8/dns-query',
          ],
      'fallback-filter': {
        geoip: true,
        'geoip-code': 'CN',
        ipcidr: ['240.0.0.0/4', '0.0.0.0/32'],
      },
    },

    proxies: rawProxies,
    'proxy-groups': proxyGroups,

    // 规则分流执行顺序安全加固：
    // 1. 用户自定义规则最高优先级置顶（剥除意外混入的 MATCH 规则）
    // 2. 基础系统规则（广告拦截、局域网直连、CN 直连）
    // 3. MATCH 终极兜底规则永远必须放在最末尾
    rules: [
      ...((settings.customRules || [])
        .filter((r): r is string => typeof r === 'string')
        .map((r) => r.trim())
        .filter((r) => r.length > 0 && !r.startsWith('#') && !/^MATCH\s*,/i.test(r))),
      'GEOSITE,category-ads-all,REJECT',
      'GEOSITE,private,DIRECT',
      'GEOIP,private,DIRECT,no-resolve',
      'GEOSITE,cn,DIRECT',
      'GEOIP,CN,DIRECT,no-resolve',
      'MATCH,🚀 节点选择',
    ],
  };

  // 仅在派生端口处于合法范围 (<= 65535)、未与控制端口冲突且经预检可用时才开启独立的 HTTP/SOCKS 衍生端口
  const resolvedHttpPort =
    derivedPorts?.httpPort === false
      ? null
      : typeof derivedPorts?.httpPort === 'number'
        ? derivedPorts.httpPort
        : mixedPort + 1;
  if (
    resolvedHttpPort !== null &&
    resolvedHttpPort >= 1 &&
    resolvedHttpPort <= 65535 &&
    resolvedHttpPort !== mixedPort &&
    resolvedHttpPort !== apiPort
  ) {
    configObj.port = resolvedHttpPort;
  }

  const resolvedSocksPort =
    derivedPorts?.socksPort === false
      ? null
      : typeof derivedPorts?.socksPort === 'number'
        ? derivedPorts.socksPort
        : mixedPort + 2;
  if (
    resolvedSocksPort !== null &&
    resolvedSocksPort >= 1 &&
    resolvedSocksPort <= 65535 &&
    resolvedSocksPort !== mixedPort &&
    resolvedSocksPort !== apiPort &&
    resolvedSocksPort !== resolvedHttpPort
  ) {
    configObj['socks-port'] = resolvedSocksPort;
  }

  // TUN 虚拟网卡模式配置 (使用 NexLink 专属网卡名称，与外部第三方客户端彻底隔离)
  if (settings.tunMode) {
    configObj.sniffer = {
      enable: true,
      'parse-pure-ip': true,
      'override-destination': true,
      sniff: {
        HTTP: { ports: [80, '8080-8880'], 'override-destination': true },
        TLS: { ports: [443, 8443] },
        QUIC: { ports: [443, 8443] },
      },
      'skip-domain': ['Mijia Cloud', '+.push.apple.com'],
    };
    configObj.tun = {
      enable: true,
      device: (settings as any).tunDevice || 'Meta',
      stack: settings.tunStack || 'mixed',
      'dns-hijack': ['any:53', 'tcp://any:53'],
      'auto-route': true,
      'strict-route': true,
      'auto-detect-interface': true,
      mtu: 1500,
      'endpoint-independent-nat': true,
    };
  }

  return {
    yaml: YAML.stringify(configObj),
    allSelectableProxies,
    skippedNodes,
  };
}

export function buildMihomoConfig(options: BuildConfigOptions): string {
  return buildMihomoConfigResult(options).yaml;
}
