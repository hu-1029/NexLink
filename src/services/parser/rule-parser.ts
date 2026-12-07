import YAML from 'yaml';

/**
 * 支持的分流规则匹配类型集合
 */
export const SUPPORTED_RULE_TYPES = new Set([
  'DOMAIN-SUFFIX',
  'DOMAIN',
  'DOMAIN-KEYWORD',
  'IP-CIDR',
  'IP-CIDR6',
  'GEOIP',
  'GEOSITE',
  'SRC-IP-CIDR',
  'DST-PORT',
  'SRC-PORT',
  'PROCESS-NAME',
]);

const BUILTIN_RULE_TARGETS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS']);

function isValidIPv4Address(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((seg) => /^\d{1,3}$/.test(seg) && Number(seg) >= 0 && Number(seg) <= 255);
}

function parseIPv4OrCidr(line: string): string | null {
  const slashIdx = line.indexOf('/');
  const ip = slashIdx >= 0 ? line.slice(0, slashIdx) : line;
  if (!isValidIPv4Address(ip)) return null;

  if (slashIdx >= 0) {
    const prefixStr = line.slice(slashIdx + 1);
    if (!/^\d{1,2}$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    return `${ip}/${prefix}`;
  }
  return `${ip}/32`;
}

function isValidIPv6Address(ip: string): boolean {
  if (!ip || ip.includes(':::') || !ip.includes(':')) return false;
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return false;

  const parseGroups = (seg: string): string[] | null => {
    if (!seg) return [];
    const groups = seg.split(':');
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (!g) return null;
      // 仅末尾允许 IPv4 映射后缀 (如 ::ffff:192.0.2.128)
      if (i === groups.length - 1 && g.includes('.')) {
        if (!isValidIPv4Address(g)) return null;
      } else if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
        return null;
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0]);
    if (!groups) return false;
    const hasEmbeddedV4 = groups[groups.length - 1]?.includes('.');
    const totalWords = groups.length + (hasEmbeddedV4 ? 1 : 0);
    return totalWords === 8;
  }

  const left = parseGroups(doubleColonParts[0]);
  const right = parseGroups(doubleColonParts[1]);
  if (!left || !right) return false;
  const leftHasV4 = left.length > 0 && left[left.length - 1].includes('.');
  if (leftHasV4) return false;
  const rightHasV4 = right.length > 0 && right[right.length - 1].includes('.');
  const totalWords = left.length + right.length + (rightHasV4 ? 1 : 0);
  return totalWords < 8;
}

function parseIPv6OrCidr(line: string): string | null {
  const slashIdx = line.indexOf('/');
  const rawIp = slashIdx >= 0 ? line.slice(0, slashIdx) : line;
  const cleanIp = rawIp.startsWith('[') && rawIp.endsWith(']') ? rawIp.slice(1, -1) : rawIp;
  if (!isValidIPv6Address(cleanIp)) return null;

  if (slashIdx >= 0) {
    const prefixStr = line.slice(slashIdx + 1);
    if (!/^\d{1,3}$/.test(prefixStr)) return null;
    const prefix = Number(prefixStr);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    return `${cleanIp}/${prefix}`;
  }
  return `${cleanIp}/128`;
}

/**
 * 格式化单行规则字符串
 */
