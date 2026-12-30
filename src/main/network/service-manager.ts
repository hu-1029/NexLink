/**
 * NexLink Windows 虚拟网卡特权服务管理器 (对标 Clash Verge Rev Service Mode)
 *
 * 架构原理：
 * 1. Windows 创建 Wintun 虚拟网卡与修改系统路由表在内核层必须具备高权限，
 *    Clash Verge Rev 通过一次性安装 LocalSystem 后台服务 (Service Mode) 托管内核，
 *    使普通用户权限运行的 GUI 客户端无需管理员重启、无需重复 UAC 弹窗即可随时秒开/关 TUN。
 * 2. 本模块零外部二进制依赖：首次点击“安装服务”时，利用 Windows 10/11 系统自带的
 *    .NET Framework 4.x 编译器 (csc.exe) 现场编译原生 Windows Service 可执行文件
 *    `NexLinkService.exe` 并注册为 `NexLinkCoreService` 系统服务（LocalSystem + 开机自启）。
 * 3. 服务仅监听 127.0.0.1:33211 本地回环端口，并通过随机 32 字节 X-NexLink-Token 鉴权，
 *    严格校验仅允许拉起 mihomo.exe，确保本地提权边界安全可靠。
 */

import crypto from 'crypto';
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import util from 'util';
import { buildServiceCSharpSource } from './service-csharp-template';
import type { TunServiceStatus } from '../../shared/types';
import type { LoopbackAction } from './uwp-loopback';

export type { TunServiceStatus } from '../../shared/types';

const execFileAsync = util.promisify(execFile);

export const SERVICE_NAME = 'NexLinkCoreService';
export const SERVICE_DISPLAY_NAME = 'NexLink TUN Core Service';
export const SERVICE_PORT = 33211;
export const SERVICE_VERSION = '1.2.0';

export interface ServiceStartCoreParams {
  binPath?: string;
  configDir?: string;
  configPath?: string;
  configContent?: string;
  apiPort: number;
  secret: string;
  logPath?: string;
}

/**
 * 获取服务安装目录 (Windows: C:\ProgramData\NexLink\service)
 */
export function getServiceInstallDir(): string {
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  return path.join(programData, 'NexLink', 'service');
}

/**
 * 编码为 PowerShell -EncodedCommand (UTF-16LE Base64)，彻底消除命令行引号与中文路径转义问题
 */
function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export const TRUSTED_MIHOMO_MANIFEST_FILENAME = 'mihomo-manifest.json';

export const ALLOWED_RULE_EXTENSIONS = new Set<string>([
  '.mrs',
  '.dat',
  '.mmdb',
  '.metadb',
  '.yaml',
  '.yml',
  '.list',
  '.txt',
]);

export function isAllowedRuleFileName(fileName: string): boolean {
  if (!fileName || typeof fileName !== 'string') return false;
  const ext = path.extname(fileName.trim()).toLowerCase();
  return ALLOWED_RULE_EXTENSIONS.has(ext);
}

export const TRUSTED_WRITE_SIDS = new Set<string>([
  'S-1-5-18', // NT AUTHORITY\SYSTEM
  'S-1-5-32-544', // BUILTIN\Administrators
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // NT SERVICE\TrustedInstaller
]);

/**
 * 内置可信 Mihomo 版本 SHA-256 清单（可在构建阶段注入，同时支持由管理员保护的 mihomo-manifest.json 平滑升级）
 */
export const TRUSTED_MIHOMO_BUILTIN_HASHES: Readonly<Record<string, string>> = Object.freeze({
  'v1.19.29-windows-amd64': '4316FF91FECEC2FCA9ACB5612D7400BA228C069FFD325B1F17F46F1D4EF7E0CD',
});

export interface TrustedMihomoManifestEntry {
  version: string;
  arch?: string;
  sha256: string;
}

export interface TrustedMihomoManifest {
  schemaVersion: number;
  entries: TrustedMihomoManifestEntry[];
}

export interface AclCheckResult {
  locked: boolean;
  reason?: string;
  unsafePath?: string;
  unsafeSid?: string;
}

export interface AuthenticodeCheckResult {
  valid: boolean;
  subject?: string;
  thumbprint?: string;
  reason?: string;
}

export interface MihomoSourceTrustResult {
  trusted: boolean;
  sha256?: string;
  matchedVersion?: string;
  trustMethod?: 'builtin-manifest' | 'external-manifest' | 'authenticode';
  manifestPath?: string;
  error?: string;
}

export interface VerifyMihomoSourceOptions {
  manifestPath?: string;
  builtinHashes?: Readonly<Record<string, string>>;
  checkAcl?: (targetPath: string) => AclCheckResult;
  checkSignature?: (filePath: string) => AuthenticodeCheckResult;
  fallbackResourcesDir?: string;
}

export interface VerifiedCoreUpdateProvenance {
  kind: 'github-release';
  downloadUrl?: string;
  allowedSourceDirs: string[];
}

export interface SyncUpdatedCoreOptions extends VerifyMihomoSourceOptions {
  verifiedUpdate?: VerifiedCoreUpdateProvenance;
  verifyBinaryVersion?: (binPath: string) => string;
  executePowerShell?: (psPath: string, scriptContent: string) => Promise<string>;
}

/**
 * 严格解析可信 Mihomo 版本清单 (mihomo-manifest.json)
 */
export function parseTrustedMihomoManifest(raw: string): TrustedMihomoManifest | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
      return null;
    }
    const entries: TrustedMihomoManifestEntry[] = [];
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object') return null;
      const version = typeof item.version === 'string' ? item.version.trim() : '';
      const sha256 = typeof item.sha256 === 'string' ? item.sha256.trim().toUpperCase() : '';
      const arch = typeof item.arch === 'string' ? item.arch.trim().toLowerCase() : undefined;
      if (!/^v?\d+\.\d+\.\d+([-.][a-zA-Z0-9._]+)?$/.test(version)) return null;
      if (!/^[0-9A-F]{64}$/.test(sha256)) return null;
      entries.push({ version, arch, sha256 });
    }
    return { schemaVersion: 1, entries };
  } catch {
    return null;
  }
}

function getCleanWinPsEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // 防止从 PowerShell 7 (pwsh.exe) 启动时继承不兼容的 PSModulePath，导致 Windows PowerShell 5.1 加载系统安全模块失败
  delete env.PSModulePath;
  return env;
}

/**
 * 检查 Windows 文件及完整父目录链的 ACL 与重解析点（严格 fail-closed）：
 * 拒绝任何普通用户可写、可修改、可删除、可篡改权限的目录或文件，防止验证后替换安装源。
 */
export function verifyWindowsPathAclChainSync(targetPath: string): AclCheckResult {
  if (process.platform !== 'win32') {
    return { locked: false, reason: 'Non-Windows platform cannot verify Windows ACL' };
  }
  const escaped = path.resolve(targetPath).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$cur = '${escaped}'.TrimEnd('\\', '/')`,
    "$root = [System.IO.Path]::GetPathRoot($cur)",
    "$programData = [System.Environment]::GetFolderPath('CommonApplicationData').TrimEnd('\\', '/')",
    "$trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')",
    "$dangerous = [int]([System.Security.AccessControl.FileSystemRights]::WriteData -bor [System.Security.AccessControl.FileSystemRights]::AppendData -bor [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor [System.Security.AccessControl.FileSystemRights]::WriteAttributes -bor [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor [System.Security.AccessControl.FileSystemRights]::Delete -bor [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor [System.Security.AccessControl.FileSystemRights]::TakeOwnership)",
    "while ($cur -and ($cur -ne $root)) {",
    "    if (-not (Test-Path -LiteralPath $cur)) { [PSCustomObject]@{ locked=$false; reason='Path does not exist'; unsafePath=$cur } | ConvertTo-Json -Compress; exit 0 }",
    "    $it = Get-Item -LiteralPath $cur -Force",
    "    if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { [PSCustomObject]@{ locked=$false; reason='Reparse point detected'; unsafePath=$cur } | ConvertTo-Json -Compress; exit 0 }",
    "    if ($programData -and [string]::Equals($cur, $programData, [System.StringComparison]::OrdinalIgnoreCase)) { break }",
    "    $acl = $it.GetAccessControl()",
    "    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "    if ($trusted -notcontains $ownerSid) {",
    "        [PSCustomObject]@{ locked=$false; reason='Untrusted NTFS owner SID'; unsafePath=$cur; unsafeSid=$ownerSid } | ConvertTo-Json -Compress; exit 0",
    "    }",
    "    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {",
    "        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }",
    "        if ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) { continue }",
    "        $sid = $rule.IdentityReference.Value",
    "        if ($trusted -contains $sid) { continue }",
    "        if (([int]$rule.FileSystemRights -band $dangerous) -ne 0) {",
    "            [PSCustomObject]@{ locked=$false; reason='Writable by non-admin SID'; unsafePath=$cur; unsafeSid=$sid } | ConvertTo-Json -Compress; exit 0",
    "        }",
    "    }",
    "    $parent = [System.IO.Path]::GetDirectoryName($cur)",
    "    if (-not $parent -or $parent -eq $cur) { break }",
    "    $cur = $parent",
    "}",
    "[PSCustomObject]@{ locked=$true } | ConvertTo-Json -Compress",
  ].join('\r\n');

  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
      { encoding: 'utf8', timeout: 4000, windowsHide: true, env: getCleanWinPsEnv() }
    ).trim();
    if (!out) return { locked: false, reason: 'Empty ACL verification result' };
    const parsed = JSON.parse(out) as AclCheckResult;
    return {
      locked: Boolean(parsed?.locked),
      reason: parsed?.reason,
      unsafePath: parsed?.unsafePath,
      unsafeSid: parsed?.unsafeSid,
    };
  } catch (err: any) {
    return { locked: false, reason: `ACL verification error: ${err?.message || err}` };
  }
}

/**
 * 检查 Windows Authenticode 数字签名（严格要求 Status === Valid）
 */
export function verifyWindowsAuthenticodeSync(filePath: string): AuthenticodeCheckResult {
  if (process.platform !== 'win32') {
    return { valid: false, reason: 'Authenticode verification requires Windows' };
  }
  const escaped = path.resolve(filePath).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'`,
    "$valid = ($sig -and $sig.Status -eq 'Valid' -and $sig.SignerCertificate -ne $null)",
    "[PSCustomObject]@{ valid=$valid; subject=$(if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '' }); thumbprint=$(if ($sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { '' }); reason=[string]$sig.Status } | ConvertTo-Json -Compress",
  ].join('\r\n');

  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
      { encoding: 'utf8', timeout: 4000, windowsHide: true, env: getCleanWinPsEnv() }
    ).trim();
    if (!out) return { valid: false, reason: 'Empty Authenticode result' };
    const parsed = JSON.parse(out) as AuthenticodeCheckResult;
    return {
      valid: Boolean(parsed?.valid),
      subject: parsed?.subject,
      thumbprint: parsed?.thumbprint,
      reason: parsed?.reason,
    };
  } catch (err: any) {
    return { valid: false, reason: `Authenticode error: ${err?.message || err}` };
  }
}

/**
 * 建立 Mihomo 安装源信任机制（严格 fail-closed，兼容合法版本升级）：
 * 1. 验证文件存在、名称为 mihomo.exe、普通文件非符号链接、>=1MB、合法 PE MZ 文件头。
 * 2. 检查安装源文件及父目录链 ACL，确保普通用户无法在验证前/后替换安装源。
 * 3. 验证来源可信性（三选一，全部失败则拒绝以 SYSTEM 权限安装或启动）：
 *    - 内置可信版本 SHA-256 清单；
 *    - 管理员权限保护的外部升级清单 mihomo-manifest.json（同样强制校验清单文件及父目录 ACL）；
 *    - 有效的 Windows Authenticode 数字签名。
 */
export function verifyMihomoInstallSource(
  binPath: string,
  options?: VerifyMihomoSourceOptions
): MihomoSourceTrustResult {
  if (!binPath) {
    return { trusted: false, error: '未提供可信 mihomo.exe 核心路径，拒绝安装特权服务' };
  }
  const resolvedBin = path.resolve(binPath);
  if (path.basename(resolvedBin).toLowerCase() !== 'mihomo.exe') {
    return { trusted: false, error: '可信核心文件名必须为 mihomo.exe' };
  }
  if (!fs.existsSync(resolvedBin)) {
    return { trusted: false, error: `未找到可信核心文件: ${resolvedBin}` };
  }
  const binLstat = fs.lstatSync(resolvedBin);
  if (!binLstat.isFile() || binLstat.isSymbolicLink() || binLstat.size < 1024 * 1024) {
    return { trusted: false, error: 'mihomo.exe 安装源非法（非普通可执行文件或为符号链接）' };
  }
  const binBytes = fs.readFileSync(resolvedBin);
  if (binBytes.length < 2 || binBytes[0] !== 0x4d || binBytes[1] !== 0x5a) {
    return { trusted: false, error: 'mihomo.exe 安装源缺少合法 PE MZ 文件头' };
  }

  const actualSha256 = crypto.createHash('sha256').update(binBytes).digest('hex').toUpperCase();

  // 1. 优先匹配内置可信版本 SHA-256 清单（硬编码于应用包内，复制至受保护目录后仍会二次校验哈希，防 TOCTOU）
  //    因此便携版（Temp 解压）、绿色版或安装到 D 盘等用户可写目录时也能安全安装系统服务
  const builtin = options?.builtinHashes ?? TRUSTED_MIHOMO_BUILTIN_HASHES;
  for (const [ver, hash] of Object.entries(builtin)) {
    if (typeof hash === 'string' && hash.trim().toUpperCase() === actualSha256) {
      return {
        trusted: true,
        sha256: actualSha256,
        matchedVersion: ver,
        trustMethod: 'builtin-manifest',
      };
    }
  }

  // 2. 检查 Windows Authenticode 数字签名（密码学防篡改，复制到受保护目录后二次验签）
  const checkSigFn = options?.checkSignature ?? verifyWindowsAuthenticodeSync;
  const sigRes = checkSigFn(resolvedBin);
  if (sigRes.valid) {
    return {
      trusted: true,
      sha256: actualSha256,
      trustMethod: 'authenticode',
    };
  }

  // 3. 回退到外部升级清单 mihomo-manifest.json：外部文件非硬编码，必须强制校验清单目录 ACL 已锁定
  const checkAclFn = options?.checkAcl ?? verifyWindowsPathAclChainSync;
  const candidateManifest = options?.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(path.dirname(resolvedBin), TRUSTED_MIHOMO_MANIFEST_FILENAME);

  const tryVerifyManifestFile = (manifestFilePath: string, requireBinAcl: boolean): MihomoSourceTrustResult | null => {
    try {
      let manifestStat: fs.Stats;
      try {
        manifestStat = fs.lstatSync(manifestFilePath);
      } catch (statErr: any) {
        if (statErr?.code === 'ENOENT') return null;
        throw statErr;
      }
      if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
        return {
          trusted: false,
          sha256: actualSha256,
          error: 'mihomo-manifest.json 非法（非普通文件或为符号链接）',
        };
      }
      if (requireBinAcl) {
        const binAcl = checkAclFn(resolvedBin);
        if (!binAcl.locked) {
          return {
            trusted: false,
            error: `mihomo.exe 安装源或其父目录 ACL 不安全（普通用户可写，拒绝信任）: ${binAcl.unsafePath || resolvedBin} (${binAcl.reason || 'ACL unlocked'})`,
          };
        }
      }
      const manifestAcl = checkAclFn(manifestFilePath);
      if (!manifestAcl.locked) {
        return {
          trusted: false,
          sha256: actualSha256,
          error: `mihomo-manifest.json 或其父目录 ACL 不安全（普通用户可写，拒绝信任清单）: ${manifestAcl.unsafePath || manifestFilePath}`,
        };
      }
      const manifest = parseTrustedMihomoManifest(fs.readFileSync(manifestFilePath, 'utf8'));
      if (!manifest) {
        return {
          trusted: false,
          sha256: actualSha256,
          error: 'mihomo-manifest.json 格式无效，无法验证安装源可信性',
        };
      }
      const matched = manifest.entries.find((e) => e.sha256 === actualSha256);
      if (matched) {
        return {
          trusted: true,
          sha256: actualSha256,
          matchedVersion: matched.version,
          trustMethod: 'external-manifest',
          manifestPath: manifestFilePath,
        };
      }
      return null;
    } catch (err: any) {
      return {
        trusted: false,
        sha256: actualSha256,
        error: `读取可信内核清单失败 (${manifestFilePath}): ${err?.message || '无访问权限或文件异常'}`,
      };
    }
  };

  // 3a. 优先检查应用内更新内核后同步到系统特权目录的 ACL 锁定清单 (ProgramData\NexLink\mihomo-manifest.json 及 service\mihomo-manifest.json)
  let firstManifestReadError: MihomoSourceTrustResult | null = null;
  if (!options?.manifestPath) {
    const svcDir = getServiceInstallDir();
    const lockedManifestCandidates = [
      path.join(path.dirname(svcDir), TRUSTED_MIHOMO_MANIFEST_FILENAME),
      path.join(svcDir, TRUSTED_MIHOMO_MANIFEST_FILENAME),
    ];
    for (const lockedManifestPath of lockedManifestCandidates) {
      if (path.resolve(lockedManifestPath).toLowerCase() !== candidateManifest.toLowerCase()) {
        const serviceManifestRes = tryVerifyManifestFile(lockedManifestPath, false);
        if (serviceManifestRes?.trusted) return serviceManifestRes;
        if (serviceManifestRes && !serviceManifestRes.trusted && !firstManifestReadError) {
          firstManifestReadError = serviceManifestRes;
        }
      }
    }
  }

  // 3b. 检查安装源同目录下的外部升级清单（要求安装源与清单父目录均具备管理员 ACL 锁定）
  const localManifestRes = tryVerifyManifestFile(candidateManifest, true);
  if (localManifestRes) return localManifestRes;

  if (firstManifestReadError) {
    return firstManifestReadError;
  }

  // 若两者均未命中但同目录本身处于不安全 ACL，明确指出未命中可信清单且源目录普通用户可写
  if (!fs.existsSync(candidateManifest)) {
    const binAcl = checkAclFn(resolvedBin);
    if (!binAcl.locked) {
      return {
        trusted: false,
        error: `mihomo.exe 未命中可信清单且安装源或其父目录 ACL 不安全（普通用户可写，拒绝信任）: ${binAcl.unsafePath || resolvedBin} (${binAcl.reason || 'ACL unlocked'})`,
      };
    }
  }

  return {
    trusted: false,
    sha256: actualSha256,
    error: `mihomo.exe 未通过可信来源验证（SHA-256 ${actualSha256.slice(0, 12)}... 不在可信版本清单中且无有效数字签名），禁止以 SYSTEM 权限安装或启动`,
  };
}

/**
 * 生成原生 Windows Service C# 源码 (严格纯 ASCII + C# 5.0 语法，兼容所有 Windows 10/11 内置 csc.exe)
 */
export function generateServiceCSharpSource(port: number = SERVICE_PORT): string {
  return buildServiceCSharpSource({
    port,
    serviceName: SERVICE_NAME,
    serviceVersion: SERVICE_VERSION,
    trustedMihomoHashes: Object.values(TRUSTED_MIHOMO_BUILTIN_HASHES),
  });
}

export class TunServiceManager {
  private readonly serviceDir: string;
  private readonly tokenPath: string;
  private readonly baseUrl: string;