export function normalizeRuleLine(
  rawLine: string,
  defaultTarget: string = '🚀 节点选择'
): string | null {
  let line = rawLine.trim();
  if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//')) {
    return null;
  }

  // 去除 YAML 列表前缀 "- "
  if (line.startsWith('- ')) {
    line = line.substring(2).trim();
  }

  // 去除包裹的引号
  if (
    (line.startsWith("'") && line.endsWith("'")) ||
    (line.startsWith('"') && line.endsWith('"'))
  ) {
    line = line.substring(1, line.length - 1).trim();
  }

  if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//')) {
    return null;
  }

  // 1. 通配符域名规则，如 +.google.com
  if (line.startsWith('+.')) {
    return `DOMAIN-SUFFIX,${line.substring(2).trim()},${defaultTarget}`;
  }

  // 2. 点前缀域名规则，如 .google.com
  if (line.startsWith('.') && line.length > 1 && !line.includes(',')) {
    return `DOMAIN-SUFFIX,${line.substring(1).trim()},${defaultTarget}`;
  }

  // 3. 通用逗号分隔规则 (DOMAIN-SUFFIX,google.com,PROXY,no-resolve)
  const noInlineComment = line.replace(/\s+#.*$/, '').trim();
  const parts = noInlineComment.split(',').map((p) => p.trim()).filter(Boolean);
  const ruleType = parts[0]?.toUpperCase();

  if (SUPPORTED_RULE_TYPES.has(ruleType)) {
    const value = parts[1];
    if (!value) return null;

    const modifiers: string[] = [];
    let rawTarget: string | undefined = parts[2];
    if (rawTarget && ['no-resolve', 'src'].includes(rawTarget.toLowerCase())) {
      modifiers.push(rawTarget.toLowerCase());
      rawTarget = undefined;
    }
    for (let i = 3; i < parts.length; i++) {
      const m = parts[i].toLowerCase();
      if (m === 'no-resolve' || m === 'src') {
        modifiers.push(m);
      }
    }

    let target = rawTarget?.trim() || defaultTarget;
    const upperTarget = target.toUpperCase();
    if (BUILTIN_RULE_TARGETS.has(upperTarget)) {
      target = upperTarget;
    } else if (upperTarget === 'PROXY' || /[\r\n\0]/.test(target)) {
      // 通用占位别名 PROXY 归一到默认出站组；其余合法自定义策略组（如 "🔗 链式代理"）予以保留
      target = defaultTarget;
    }

    return modifiers.length > 0
      ? `${ruleType},${value},${target},${modifiers.join(',')}`
      : `${ruleType},${value},${target}`;
  }

  // 4. 纯 IPv4 / CIDR 格式检测 (如 1.2.3.4 或 10.0.0.0/8，每段校验 0-255；非法点分数字禁止落入域名分支)
  if (/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(line)) {
    const ipv4Cidr = parseIPv4OrCidr(line);
    return ipv4Cidr ? `IP-CIDR,${ipv4Cidr},${defaultTarget}` : null;
  }

  // 5. 纯 IPv6 / IPv6 CIDR 格式检测 (如 2001:db8::1 或 2400:3200::/32)
  const ipv6Cidr = parseIPv6OrCidr(line);
  if (ipv6Cidr) {
    return `IP-CIDR6,${ipv6Cidr},${defaultTarget}`;
  }

  // 6. 纯域名格式检测 (如 google.com / sub.domain.org / *.domain.com；末尾顶级域不可为纯数字)
  const cleanedDomain = line.startsWith('*.') ? line.substring(2) : line;
  if (/^[a-zA-Z0-9][-a-zA-Z0-9]*(\.[a-zA-Z0-9][-a-zA-Z0-9]*)*\.[a-zA-Z][-a-zA-Z0-9]*$/.test(cleanedDomain)) {
    return `DOMAIN-SUFFIX,${cleanedDomain},${defaultTarget}`;
  }

  return null;
}

/**
 * 解析各种规则文件内容 (.yaml, .yml, .conf, .txt, .list)
 */
export function parseRuleFileContent(
  content: string,
  defaultTarget: string = '🚀 节点选择'
): string[] {
  const result: string[] = [];
  const trimmed = content.trim();
  if (!trimmed) return result;

  // 1. 优先尝试作为 YAML 结构化解析 (Clash rules 列表或 rule-provider payload 格式)
  try {
    const parsedYaml = YAML.parse(trimmed);
    if (parsedYaml && typeof parsedYaml === 'object') {
      // 1.1 解析 rules: 列表
      if (Array.isArray(parsedYaml.rules)) {
        for (const item of parsedYaml.rules) {
          if (typeof item === 'string') {
            const norm = normalizeRuleLine(item, defaultTarget);
            if (norm) result.push(norm);
          }
        }
        if (result.length > 0) {
          return Array.from(new Set(result));
        }
      }

      // 1.2 解析 payload: 列表
      if (Array.isArray(parsedYaml.payload)) {
        for (const item of parsedYaml.payload) {
          if (typeof item === 'string') {
            const norm = normalizeRuleLine(item, defaultTarget);
            if (norm) result.push(norm);
          }
        }
        if (result.length > 0) {
          return Array.from(new Set(result));
        }
      }
    }
  } catch {
    // 非合法完整 YAML，平滑降级为按行逐行扫描
  }

  // 2. 按行扫描 (.conf, .txt, .list, 或普通文本)
  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    // 忽略节头声明，如 [Rule], [Rules]
    if (line.startsWith('[') && line.endsWith(']')) {
      continue;
    }
    const norm = normalizeRuleLine(line, defaultTarget);
    if (norm) {
      result.push(norm);
    }
  }

  return Array.from(new Set(result));
}