  constructor(serviceDir?: string, port: number = SERVICE_PORT) {
    this.serviceDir = serviceDir || getServiceInstallDir();
    this.tokenPath = path.join(this.serviceDir, 'service.token');
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  public getServiceDir(): string {
    return this.serviceDir;
  }

  private readToken(): string {
    try {
      if (!fs.existsSync(this.tokenPath)) return '';
      const st = fs.lstatSync(this.tokenPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 256) {
        return '';
      }
      const raw = fs.readFileSync(this.tokenPath, 'utf8').replace(/^\uFEFF/, '').trim();
      return /^[a-f0-9]{64}$/i.test(raw) ? raw : '';
    } catch {
      return '';
    }
  }

  private async request<T = any>(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Record<string, any>,
    timeoutMs: number = 1500
  ): Promise<T> {
    const token = this.readToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        method,
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-NexLink-Token': token,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) {
        const err = new Error(json?.error || `HTTP ${res.status}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return json as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 毫秒级探测虚拟网卡特权服务状态
   */
  public async getServiceStatus(): Promise<TunServiceStatus> {
    if (process.platform !== 'win32') {
      return { installed: false, running: false, reachable: false };
    }

    // 1. 优先直接本地回环 Ping (<5ms，零子进程开销)
    const token = this.readToken();
    if (token) {
      try {
        const res = await this.request<{
          ok: boolean;
          version?: string;
          uwpLoopback?: boolean;
          coreRunning?: boolean;
          corePid?: number;
        }>('GET', '/ping', undefined, 700);
        if (res?.ok) {
          return {
            installed: true,
            running: true,
            reachable: true,
            version: res.version,
            uwpLoopback: res.uwpLoopback === true,
            coreRunning: Boolean(res.coreRunning),
            corePid: res.corePid || undefined,
          };
        }
      } catch {
        // 不可达时降级查询 Windows SCM 服务状态
      }
    }

    // 2. 通过原生 sc.exe query 异步查询服务安装与运行状态（不阻塞主进程事件循环）
    try {
      const { stdout: out } = await execFileAsync('sc.exe', ['query', SERVICE_NAME], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 1500,
      });
      const isRunning = /RUNNING/i.test(out);
      return {
        installed: true,
        running: isRunning,
        reachable: false,
      };
    } catch {
      return {
        installed: false,
        running: false,
        reachable: false,
      };
    }
  }

  /**
   * 快速判断特权服务是否已就绪可用
   */
  public async isServiceReady(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const status = await this.getServiceStatus();
    return status.reachable;
  }

  // 仅在确认服务没有处理请求时返回 false。超时或执行失败时不能重放写操作。
  public async tryUwpLoopback(action: LoopbackAction, sids: string[]): Promise<boolean> {
    if (!this.readToken()) return false;
    const status = await this.getServiceStatus();
    if (!status.reachable || !status.uwpLoopback) return false;
    try {
      const result = await this.request<{ ok: boolean; error?: string }>(
        'POST', '/uwp-loopback', { action, sids }, 10000
      );
      if (result?.ok !== true) throw new Error(result?.error || '服务返回无效响应');
      return true;
    } catch (err: any) {
      if (err?.status === 404) return false;
      throw new Error(`虚拟网卡服务设置回环豁免失败：${err?.message || '未知错误'}，请刷新列表确认状态`);
    }
  }

  /**
   * 一键安装并启动 Windows 虚拟网卡特权服务（仅需一次 UAC 授权，后续永久免管理员）
   * 关键兼容保障：
   * - 生成的 .ps1 与 .cs 全部为纯 ASCII 并附带 UTF-8 BOM，杜绝中文 Windows PowerShell 5.1 GBK 编码解析崩溃
   * - 通过 -EncodedCommand 启动 UAC 提权，杜绝含空格或中文用户名路径的参数截断
   * - 通过 .NET Process 直接调用 sc.exe，杜绝 PowerShell 5.1 引号吞噬
   */
  public async installService(
    isAlreadyAdmin: boolean = false,
    trustedMihomoPath?: string,
    sourceOptions?: VerifyMihomoSourceOptions
  ): Promise<{ success: boolean; error?: string }> {
    if (process.platform !== 'win32') {
      return { success: false, error: '仅 Windows 系统支持虚拟网卡服务模式' };
    }

    // 获取当前登录用户 SID，仅向当前用户授予 service.token 只读权限（拒绝其他本地用户读取）
    let currentUserPrincipal = '';
    try {
      const { stdout } = await execFileAsync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2000,
      });
      const sidMatch = stdout.match(/S-1-5-[0-9-]+/);
      if (sidMatch) currentUserPrincipal = `*${sidMatch[0]}`;
    } catch {
      // ignore
    }
    if (!currentUserPrincipal) {
      try {
        const uname = os.userInfo().username;
        if (uname && /^[a-zA-Z0-9._-]+$/.test(uname)) currentUserPrincipal = uname;
      } catch {
        // ignore
      }
    }

    const tmpDir = path.join(os.tmpdir(), `nexlink-svc-install-${Date.now()}`);
    const csPath = path.join(tmpDir, 'NexLinkService.cs');
    const psPath = path.join(tmpDir, 'install-service.ps1');
    const resultLogPath = path.join(tmpDir, 'install-result.txt');
    const token = crypto.randomBytes(32).toString('hex');

    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const csContent = '\uFEFF' + generateServiceCSharpSource(SERVICE_PORT);
      fs.writeFileSync(csPath, csContent, 'utf8');
      const csSha256 = crypto.createHash('sha256').update(fs.readFileSync(csPath)).digest('hex').toUpperCase();

      const trustRes = verifyMihomoInstallSource(trustedMihomoPath || '', sourceOptions);
      if (!trustRes.trusted || !trustRes.sha256) {
        return { success: false, error: trustRes.error || 'mihomo.exe 未通过可信来源验证，拒绝安装特权服务' };
      }
      const resolvedTrustedBin = path.resolve(trustedMihomoPath!);
      const expectedMihomoSha256 = trustRes.sha256;
      const escapedTrustedManifest = (trustRes.manifestPath || '').replace(/'/g, "''");

      const escapedServiceDir = this.serviceDir.replace(/'/g, "''");
      const escapedCsPath = csPath.replace(/'/g, "''");
      const escapedResultLog = resultLogPath.replace(/'/g, "''");
      const escapedUserPrincipal = currentUserPrincipal.replace(/'/g, "''");
      const escapedTrustedBin = resolvedTrustedBin.replace(/'/g, "''");
      const escapedFallbackResourcesDir = sourceOptions?.fallbackResourcesDir
        ? path.resolve(sourceOptions.fallbackResourcesDir).replace(/'/g, "''")
        : '';

      // 严格纯 ASCII PowerShell 脚本（杜绝中文 Windows GBK 编码解析引号报错）
      const installScript = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        `$serviceDir = '${escapedServiceDir}'`,
        `$csSrc = '${escapedCsPath}'`,
        `$expectedCsHash = '${csSha256}'`,
        `$resultLog = '${escapedResultLog}'`,
        `$serviceName = '${SERVICE_NAME}'`,
        `$displayName = '${SERVICE_DISPLAY_NAME}'`,
        `$tokenValue = '${token}'`,
        `$tokenReader = '${escapedUserPrincipal}'`,
        `$trustedBin = '${escapedTrustedBin}'`,
        `$trustedManifest = '${escapedTrustedManifest}'`,
        `$fallbackResourcesDir = '${escapedFallbackResourcesDir}'`,
        `$expectedMihomoHash = '${expectedMihomoSha256}'`,
        "$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
        "$appParentDir = Split-Path -Parent $serviceDir",
        "$binDir = Join-Path $serviceDir 'bin'",
        "$runtimeDir = Join-Path $serviceDir 'runtime'",
        "$lockedBinPath = Join-Path $binDir 'mihomo.exe'",
        "$lockedBinHashPath = Join-Path $serviceDir 'mihomo.sha256'",
        "$persistentManifestPath = Join-Path $appParentDir 'mihomo-manifest.json'",
        "$lockedManifestPath = Join-Path $serviceDir 'mihomo-manifest.json'",
        "$lockedWintunPath = Join-Path $runtimeDir 'wintun.dll'",
        "$exePath = Join-Path $serviceDir 'NexLinkService.exe'",
        "$tokenPath = Join-Path $serviceDir 'service.token'",
        "$lockedCsPath = Join-Path $serviceDir 'NexLinkService.cs'",
        "",
        "function Write-Result([string]$msg) {",
        "    [System.IO.File]::WriteAllText($resultLog, $msg, $utf8NoBom)",
        "}",
        "",
        "function Run-Native([string]$file, [string]$argsStr) {",
        "    $psi = New-Object System.Diagnostics.ProcessStartInfo",
        "    $psi.FileName = $file",
        "    $psi.Arguments = $argsStr",
        "    $psi.UseShellExecute = $false",
        "    $psi.CreateNoWindow = $true",
        "    $psi.RedirectStandardOutput = $true",
        "    $psi.RedirectStandardError = $true",
        "    $p = New-Object System.Diagnostics.Process",
        "    $p.StartInfo = $psi",
        "    [void]$p.Start()",
        "    $errTask = $p.StandardError.ReadToEndAsync()",
        "    $out = $p.StandardOutput.ReadToEnd()",
        "    $exited = $p.WaitForExit(20000)",
        "    if (-not $exited) { try { $p.Kill() } catch {}; return @{ Code = -1; Output = 'Process timed out' } }",
        "    $err = $errTask.GetAwaiter().GetResult()",
        "    return @{ Code = $p.ExitCode; Output = ($out + ' ' + $err).Trim() }",
        "}",
        "",
        "function Assert-NoReparseChain([string]$target) {",
        "    $cur = $target.TrimEnd('\\', '/')",
        "    $root = [System.IO.Path]::GetPathRoot($cur)",
        "    while ($cur -and ($cur -ne $root)) {",
        "        if (Test-Path -LiteralPath $cur) {",
        "            $it = Get-Item -LiteralPath $cur -Force",
        "            if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw ('Refusing reparse point in path chain: ' + $cur) }",
        "        }",
        "        $parent = [System.IO.Path]::GetDirectoryName($cur)",
        "        if (-not $parent -or $parent -eq $cur) { break }",
        "        $cur = $parent",
        "    }",
        "}",
        "",
        "Write-Result 'STEP:INIT'",
        "try {",
        "    Assert-NoReparseChain $serviceDir",
        "    New-Item -ItemType Directory -Force -Path $serviceDir | Out-Null",
        "    Assert-NoReparseChain $serviceDir",
        "",
        "    # Step 1: Locate Windows built-in .NET Framework 4.x csc.exe",
        "    $fwCandidates = @(",
        "        (Join-Path $env:WINDIR 'Microsoft.NET\\Framework64\\v4.0.30319'),",
        "        (Join-Path $env:WINDIR 'Microsoft.NET\\Framework\\v4.0.30319')",
        "    )",
        "    $fwDir = $null",
        "    foreach ($cand in $fwCandidates) {",
        "        if (Test-Path (Join-Path $cand 'csc.exe')) { $fwDir = $cand; break }",
        "    }",
        "    if (-not $fwDir) {",
        "        throw 'Cannot find .NET Framework 4.x csc.exe on this Windows machine.'",
        "    }",
        "    $cscPath = Join-Path $fwDir 'csc.exe'",
        "    $svcDll = Join-Path $fwDir 'System.ServiceProcess.dll'",
        "    $webDll = Join-Path $fwDir 'System.Web.Extensions.dll'",
        "",
        "    # Step 2: Stop and delete existing service if present",
        "    Write-Result 'STEP:CLEAN_OLD'",
        "    $existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue",
        "    if ($existing) {",
        "        try { Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue } catch {}",
        "        for ($i = 0; $i -lt 25; $i++) {",
        "            $svcCheck = Get-Service -Name $serviceName -ErrorAction SilentlyContinue",
        "            if (-not $svcCheck -or $svcCheck.Status -eq 'Stopped') { break }",
        "            Start-Sleep -Milliseconds 300",
        "        }",
        "        [void](Run-Native 'sc.exe' ('delete ' + $serviceName))",
        "        for ($i = 0; $i -lt 25; $i++) {",
        "            $qRes = Run-Native 'sc.exe' ('query ' + $serviceName)",
        "            if ($qRes.Code -eq 1060) { break }",
        "            Start-Sleep -Milliseconds 300",
        "        }",
        "    }",
        "",
        "    # Step 3: Reject reparse points (junction/symlink), create locked bin/runtime dirs, enforce owner & ACL with strict exit code checks",
        "    Write-Result 'STEP:TOKEN'",
        "    Assert-NoReparseChain $runtimeDir",
        "    Assert-NoReparseChain $binDir",
        "    New-Item -ItemType Directory -Force -Path $binDir | Out-Null",
        "    New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null",
        "    if ($appParentDir -and (Test-Path -LiteralPath $appParentDir)) {",
        "        $ownParentRes = Run-Native 'icacls.exe' ('\"' + $appParentDir + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "        if ($ownParentRes.Code -ne 0) { throw ('icacls parent directory owner lock failed (code ' + $ownParentRes.Code + '): ' + $ownParentRes.Output) }",
        "        $aclParentRes = Run-Native 'icacls.exe' ('\"' + $appParentDir + '\" /inheritance:r /grant:r \"*S-1-5-18:(OI)(CI)F\" /grant:r \"*S-1-5-32-544:(OI)(CI)F\" /grant:r \"*S-1-5-32-545:(RX)\" /Q')",
        "        if ($aclParentRes.Code -ne 0) { throw ('icacls parent directory ACL lock failed (code ' + $aclParentRes.Code + '): ' + $aclParentRes.Output) }",
        "    }",
        "    $ownDirRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "    if ($ownDirRes.Code -ne 0) { throw ('icacls directory owner lock failed (code ' + $ownDirRes.Code + '): ' + $ownDirRes.Output) }",
        "    $aclDirRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\" /inheritance:r /grant:r \"*S-1-5-18:(OI)(CI)F\" /grant:r \"*S-1-5-32-544:(OI)(CI)F\" /grant:r \"*S-1-5-32-545:(RX)\" /Q')",
        "    if ($aclDirRes.Code -ne 0) { throw ('icacls directory ACL lock failed (code ' + $aclDirRes.Code + '): ' + $aclDirRes.Output) }",
        "    Assert-NoReparseChain $runtimeDir",
        "    Assert-NoReparseChain $binDir",
        "    if (Test-Path -LiteralPath ($serviceDir + '\\*')) {",
        "        $ownSubRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\\*\" /setowner \"*S-1-5-32-544\" /T /Q')",
        "        if ($ownSubRes.Code -ne 0) { throw ('icacls subitem owner lock failed (code ' + $ownSubRes.Code + '): ' + $ownSubRes.Output) }",
        "        $aclSubRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\\*\" /grant:r \"*S-1-5-18:F\" \"*S-1-5-32-544:F\" /T /Q')",
        "        if ($aclSubRes.Code -ne 0) { throw ('icacls subitem ACL lock failed (code ' + $aclSubRes.Code + '): ' + $aclSubRes.Output) }",
        "    }",
        "    function Assert-SourceAclLocked([string]$target) {",
        "        $trustedSids = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')",
        "        $danger = [int]([System.Security.AccessControl.FileSystemRights]::WriteData -bor [System.Security.AccessControl.FileSystemRights]::AppendData -bor [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor [System.Security.AccessControl.FileSystemRights]::WriteAttributes -bor [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor [System.Security.AccessControl.FileSystemRights]::Delete -bor [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor [System.Security.AccessControl.FileSystemRights]::TakeOwnership)",
        "        $cur = $target.TrimEnd('\\', '/')",
        "        $root = [System.IO.Path]::GetPathRoot($cur)",
        "        $programData = [System.Environment]::GetFolderPath('CommonApplicationData').TrimEnd('\\', '/')",
        "        while ($cur -and ($cur -ne $root)) {",
        "            if (-not (Test-Path -LiteralPath $cur)) { throw ('Install source path missing: ' + $cur) }",
        "            if ($programData -and [string]::Equals($cur, $programData, [System.StringComparison]::OrdinalIgnoreCase)) { break }",
        "            $acl = Get-Acl -LiteralPath $cur",
        "            $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
        "            if ($trustedSids -notcontains $ownerSid) { throw ('Install source owner unsafe (untrusted owner SID ' + $ownerSid + '): ' + $cur) }",
        "            foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {",
        "                if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }",
        "                if ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) { continue }",
        "                $sid = $rule.IdentityReference.Value",
        "                if ($trustedSids -contains $sid) { continue }",
        "                if (([int]$rule.FileSystemRights -band $danger) -ne 0) { throw ('Install source ACL unsafe (writable by non-admin SID ' + $sid + '): ' + $cur) }",
        "            }",
        "            $parent = [System.IO.Path]::GetDirectoryName($cur)",
        "            if (-not $parent -or $parent -eq $cur) { break }",
        "            $cur = $parent",
        "        }",
        "    }",
        "    if (-not $trustedBin -or -not (Test-Path -LiteralPath $trustedBin)) { throw 'Trusted mihomo.exe binary path is required for service installation' }",
        "    $persistentManifestPath = Join-Path $appParentDir 'mihomo-manifest.json'",
        "    if ($trustedManifest) {",
        "        $fullTrustedManifest = [System.IO.Path]::GetFullPath($trustedManifest)",
        "        if ([string]::Equals($fullTrustedManifest, [System.IO.Path]::GetFullPath($lockedManifestPath), [System.StringComparison]::OrdinalIgnoreCase)) {",
        "            Assert-NoReparseChain $lockedManifestPath",
        "            Assert-SourceAclLocked $lockedManifestPath",
        "        } elseif ([string]::Equals($fullTrustedManifest, [System.IO.Path]::GetFullPath($persistentManifestPath), [System.StringComparison]::OrdinalIgnoreCase)) {",
        "            Assert-NoReparseChain $persistentManifestPath",
        "            Assert-SourceAclLocked $persistentManifestPath",
        "            Copy-Item -LiteralPath $persistentManifestPath -Destination $lockedManifestPath -Force",
        "        } else {",
        "            Assert-NoReparseChain $trustedBin",
        "            Assert-SourceAclLocked $trustedBin",
        "            Assert-NoReparseChain $trustedManifest",
        "            Assert-SourceAclLocked $trustedManifest",
        "            Copy-Item -LiteralPath $trustedManifest -Destination $lockedManifestPath -Force",
        "        }",
        "    }",
        "    if (Test-Path -LiteralPath $persistentManifestPath) {",
        "        $ownPmRes = Run-Native 'icacls.exe' ('\"' + $persistentManifestPath + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "        if ($ownPmRes.Code -ne 0) { throw ('icacls persistent manifest owner failed (code ' + $ownPmRes.Code + '): ' + $ownPmRes.Output) }",
        "        $aclPmRes = Run-Native 'icacls.exe' ('\"' + $persistentManifestPath + '\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\" /grant:r \"*S-1-5-32-545:(R)\" /Q')",
        "        if ($aclPmRes.Code -ne 0) { throw ('icacls persistent manifest ACL lock failed (code ' + $aclPmRes.Code + '): ' + $aclPmRes.Output) }",
        "    }",
        "    if (Test-Path -LiteralPath $lockedManifestPath) {",
        "        $ownLmRes = Run-Native 'icacls.exe' ('\"' + $lockedManifestPath + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "        if ($ownLmRes.Code -ne 0) { throw ('icacls locked manifest owner failed (code ' + $ownLmRes.Code + '): ' + $ownLmRes.Output) }",
        "        $aclLmRes = Run-Native 'icacls.exe' ('\"' + $lockedManifestPath + '\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\" /grant:r \"*S-1-5-32-545:(R)\" /Q')",
        "        if ($aclLmRes.Code -ne 0) { throw ('icacls locked manifest ACL lock failed (code ' + $aclLmRes.Code + '): ' + $aclLmRes.Output) }",
        "    }",
        "    if (Test-Path -LiteralPath $lockedBinPath) { Remove-Item -LiteralPath $lockedBinPath -Force -ErrorAction SilentlyContinue }",
        "    Copy-Item -LiteralPath $trustedBin -Destination $lockedBinPath -Force",
        "    $copiedMihomoHash = (Get-FileHash -LiteralPath $lockedBinPath -Algorithm SHA256).Hash.ToUpperInvariant()",
        "    if ($copiedMihomoHash -ne $expectedMihomoHash) { Remove-Item -LiteralPath $lockedBinPath -Force -ErrorAction SilentlyContinue; throw 'mihomo.exe copy integrity verification failed (SHA-256 mismatch)' }",
        `    $builtinMihomoHashes = @(${Object.values(TRUSTED_MIHOMO_BUILTIN_HASHES)
          .map((h) => `'${h.trim().toUpperCase()}'`)
          .join(',')})`,
        "    $sourceTrusted = ($builtinMihomoHashes -contains $copiedMihomoHash)",
        "    if (-not $sourceTrusted -and $trustedManifest -and (Test-Path -LiteralPath $lockedManifestPath)) {",
        "        $mObj = Get-Content -LiteralPath $lockedManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json",
        "        foreach ($entry in $mObj.entries) { if ($entry.sha256 -and ($entry.sha256.ToUpperInvariant() -eq $copiedMihomoHash)) { $sourceTrusted = $true; break } }",
        "    }",
        "    if (-not $sourceTrusted) {",
        "        $sig = Get-AuthenticodeSignature -LiteralPath $lockedBinPath",
        "        if ($sig -and $sig.Status -eq 'Valid' -and $sig.SignerCertificate -ne $null) { $sourceTrusted = $true }",
        "    }",
        "    if (-not $sourceTrusted) { Remove-Item -LiteralPath $lockedBinPath -Force -ErrorAction SilentlyContinue; throw 'Copied mihomo.exe failed post-copy trust verification (manifest/signature)' }",
        "    [System.IO.File]::WriteAllText($lockedBinHashPath, $copiedMihomoHash, $utf8NoBom)",
        "    $srcBinDir = Split-Path -Parent $trustedBin",
        "    $srcWintun = Join-Path $srcBinDir 'wintun.dll'",
        "    if (-not (Test-Path -LiteralPath $srcWintun) -and $fallbackResourcesDir) {",
        "        $fallbackWintun = Join-Path (Join-Path $fallbackResourcesDir 'mihomo') 'wintun.dll'",
        "        if (Test-Path -LiteralPath $fallbackWintun) { $srcWintun = $fallbackWintun }",
        "    }",
        "    if (Test-Path -LiteralPath $srcWintun) {",
        "        Assert-NoReparseChain $srcWintun",
        "        if (Test-Path -LiteralPath $lockedWintunPath) { Remove-Item -LiteralPath $lockedWintunPath -Force -ErrorAction SilentlyContinue }",
        "        Copy-Item -LiteralPath $srcWintun -Destination $lockedWintunPath -Force",
        "        $wHash = (Get-FileHash -LiteralPath $lockedWintunPath -Algorithm SHA256).Hash.ToUpperInvariant()",
        "        $validWintun = @('E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE','F7BA89005544BE9D85231A9E0D5F23B2D15B3311667E2DAD0DEBD344918A3F80','D694FA46AB4CFEBCB2632D094C7AA97278EEF2F8052438621766D863AE98A931','DAAD267411ECDC70A0535E274D2C3E9DA3D0084BDAC7662CB8424DD4A031B4D9')",
        "        if ($validWintun -notcontains $wHash) { Remove-Item -LiteralPath $lockedWintunPath -Force -ErrorAction SilentlyContinue; throw ('wintun.dll SHA-256 mismatch: ' + $wHash) }",
        "    }",
        "    $allowedRuleExts = @('.mrs', '.dat', '.mmdb', '.metadb', '.yaml', '.yml', '.list', '.txt')",
        "    $srcRulesDir = Join-Path (Split-Path -Parent $srcBinDir) 'rules'",
        "    if (Test-Path -LiteralPath $srcRulesDir) {",
        "        Assert-NoReparseChain $srcRulesDir",
        "        Get-ChildItem -LiteralPath $srcRulesDir -File | Where-Object { (-not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) -and ($allowedRuleExts -contains $_.Extension.ToLowerInvariant()) } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $runtimeDir $_.Name) -Force }",
        "    }",
        "    if ($fallbackResourcesDir) {",
        "        $fallbackRulesDir = Join-Path $fallbackResourcesDir 'rules'",
        "        if (Test-Path -LiteralPath $fallbackRulesDir) {",
        "            Assert-NoReparseChain $fallbackRulesDir",
        "            Get-ChildItem -LiteralPath $fallbackRulesDir -File | Where-Object { (-not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) -and ($allowedRuleExts -contains $_.Extension.ToLowerInvariant()) } | ForEach-Object {",
        "                $destRule = Join-Path $runtimeDir $_.Name",
        "                if (-not (Test-Path -LiteralPath $destRule)) { Copy-Item -LiteralPath $_.FullName -Destination $destRule -Force }",
        "            }",
        "        }",
        "    }",
        "    foreach ($reqRule in @('geoip.metadb', 'geosite.dat')) {",
        "        if (-not (Test-Path -LiteralPath (Join-Path $runtimeDir $reqRule))) {",
        "            throw ('Missing required rule database for service runtime: ' + $reqRule)",
        "        }",
        "    }",
        "    [System.IO.File]::WriteAllText($tokenPath, $tokenValue, $utf8NoBom)",
        "    if (-not $tokenReader) { throw 'Cannot determine current user principal for service.token ACL' }",
        "    $aclTokRes = Run-Native 'icacls.exe' ('\"' + $tokenPath + '\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\" /grant:r \"' + $tokenReader + ':(R)\" /Q')",
        "    if ($aclTokRes.Code -ne 0) { throw ('icacls token ACL lock failed (code ' + $aclTokRes.Code + '): ' + $aclTokRes.Output) }",
        "",
        "    # Step 4: Copy C# source into ACL-locked dir FIRST, then verify SHA-256 before compiling (zero TOCTOU)",
        "    Write-Result 'STEP:COMPILE'",
        "    Copy-Item -LiteralPath $csSrc -Destination $lockedCsPath -Force",
        "    $actualCsHash = (Get-FileHash -Path $lockedCsPath -Algorithm SHA256).Hash.ToUpperInvariant()",
        "    if ($actualCsHash -ne $expectedCsHash) { Remove-Item -LiteralPath $lockedCsPath -Force -ErrorAction SilentlyContinue; throw 'C# source integrity check failed (TOCTOU detected)' }",
        "    $cscArgs = '/nologo /optimize+ /target:exe /r:\"' + $svcDll + '\" /r:\"' + $webDll + '\" /out:\"' + $exePath + '\" \"' + $lockedCsPath + '\"'",
        "    $cRes = Run-Native $cscPath $cscArgs",
        "    if ($cRes.Code -ne 0 -or -not (Test-Path $exePath)) {",
        "        throw ('csc.exe compile failed (code ' + $cRes.Code + '): ' + $cRes.Output)",
        "    }",
        "    $aclPostOwnerRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\\*\" /setowner \"*S-1-5-32-544\" /T /Q')",
        "    if ($aclPostOwnerRes.Code -ne 0) { throw ('icacls subitem owner lock failed (code ' + $aclPostOwnerRes.Code + '): ' + $aclPostOwnerRes.Output) }",
        "",
        "    # Step 5: Register Windows Service (LocalSystem, auto-start)",
        "    Write-Result 'STEP:REGISTER'",
        "    $createArgs = 'create ' + $serviceName + ' binPath= \"\\\"' + $exePath + '\\\"\" start= auto DisplayName= \"' + $displayName + '\"'",
        "    $rRes = Run-Native 'sc.exe' $createArgs",
        "    if ($rRes.Code -ne 0) {",
        "        throw ('sc.exe create failed (code ' + $rRes.Code + '): ' + $rRes.Output)",
        "    }",
        "    [void](Run-Native 'sc.exe' ('description ' + $serviceName + ' \"NexLink TUN Core Privilege Service\"'))",
        "    [void](Run-Native 'sc.exe' ('failure ' + $serviceName + ' reset= 86400 actions= restart/3000/restart/5000/\"\"/0'))",
        "",
        "    # Step 6: Start Windows Service",
        "    Write-Result 'STEP:START'",
        "    $sRes = Run-Native 'sc.exe' ('start ' + $serviceName)",
        "    if ($sRes.Code -ne 0) {",
        "        throw ('sc.exe start failed (code ' + $sRes.Code + '): ' + $sRes.Output)",
        "    }",
        "",
        "    Write-Result 'OK'",
        "} catch {",
        "    Write-Result ('ERROR: ' + $_.Exception.Message)",
        "    exit 1",
        "}",
      ].join('\r\n');

      fs.writeFileSync(psPath, '\uFEFF' + installScript, 'utf8');
      const psSha256 = crypto.createHash('sha256').update(fs.readFileSync(psPath)).digest('hex').toUpperCase();

      if (isAlreadyAdmin) {
        try {
          await execFileAsync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psPath],
            { windowsHide: true, timeout: 35000 }
          );
        } catch (adminErr: any) {
          if (!fs.existsSync(resultLogPath)) {
            throw adminErr;
          }
        }
      } else {
        // 提权后先将 install-service.ps1 读入内存字节，对内存字节校验 SHA-256 后直接执行，彻底消除 TOCTOU
        const escapedPsPath = psPath.replace(/'/g, "''");
        const elevatedBootstrap = [
          "$ErrorActionPreference = 'Stop'",
          `$rawBytes = [System.IO.File]::ReadAllBytes('${escapedPsPath}')`,
          "$sha = [System.Security.Cryptography.SHA256]::Create()",
          "$h = ([System.BitConverter]::ToString($sha.ComputeHash($rawBytes)) -replace '-', '').ToUpperInvariant()",
          `if ($h -ne '${psSha256}') { throw 'Install script integrity check failed (TOCTOU detected)' }`,
          "$scriptText = [System.Text.Encoding]::UTF8.GetString($rawBytes).TrimStart([char]0xFEFF)",
          "Invoke-Expression $scriptText",
        ].join('\n');
        const encodedBootstrap = encodePowerShellCommand(elevatedBootstrap);
        const launcherScript = [
          "$ErrorActionPreference = 'Stop'",
          `$argStr = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encodedBootstrap}'`,
          "$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argStr -Verb RunAs -Wait -PassThru -WindowStyle Hidden",
          "exit $proc.ExitCode",
        ].join('\n');

        try {
          await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-WindowStyle',
              'Hidden',
              '-EncodedCommand',
              encodePowerShellCommand(launcherScript),
            ],
            { windowsHide: true, timeout: 60000 }
          );
        } catch (elevErr: any) {
          // 若脚本本身退出码为 1，resultLogPath 中已记录真实错误原因，优先读取它
          if (!fs.existsSync(resultLogPath)) {
            throw elevErr;
          }
        }
      }

      // 检查安装脚本输出
      if (fs.existsSync(resultLogPath)) {
        const resText = fs.readFileSync(resultLogPath, 'utf8').replace(/^\uFEFF/, '').trim();
        if (resText.startsWith('ERROR:')) {
          return { success: false, error: resText.replace(/^ERROR:\s*/, '') };
        }
        if (resText !== 'OK') {
          return { success: false, error: `服务安装中断在阶段 [${resText}]，请检查安全软件拦截或重试。` };
        }
      } else {
        return { success: false, error: '未收到管理员授权（UAC 已取消），服务未安装。' };
      }

      // 轮询确认服务 HTTP 控制通道真正就绪
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 300));
        const st = await this.getServiceStatus();
        if (st.reachable && st.uwpLoopback) {
          console.log('[TunServiceManager] NexLinkCoreService 安装并握手就绪！');
          return { success: true };
        }
      }

      return { success: false, error: '服务已注册启动但本地通信通道 (127.0.0.1:33211) 响应超时，请检查安全软件拦截。' };
    } catch (err: any) {
      const msg = String(err?.stderr || err?.message || err);
      if (msg.toLowerCase().includes('canceled') || msg.includes('1223') || msg.includes('取消')) {
        return { success: false, error: '已取消管理员授权，服务未安装。' };
      }
      return { success: false, error: `安装虚拟网卡服务失败: ${msg}` };
    } finally {
      try {
        if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  /**
   * 卸载 Windows 虚拟网卡特权服务
   */
  public async uninstallService(isAlreadyAdmin: boolean = false): Promise<{ success: boolean; error?: string }> {
    if (process.platform !== 'win32') {
      return { success: false, error: '仅支持 Windows 系统' };
    }

    await this.stopCoreViaService().catch(() => {});

    const escapedServiceDir = this.serviceDir.replace(/'/g, "''");
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `Stop-Service -Name '${SERVICE_NAME}' -Force`,
      `for ($i = 0; $i -lt 25; $i++) { $s = Get-Service -Name '${SERVICE_NAME}' -ErrorAction SilentlyContinue; if (-not $s -or $s.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 300 }`,
      `& sc.exe delete '${SERVICE_NAME}' | Out-Null`,
      `for ($i = 0; $i -lt 20; $i++) { & sc.exe query '${SERVICE_NAME}' | Out-Null; if ($LASTEXITCODE -eq 1060) { break }; Start-Sleep -Milliseconds 300 }`,
      `if (Test-Path '${escapedServiceDir}') { Remove-Item -Path '${escapedServiceDir}' -Recurse -Force }`,
    ].join('\n');
    const encodedUninstall = encodePowerShellCommand(script);

    try {
      // 卸载脚本全程通过 -EncodedCommand 传递，零 %TEMP% 落盘文件，彻底消除 TOCTOU
      if (isAlreadyAdmin) {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedUninstall],
          { windowsHide: true, timeout: 25000 }
        );
      } else {
        const launcherScript = [
          "$ErrorActionPreference = 'Stop'",
          `$argStr = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encodedUninstall}'`,
          "Start-Process -FilePath 'powershell.exe' -ArgumentList $argStr -Verb RunAs -Wait -WindowStyle Hidden",
        ].join('\n');

        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-EncodedCommand',
            encodePowerShellCommand(launcherScript),
          ],
          { windowsHide: true, timeout: 35000 }
        );
      }

      return { success: true };
    } catch (err: any) {
      const msg = String(err?.stderr || err?.message || err);
      if (msg.toLowerCase().includes('canceled') || msg.includes('1223') || msg.includes('取消')) {
        return { success: false, error: '已取消管理员授权，服务未卸载。' };
      }
      return { success: false, error: `卸载服务失败: ${msg}` };
    }
  }

  /**
   * 通过特权服务拉起 Mihomo 核心（以 LocalSystem 权限运行，直接支持 Wintun 虚拟网卡）
   */
  public async startCoreViaService(
    params: ServiceStartCoreParams
  ): Promise<{ ok: boolean; pid?: number; error?: string }> {
    try {
      let configContent = params.configContent;
      if (!configContent && params.configPath && fs.existsSync(params.configPath)) {
        configContent = fs.readFileSync(params.configPath, 'utf8');
      }
      const payload = {
        ...params,
        configContent,
      };
      const res = await this.request<{ ok: boolean; pid?: number; error?: string }>(
        'POST',
        '/start',
        payload,
        8000
      );
      return { ok: Boolean(res?.ok), pid: res?.pid, error: res?.error };
    } catch (err: any) {
      return { ok: false, error: err?.message || '调用虚拟网卡服务启动核心失败' };
    }
  }

  /**
   * 通过特权服务安全校验并原子写入锁定目录 config.yaml，供运行中的核心热重载
   * 兼容旧版 1.0.0 服务：遇到 HTTP 404 时返回 unsupported: true 供调用方降级重启
   */
  public async reloadCoreViaService(configContent: string): Promise<{
    ok: boolean;
    lockedConfigPath?: string;
    unsupported?: boolean;
    statusCode?: number;
    error?: string;
  }> {
    try {
      if (!configContent || typeof configContent !== 'string') {
        return { ok: false, error: 'Missing configContent' };
      }
      const res = await this.request<{ ok: boolean; lockedConfigPath?: string; error?: string }>(
        'POST',
        '/reload',
        { configContent },
        8000
      );
      return {
        ok: Boolean(res?.ok),
        lockedConfigPath: res?.lockedConfigPath,
        error: res?.error,
      };
    } catch (err: any) {
      if (err?.status === 404) {
        return {
          ok: false,
          unsupported: true,
          statusCode: 404,
          error: err?.message || 'Service does not support /reload (HTTP 404)',
        };
      }
      return {
        ok: false,
        statusCode: typeof err?.status === 'number' ? err.status : undefined,
        error: err?.message || '调用虚拟网卡服务热重载配置失败',
      };
    }
  }

  /**
   * 通过特权服务停止托管的 Mihomo 核心并清理 TUN 路由
   */
  public async stopCoreViaService(): Promise<boolean> {
    try {
      const res = await this.request<{ ok: boolean }>('POST', '/stop', {}, 4000);
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  /**
   * 通过特权服务触发清理 TUN 路由及刷新 Windows DNS 缓存
   */
  public async cleanupRoutesViaService(): Promise<boolean> {
    try {
      const res = await this.request<{ ok: boolean }>('POST', '/cleanup-routes', {}, 4000);
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  /**
   * 同步更新后的 Mihomo 内核指纹（及已安装服务二进制）到受 SYSTEM/Administrators ACL 保护的特权目录
   * 区分「安装/启动校验已有清单」与「主进程在线更新/回退后提权写入新指纹」：
   * - 始终校验 mihomo.exe 文件名、普通非符号链接文件、>=1MB、PE MZ 头、版本号格式与 SHA-256 一致性；
   * - 通过 verifyMihomoInstallSource，或经由受控目录 (realpathSync 锁定) + verifiedUpdate 来源凭证 + `-v` 自检放行提权同步。
   */
  public async syncUpdatedCoreToService(
    newBinPath: string,
    version: string,
    expectedSha256: string,
    isAlreadyAdmin: boolean,
    sourceOptions?: SyncUpdatedCoreOptions
  ): Promise<{ success: boolean; serviceRestarted?: boolean; error?: string }> {
    if (process.platform !== 'win32') {
      return { success: false, error: '仅 Windows 支持同步特权服务核心指纹' };
    }
    const normalizedVersion = (version || '').trim();
    if (!/^v?\d+\.\d+\.\d+([-.][a-zA-Z0-9._]+)?$/.test(normalizedVersion)) {
      return { success: false, error: '无效的版本号格式，拒绝同步特权服务核心指纹' };
    }
    const resolvedBin = path.resolve(newBinPath);
    const normalizedHash = (expectedSha256 || '').trim().toUpperCase();
    if (!fs.existsSync(resolvedBin) || !/^[A-F0-9]{64}$/.test(normalizedHash)) {
      return { success: false, error: '无效的新内核路径或 SHA-256 指纹' };
    }
    if (path.basename(resolvedBin).toLowerCase() !== 'mihomo.exe') {
      return { success: false, error: '可信核心文件名必须为 mihomo.exe' };
    }

    const binLstat = fs.lstatSync(resolvedBin);
    if (!binLstat.isFile() || binLstat.isSymbolicLink() || binLstat.size < 1024 * 1024) {
      return { success: false, error: '新内核文件非法（非普通可执行文件、体积过小或为符号链接）' };
    }

    const realBinPath = fs.realpathSync(resolvedBin);
    if (path.basename(realBinPath).toLowerCase() !== 'mihomo.exe') {
      return { success: false, error: '解析真实路径后核心文件名非法，拒绝同步' };
    }

    const binBytes = fs.readFileSync(realBinPath);
    if (binBytes.length < 2 || binBytes[0] !== 0x4d || binBytes[1] !== 0x5a) {
      return { success: false, error: '新内核缺少合法 PE MZ 文件头' };
    }
    const actualSha256 = crypto.createHash('sha256').update(binBytes).digest('hex').toUpperCase();
    if (actualSha256 !== normalizedHash) {
      return {
        success: false,
        error: '新内核文件实际 SHA-256 与预期指纹不一致，拒绝同步',
      };
    }

    // 1. 优先尝试已有可信安装源校验（内置清单 / Authenticode 数字签名 / ACL 锁定清单与源目录）
    const trustRes = verifyMihomoInstallSource(realBinPath, sourceOptions);
    if (!trustRes.trusted) {
      // 2. 在线更新 / 回退路径：新版本尚未写入 ProgramData\NexLink\mihomo-manifest.json，
      //    必须由主进程核心更新器提供受控目录白名单 + 更新来源凭证 + `-v` 可执行自检，绝不放行任意路径伪造二进制
      const verifiedUpdate = sourceOptions?.verifiedUpdate;
      if (!verifiedUpdate) {
        return {
          success: false,
          error: trustRes.error || '新内核未通过可信来源验证，拒绝同步至特权服务清单',
        };
      }

      const allowedDirs = Array.isArray(verifiedUpdate.allowedSourceDirs)
        ? verifiedUpdate.allowedSourceDirs.filter((d) => typeof d === 'string' && d.trim().length > 0)
        : [];
      if (allowedDirs.length === 0) {
        return { success: false, error: '未提供受控更新目录白名单，拒绝同步特权服务清单' };
      }

      const isInsideAllowedDir = allowedDirs.some((dir) => {
        try {
          if (!fs.existsSync(dir)) return false;
          const realDir = fs.realpathSync(path.resolve(dir));
          const normDir = realDir.toLowerCase();
          const normBin = realBinPath.toLowerCase();
          const rel = path.relative(normDir, normBin);
          return (
            rel !== '' &&
            rel !== '..' &&
            !rel.startsWith('..' + path.sep) &&
            !rel.startsWith('../') &&
            !path.isAbsolute(rel)
          );
        } catch {
          return false;
        }
      });
      if (!isInsideAllowedDir) {
        return {
          success: false,
          error: `安全拦截: 新内核路径 (${realBinPath}) 不在主进程受控更新目录内，拒绝提权同步`,
        };
      }

      if (verifiedUpdate.kind === 'github-release') {
        const dlUrl = (verifiedUpdate.downloadUrl || '').trim();
        if (!/^https:\/\/github\.com\/MetaCubeX\/mihomo\/releases\/download\/.+/i.test(dlUrl)) {
          return {
            success: false,
            error: '安全拦截: 更新来源 URL 非官方 MetaCubeX/mihomo Release 地址，拒绝同步',
          };
        }
      } else {
        return { success: false, error: '无效的更新来源类型，拒绝同步' };
      }

      let verOutput = '';
      try {
        verOutput = sourceOptions?.verifyBinaryVersion
          ? sourceOptions.verifyBinaryVersion(realBinPath)
          : execFileSync(realBinPath, ['-v'], {
              encoding: 'utf8',
              timeout: 4000,
              windowsHide: true,
            });
      } catch (verErr: any) {
        return {
          success: false,
          error: `新内核 -v 自检执行失败，拒绝同步: ${verErr?.message || verErr}`,
        };
      }

      const normalizedVerNoV = normalizedVersion.replace(/^v/i, '').toLowerCase();
      if (
        !/mihomo|clash\.meta/i.test(verOutput) ||
        !verOutput.toLowerCase().includes(normalizedVerNoV)
      ) {
        return {
          success: false,
          error: `新内核 -v 版本校验不匹配 (预期 ${normalizedVersion})，拒绝同步`,
        };
      }
    }

    const tmpDir = path.join(os.tmpdir(), `nexlink-core-sync-${Date.now()}`);
    const psPath = path.join(tmpDir, 'sync-core.ps1');
    const resultLogPath = path.join(tmpDir, 'sync-result.txt');

    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const escapedServiceDir = this.serviceDir.replace(/'/g, "''");
      const escapedNewBin = realBinPath.replace(/'/g, "''");
      const escapedVersion = normalizedVersion.replace(/'/g, "''");
      const escapedResultLog = resultLogPath.replace(/'/g, "''");
      const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';

      const syncScript = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        `$serviceDir = '${escapedServiceDir}'`,
        `$newBin = '${escapedNewBin}'`,
        `$expectedHash = '${normalizedHash}'`,
        `$coreVer = '${escapedVersion}'`,
        `$coreArch = '${arch}'`,
        `$serviceName = '${SERVICE_NAME}'`,
        `$resultLog = '${escapedResultLog}'`,
        "$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
        "$appParentDir = Split-Path -Parent $serviceDir",
        "$binDir = Join-Path $serviceDir 'bin'",
        "$runtimeDir = Join-Path $serviceDir 'runtime'",
        "$lockedBinPath = Join-Path $binDir 'mihomo.exe'",
        "$lockedBinHashPath = Join-Path $serviceDir 'mihomo.sha256'",
        "$persistentManifestPath = Join-Path $appParentDir 'mihomo-manifest.json'",
        "$lockedManifestPath = Join-Path $serviceDir 'mihomo-manifest.json'",
        "function Write-Result([string]$msg) { [System.IO.File]::WriteAllText($resultLog, $msg, $utf8NoBom) }",
        "function Assert-NoReparseChain([string]$target) {",
        "    $cur = $target.TrimEnd('\\', '/')",
        "    $root = [System.IO.Path]::GetPathRoot($cur)",
        "    while ($cur -and ($cur -ne $root)) {",
        "        if (Test-Path -LiteralPath $cur) {",
        "            $it = Get-Item -LiteralPath $cur -Force",
        "            if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw ('Refusing reparse point in path chain: ' + $cur) }",
        "        }",
        "        $parent = [System.IO.Path]::GetDirectoryName($cur)",
        "        if (-not $parent -or $parent -eq $cur) { break }",
        "        $cur = $parent",
        "    }",
        "}",
        "function Run-Native([string]$exe, [string]$argLine) {",
        "    $psi = New-Object System.Diagnostics.ProcessStartInfo",
        "    $psi.FileName = $exe",
        "    $psi.Arguments = $argLine",
        "    $psi.UseShellExecute = $false",
        "    $psi.RedirectStandardOutput = $true",
        "    $psi.RedirectStandardError = $true",
        "    $psi.CreateNoWindow = $true",
        "    $p = [System.Diagnostics.Process]::Start($psi)",
        "    $out = $p.StandardOutput.ReadToEnd()",
        "    $err = $p.StandardError.ReadToEnd()",
        "    $p.WaitForExit()",
        "    return @{ Code = $p.ExitCode; Output = ($out + \"`n\" + $err).Trim() }",
        "}",
        "try {",
        "    Assert-NoReparseChain $newBin",
        "    Assert-NoReparseChain $serviceDir",
        "    Assert-NoReparseChain $binDir",
        "    Assert-NoReparseChain $runtimeDir",
        "    if (-not (Test-Path -LiteralPath $appParentDir)) { New-Item -ItemType Directory -Path $appParentDir -Force | Out-Null }",
        "    if (-not (Test-Path -LiteralPath $serviceDir)) { New-Item -ItemType Directory -Path $serviceDir -Force | Out-Null }",
        "    if (-not (Test-Path -LiteralPath $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }",
        "    if (-not (Test-Path -LiteralPath $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }",
        "    $ownAppRes = Run-Native 'icacls.exe' ('\"' + $appParentDir + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "    if ($ownAppRes.Code -ne 0) { throw ('icacls appParentDir owner lock failed: ' + $ownAppRes.Output) }",
        "    $aclAppRes = Run-Native 'icacls.exe' ('\"' + $appParentDir + '\" /inheritance:r /grant:r \"*S-1-5-18:(OI)(CI)(F)\" /grant:r \"*S-1-5-32-544:(OI)(CI)(F)\" /grant:r \"*S-1-5-32-545:(RX)\" /Q')",
        "    if ($aclAppRes.Code -ne 0) { throw ('icacls appParentDir lock failed: ' + $aclAppRes.Output) }",
        "    $ownDirRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "    if ($ownDirRes.Code -ne 0) { throw ('icacls serviceDir owner lock failed: ' + $ownDirRes.Output) }",
        "    $aclDirRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\" /inheritance:r /grant:r \"*S-1-5-18:(OI)(CI)(F)\" /grant:r \"*S-1-5-32-544:(OI)(CI)(F)\" /grant:r \"*S-1-5-32-545:(RX)\" /Q')",
        "    if ($aclDirRes.Code -ne 0) { throw ('icacls serviceDir lock failed: ' + $aclDirRes.Output) }",
        "    Assert-NoReparseChain $binDir",
        "    Assert-NoReparseChain $runtimeDir",
        "    $entriesList = New-Object System.Collections.ArrayList",
        "    $readManifestSrc = $null",
        "    if (Test-Path -LiteralPath $persistentManifestPath) { $readManifestSrc = $persistentManifestPath }",
        "    elseif (Test-Path -LiteralPath $lockedManifestPath) { $readManifestSrc = $lockedManifestPath }",
        "    if ($readManifestSrc) {",
        "        try {",
        "            $oldObj = Get-Content -LiteralPath $readManifestSrc -Raw -Encoding UTF8 | ConvertFrom-Json",
        "            if ($oldObj -and $oldObj.entries) {",
        "                foreach ($e in $oldObj.entries) {",
        "                    if ($e -and $e.sha256 -and ($e.sha256.ToUpperInvariant() -ne $expectedHash)) {",
        "                        [void]$entriesList.Add(@{ version = [string]$e.version; arch = [string]$e.arch; sha256 = ([string]$e.sha256).ToUpperInvariant() })",
        "                    }",
        "                }",
        "            }",
        "        } catch {}",
        "    }",
        "    [void]$entriesList.Add(@{ version = $coreVer; arch = $coreArch; sha256 = $expectedHash })",
        "    $manifestJson = (@{ schemaVersion = 1; entries = $entriesList } | ConvertTo-Json -Depth 4)",
        "    [System.IO.File]::WriteAllText($persistentManifestPath, $manifestJson, $utf8NoBom)",
        "    $ownPmRes = Run-Native 'icacls.exe' ('\"' + $persistentManifestPath + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "    if ($ownPmRes.Code -ne 0) { throw ('icacls persistent manifest owner lock failed: ' + $ownPmRes.Output) }",
        "    $aclPmRes = Run-Native 'icacls.exe' ('\"' + $persistentManifestPath + '\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\" /grant:r \"*S-1-5-32-545:(R)\" /Q')",
        "    if ($aclPmRes.Code -ne 0) { throw ('icacls persistent manifest lock failed: ' + $aclPmRes.Output) }",
        "    [System.IO.File]::WriteAllText($lockedManifestPath, $manifestJson, $utf8NoBom)",
        "    $qRes = Run-Native 'sc.exe' ('query ' + $serviceName)",
        "    $wasRunning = ($qRes.Code -eq 0 -and $qRes.Output -match 'RUNNING')",
        "    $serviceRestarted = $false",
        "    if ($qRes.Code -eq 0) {",
        "        if ($wasRunning) {",
        "            [void](Run-Native 'sc.exe' ('stop ' + $serviceName))",
        "            for ($i = 0; $i -lt 25; $i++) {",
        "                Start-Sleep -Milliseconds 200",
        "                $qr = Run-Native 'sc.exe' ('query ' + $serviceName)",
        "                if ($qr.Output -match 'STOPPED') { break }",
        "            }",
        "        }",
        "        Copy-Item -LiteralPath $newBin -Destination $lockedBinPath -Force",
        "        $copiedHash = (Get-FileHash -LiteralPath $lockedBinPath -Algorithm SHA256).Hash.ToUpperInvariant()",
        "        if ($copiedHash -ne $expectedHash) { Remove-Item -LiteralPath $lockedBinPath -Force -ErrorAction SilentlyContinue; throw 'Copied mihomo.exe SHA-256 mismatch' }",
        "        [System.IO.File]::WriteAllText($lockedBinHashPath, $copiedHash, $utf8NoBom)",
        "        if ($wasRunning) {",
        "            $sRes = Run-Native 'sc.exe' ('start ' + $serviceName)",
        "            if ($sRes.Code -ne 0) { throw ('sc start failed: ' + $sRes.Output) }",
        "            $serviceRestarted = $true",
        "        }",
        "    }",
        "    if (Test-Path -LiteralPath ($serviceDir + '\\*')) {",
        "        $ownSubRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\\*\" /setowner \"*S-1-5-32-544\" /T /Q')",
        "        if ($ownSubRes.Code -ne 0) { throw ('icacls subitem owner lock failed: ' + $ownSubRes.Output) }",
        "        $aclSubRes = Run-Native 'icacls.exe' ('\"' + $serviceDir + '\\*\" /grant:r \"*S-1-5-18:F\" \"*S-1-5-32-544:F\" /T /Q')",
        "        if ($aclSubRes.Code -ne 0) { throw ('icacls subitem lock failed: ' + $aclSubRes.Output) }",
        "    }",
        "    if (Test-Path -LiteralPath $lockedManifestPath) {",
        "        $ownLmRes = Run-Native 'icacls.exe' ('\"' + $lockedManifestPath + '\" /setowner \"*S-1-5-32-544\" /Q')",
        "        if ($ownLmRes.Code -ne 0) { throw ('icacls locked manifest owner lock failed: ' + $ownLmRes.Output) }",
        "        $aclLmRes = Run-Native 'icacls.exe' ('\"' + $lockedManifestPath + '\" /inheritance:r /grant:r \"*S-1-5-18:(F)\" /grant:r \"*S-1-5-32-544:(F)\" /grant:r \"*S-1-5-32-545:(R)\" /Q')",
        "        if ($aclLmRes.Code -ne 0) { throw ('icacls locked manifest lock failed: ' + $aclLmRes.Output) }",
        "    }",
        "    if ($serviceRestarted) { Write-Result 'OK:RESTARTED' } else { Write-Result 'OK:SYNCED' }",
        "} catch {",
        "    Write-Result ('ERROR: ' + $_.Exception.Message)",
        "    exit 1",
        "}",
      ].join('\r\n');

      fs.writeFileSync(psPath, '\uFEFF' + syncScript, 'utf8');
      const psSha256 = crypto.createHash('sha256').update(fs.readFileSync(psPath)).digest('hex').toUpperCase();

      if (sourceOptions?.executePowerShell) {
        const mockRes = await sourceOptions.executePowerShell(psPath, syncScript);
        if (mockRes.startsWith('OK:')) {
          return { success: true, serviceRestarted: mockRes === 'OK:RESTARTED' };
        }
        return { success: false, error: mockRes || '服务核心指纹同步未返回确认结果' };
      }

      if (isAlreadyAdmin) {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psPath],
          { windowsHide: true, timeout: 30000 }
        );
      } else {
        const escapedPsPath = psPath.replace(/'/g, "''");
        const elevatedBootstrap = [
          "$ErrorActionPreference = 'Stop'",
          `$rawBytes = [System.IO.File]::ReadAllBytes('${escapedPsPath}')`,
          "$sha = [System.Security.Cryptography.SHA256]::Create()",
          "$h = ([System.BitConverter]::ToString($sha.ComputeHash($rawBytes)) -replace '-', '').ToUpperInvariant()",
          `if ($h -ne '${psSha256}') { throw 'Sync script integrity check failed (TOCTOU detected)' }`,
          "$scriptText = [System.Text.Encoding]::UTF8.GetString($rawBytes).TrimStart([char]0xFEFF)",
          "Invoke-Expression $scriptText",
        ].join('\n');
        const launcherScript = [
          "$ErrorActionPreference = 'Stop'",
          `$argStr = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encodePowerShellCommand(elevatedBootstrap)}'`,
          "$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argStr -Verb RunAs -Wait -PassThru -WindowStyle Hidden",
          "exit $proc.ExitCode",
        ].join('\n');
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShellCommand(launcherScript)],
          { windowsHide: true, timeout: 45000 }
        );
      }

      const logContent = fs.existsSync(resultLogPath) ? fs.readFileSync(resultLogPath, 'utf8').trim() : '';
      if (logContent.startsWith('OK:')) {
        return { success: true, serviceRestarted: logContent === 'OK:RESTARTED' };
      }
      return { success: false, error: logContent || '服务核心指纹同步未返回确认结果' };
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (msg.includes('canceled by the user') || msg.includes('1223')) {
        return { success: false, error: '用户取消了管理员 UAC 授权，服务指纹未同步' };
      }
      return { success: false, error: msg || '同步服务指纹失败' };
    } finally {
      try {
        if (fs.existsSync(tmpDir)) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  }
}

export const tunServiceManager = new TunServiceManager();

export interface TunServiceInstallController {
  getMihomoExePath: () => string;
  getBundledMihomoExePath: () => string;
  setMihomoExePath: (exePath: string) => void;
}

export interface TunServiceInstallResult {
  success: boolean;
  error?: string;
  usedBundledFallback?: boolean;
  fallbackFromPath?: string;
  warning?: string;
}

/**
 * 将未登记到服务可信清单的遗留用户目录核心安全备份到 .bak，避免下次启动重新加载与服务版本不一致的核心
 */
export function backupUnverifiedMihomoBinary(exePath: string): boolean {
  if (!exePath) return true;
  try {
    const resolved = path.resolve(exePath);
    if (!fs.existsSync(resolved)) return true;
    const backupPath = `${resolved}.bak`;
    if (fs.existsSync(backupPath)) {
      fs.unlinkSync(backupPath);
    }
    fs.renameSync(resolved, backupPath);
    return true;
  } catch (err: any) {
    console.warn(`[TunService] 备份未入清单的用户目录内核失败 (${exePath}):`, err?.message || err);
    return false;
  }
}

/**
 * 共享服务安装入口：
 * 1. 先以 verifyMihomoInstallSource 校验当前活跃核心，可信则直接安装；
 * 2. 若当前为用户目录未入清单核心（如历史在线升级遗留/清单缺失），回退检验内置可信核心：
 *    - 若内置核心通过验证，则使用内置核心安装并在成功后备份用户目录旧核心且对齐运行路径；
 *    - 若内置核心亦未通过验证，严格 fail-closed 拒绝安装。
 */
export async function installTunServiceWithFallback(
  isAlreadyAdmin: boolean,
  controller: TunServiceInstallController,
  installer: Pick<TunServiceManager, 'installService'> = tunServiceManager,
  sourceOptions?: VerifyMihomoSourceOptions
): Promise<TunServiceInstallResult> {
  const currentExe = controller.getMihomoExePath();
  const bundledExe = controller.getBundledMihomoExePath();
  // 用户目录内核（在线更新后）旁边没有 wintun.dll 与 rules，安装服务时传入内置资源目录以补齐锁定 runtime
  const fallbackResourcesDir =
    sourceOptions?.fallbackResourcesDir ||
    (bundledExe ? path.dirname(path.dirname(path.resolve(bundledExe))) : undefined);
  const installOptions: VerifyMihomoSourceOptions = {
    ...sourceOptions,
    ...(fallbackResourcesDir ? { fallbackResourcesDir } : {}),
  };
  const primaryTrust = verifyMihomoInstallSource(currentExe, installOptions);

  if (primaryTrust.trusted) {
    const installRes = await installer.installService(isAlreadyAdmin, currentExe, installOptions);
    return {
      ...installRes,
      usedBundledFallback: false,
    };
  }


  const hasDistinctBundled =
    Boolean(bundledExe) &&
    path.resolve(bundledExe).toLowerCase() !== path.resolve(currentExe || '').toLowerCase();

  if (hasDistinctBundled) {
    const bundledTrust = verifyMihomoInstallSource(bundledExe, installOptions);
    if (bundledTrust.trusted) {
      console.warn(
        `[TunService] 当前内核未通过服务信任校验 (${primaryTrust.error || 'untrusted'})，回退使用内置可信核心安装服务: ${bundledExe}`
      );
      const installRes = await installer.installService(isAlreadyAdmin, bundledExe, installOptions);
      if (!installRes.success) {
        return installRes;
      }

      backupUnverifiedMihomoBinary(currentExe);
      controller.setMihomoExePath(bundledExe);
      return {
        ...installRes,
        usedBundledFallback: true,
        fallbackFromPath: currentExe,
        warning:
          '检测到用户目录内核未在服务可信清单中，已自动切换为内置可信内核完成服务安装并备份原核心文件；如需新版请在设置中重新在线更新内核。',
      };
    }
  }

  return {
    success: false,
    error: primaryTrust.error || '未找到通过可信验证的 mihomo.exe，拒绝安装特权服务',
  };
}
