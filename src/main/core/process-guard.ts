/**
 * Mihomo 核心端口探测、进程归属验证与原子终止守护工具
 */

import { execFile, execFileSync } from 'child_process';
import net from 'net';
import util from 'util';

const execFileAsync = util.promisify(execFile);

/**
 * 检测本地指定端口是否未被占用 (可成功监听)
 */
export async function isPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/**
 * 校验本地指定端口是否可成功握手连接
 */
export async function canConnectToPort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 400
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let isSettled = false;
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      isSettled = true;
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      if (!isSettled) {
        isSettled = true;
        resolve(false);
      }
    });
    socket.once('error', () => {
      socket.destroy();
      if (!isSettled) {
        isSettled = true;
        resolve(false);
      }
    });
    socket.connect(port, host);
  });
}

/**
 * 解析 netstat -ano -p tcp 输出并提取指定端口上的 LISTENING PID 映射
 */
function parseNetstatListeningPids(out: string, ports: number[]): Map<number, number[]> {
  const result = new Map<number, Set<number>>();
  const validPorts = new Set(ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  for (const p of validPorts) {
    result.set(p, new Set<number>());
  }
  if (validPorts.size === 0) return new Map();

  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[3] !== 'LISTENING') continue;
    const colonIdx = parts[1].lastIndexOf(':');
    if (colonIdx === -1) continue;
    const port = parseInt(parts[1].slice(colonIdx + 1), 10);
    const set = result.get(port);
    if (!set) continue;
    const pid = parseInt(parts[4], 10);
    if (!isNaN(pid) && pid > 0) set.add(pid);
  }

  const output = new Map<number, number[]>();
  for (const [port, set] of result.entries()) {
    output.set(port, Array.from(set));
  }
  return output;
}

/**
 * 检测本地指定端口当前是否处于 LISTENING 监听状态，并提取其 OwningProcess PID
 */
export function getListeningPidsForPort(port: number): number[] {
  if (process.platform !== 'win32') return [];
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  try {
    const out = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    return parseNetstatListeningPids(out, [port]).get(port) || [];
  } catch {
    return [];
  }
}

export async function getListeningPidsMapAsync(ports: number[]): Promise<Map<number, number[]>> {
  if (process.platform !== 'win32') return new Map();
  const validPorts = ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
  if (validPorts.length === 0) return new Map();
  try {
    const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    return parseNetstatListeningPids(stdout, validPorts);
  } catch {
    return new Map();
  }
}

export interface PidFileRecord {
  pid: number;
  exePath?: string;
  runtimeDir?: string;
  startedAt?: number;
}

/**
 * 统一解析 PID 文件（兼容结构化 JSON 与旧版纯数字格式）
 */
export function parsePidFileContent(raw: string): PidFileRecord | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      const pid = Number(obj?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
      return {
        pid,
        exePath: typeof obj.exePath === 'string' ? obj.exePath : undefined,
        runtimeDir: typeof obj.runtimeDir === 'string' ? obj.runtimeDir : undefined,
        startedAt: typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt) ? obj.startedAt : undefined,
      };
    } catch {
      return null;
    }
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const pid = parseInt(trimmed, 10);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  return { pid };
}

/**
 * 严格验证目标 PID 是否确实为本客户端启动的 Mihomo 进程（进程名 + 完整可执行路径 + 命令行工作目录 + 启动时间）
 * 采用 fail-closed 策略：无法确认路径匹配时返回 false，绝不因 PID 复用或残留 PID 文件误杀其他程序。
 */
export interface LiveProcessProbeInfo {
  Name?: string;
  ExecutablePath?: string;
  CommandLine?: string;
  CreationMs?: number | null;
}

function normalizeComparePath(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 纯函数校验进程元数据是否确实为本客户端启动的 Mihomo（严格 fail-closed）：
 * 1. 进程名必须是 mihomo.exe / mihomo
 * 2. 提供 expectedExePath 时，必须取得 ExecutablePath 且完整路径精确一致
 * 3. 提供 expectedRuntimeDir 时，必须取得 CommandLine 且包含目标 runtimeDir
 * 4. 提供 expectedStartedAt 时，必须成功取得有效 CreationMs 且与 expectedStartedAt 差值 <= 30s
 */
export function evaluateOwnedMihomoProcessInfo(
  info: LiveProcessProbeInfo | null | undefined,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number
): boolean {
  if (!info || typeof info !== 'object') return false;
  const procName = String(info.Name || '').trim().toLowerCase();
  if (procName !== 'mihomo.exe' && procName !== 'mihomo') return false;

  if (expectedExePath) {
    const exePath = typeof info.ExecutablePath === 'string' ? info.ExecutablePath.trim() : '';
    if (!exePath) return false;
    if (normalizeComparePath(exePath) !== normalizeComparePath(expectedExePath)) {
      return false;
    }
  }

  if (expectedRuntimeDir) {
    const cmdLine = typeof info.CommandLine === 'string' ? info.CommandLine.replace(/\//g, '\\').toLowerCase() : '';
    const targetDir = normalizeComparePath(expectedRuntimeDir);
    if (!cmdLine || !targetDir || !cmdLine.includes(targetDir)) {
      return false;
    }
  }

  if (typeof expectedStartedAt === 'number') {
    if (typeof info.CreationMs !== 'number' || !Number.isFinite(info.CreationMs) || info.CreationMs <= 0) {
      return false;
    }
    if (Math.abs(info.CreationMs - expectedStartedAt) > 30000) {
      return false;
    }
  }

  return true;
}

export function verifyOwnedMihomoProcess(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number
): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (process.platform !== 'win32') return true;
  try {
    const psQuery =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; ` +
      `if ($p) { $cms = $null; if ($p.CreationDate) { $cms = [int64]([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }; ` +
      `[PSCustomObject]@{ Name=$p.Name; ExecutablePath=$p.ExecutablePath; CommandLine=$p.CommandLine; CreationMs=$cms } | ConvertTo-Json -Compress }`;
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psQuery],
      { encoding: 'utf8', timeout: 2000, windowsHide: true }
    ).trim();
    if (!out) return false;
    const info = JSON.parse(out) as LiveProcessProbeInfo;
    return evaluateOwnedMihomoProcessInfo(info, expectedExePath, expectedRuntimeDir, expectedStartedAt);
  } catch {
    return false;
  }
}

export function isPidMihomo(pid: number, expectedExePath?: string): boolean {
  return verifyOwnedMihomoProcess(pid, expectedExePath);
}

export interface ChildProcessLike {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

export interface TerminateChildDeps {
  verify?: typeof verifyOwnedMihomoProcess;
}

/**
 * 安全终止活跃子进程（消除验证与终止之间的 PID 复用竞争窗口）：
 * 1. 若 ChildProcess 已退出/已标记 killed，立即放弃，绝不回退按 PID 查杀。
 * 2. 先验证进程身份（路径 + runtimeDir + 启动时间）；无法确认时直接放弃。
 * 3. 验证后再次确认句柄仍存活（覆盖“验证后进程退出”窗口）。
 * 4. 仅通过 ChildProcess 自身持有的原生进程句柄执行一次 proc.kill('SIGKILL')
 *    （Windows 下 libuv 直接调用 TerminateProcess(process_handle)），绝不追加 taskkill /PID。
 */
export function terminateVerifiedChildProcess(
  proc: ChildProcessLike | null | undefined,
  expectedExePath: string,
  expectedRuntimeDir: string,
  expectedStartedAt?: number,
  deps?: TerminateChildDeps
): boolean {
  if (!proc) return false;
  const pid = proc.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (proc.killed || proc.exitCode !== null || (proc.signalCode !== undefined && proc.signalCode !== null)) {
    return false;
  }

  const verifyFn = deps?.verify ?? verifyOwnedMihomoProcess;
  if (!verifyFn(pid, expectedExePath, expectedRuntimeDir, expectedStartedAt)) {
    console.warn(`[MihomoProcess] 拒绝终止未通过归属验证的子进程 PID=${pid}`);
    return false;
  }

  // 二次检查：若在身份验证期间原进程已自然退出，立即放弃终止
  if (proc.killed || proc.exitCode !== null || (proc.signalCode !== undefined && proc.signalCode !== null)) {
    console.log(`[MihomoProcess] 子进程 PID=${pid} 在身份验证后已退出，放弃终止`);
    return false;
  }

  try {
    return Boolean(proc.kill('SIGKILL'));
  } catch {
    return false;
  }
}

export interface NativeProcessHandle {
  pid: number;
  isStillActive: () => boolean;
  probeInfo: () => LiveProcessProbeInfo | null;
  terminate: () => boolean;
  close: () => void;
}

export interface TerminateOrphanDeps {
  openHandle?: (pid: number) => NativeProcessHandle | null;
  runNativeWin32?: (
    pid: number,
    expectedExePath?: string,
    expectedRuntimeDir?: string,
    expectedStartedAt?: number
  ) => { terminated: boolean; reason: string };
}

/**
 * 生成 Windows 原生进程句柄原子验证与终止脚本（纯 ASCII + C# 5.0 P/Invoke）：
 * - 先 OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE) 获取内核句柄，
 *   持有句柄期间 Windows 内核保证该进程对象与 PID 不会被回收复用。
 * - 在同一句柄上依次完成：GetExitCodeProcess(STILL_ACTIVE) -> QueryFullProcessImageNameW ->
 *   GetProcessTimes(CreationMs) -> 校验 CommandLine -> TerminateProcess(hProc, 1) -> CloseHandle(hProc)。
 * - 全程不使用 taskkill /PID，彻底消除验证与终止之间的 TOCTOU 竞争窗口。
 */
export function buildWin32HandleVerifyAndTerminateScript(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number
): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  const normExe = expectedExePath ? normalizeComparePath(expectedExePath) : '';
  const normRt = expectedRuntimeDir ? normalizeComparePath(expectedRuntimeDir) : '';
  const startedAtVal = typeof expectedStartedAt === 'number' && Number.isFinite(expectedStartedAt) ? Math.floor(expectedStartedAt) : -1;

  return [
    "$ErrorActionPreference = 'Stop'",
    "$targetPid = " + String(pid),
    "$expectedExe = '" + esc(normExe) + "'",
    "$expectedRt = '" + esc(normRt) + "'",
    "$expectedStartedAt = [int64]" + String(startedAtVal),
    "$csCode = @'",
    "using System;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class NexLinkProcHandleGuard {",
    "    private const uint PROCESS_TERMINATE = 0x0001;",
    "    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;",
    "    private const uint STILL_ACTIVE = 259;",
    "    [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "    public static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);",
    "    [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "    public static extern bool CloseHandle(IntPtr hObject);",
    "    [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);",
    "    [DllImport(\"kernel32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]",
    "    public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, int flags, StringBuilder exeName, ref int size);",
    "    [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "    public static extern bool GetProcessTimes(IntPtr hProcess, out long creationTime, out long exitTime, out long kernelTime, out long userTime);",
    "    [DllImport(\"kernel32.dll\", SetLastError = true)]",
    "    public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);",
    "    public static IntPtr OpenLocked(int pid) {",
    "        return OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, pid);",
    "    }",
    "    public static bool IsStillActive(IntPtr hProc) {",
    "        uint code = 0;",
    "        return GetExitCodeProcess(hProc, out code) && code == STILL_ACTIVE;",
    "    }",
    "    public static string GetImagePath(IntPtr hProc) {",
    "        int cap = 1024;",
    "        StringBuilder sb = new StringBuilder(cap);",
    "        if (!QueryFullProcessImageNameW(hProc, 0, sb, ref cap)) return \"\";",
    "        return sb.ToString();",
    "    }",
    "    public static long GetCreationUnixMs(IntPtr hProc) {",
    "        long c, e, k, u;",
    "        if (!GetProcessTimes(hProc, out c, out e, out k, out u) || c <= 0) return -1;",
    "        DateTime dt = DateTime.FromFileTimeUtc(c);",
    "        return (long)(dt - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;",
    "    }",
    "}",
    "'@",
    "if (-not ([System.Management.Automation.PSTypeName]'NexLinkProcHandleGuard').Type) { Add-Type -TypeDefinition $csCode -Language CSharp }",
    "$h = [NexLinkProcHandleGuard]::OpenLocked($targetPid)",
    "if ($h -eq [IntPtr]::Zero) { [PSCustomObject]@{ terminated=$false; reason='OPEN_FAILED' } | ConvertTo-Json -Compress; exit 0 }",
    "try {",
    "    if (-not [NexLinkProcHandleGuard]::IsStillActive($h)) { [PSCustomObject]@{ terminated=$false; reason='ALREADY_EXITED' } | ConvertTo-Json -Compress; exit 0 }",
    "    $imgPath = ([NexLinkProcHandleGuard]::GetImagePath($h)).Trim()",
    "    if (-not $imgPath) { [PSCustomObject]@{ terminated=$false; reason='IMAGE_PATH_UNAVAILABLE' } | ConvertTo-Json -Compress; exit 0 }",
    "    $imgName = [System.IO.Path]::GetFileName($imgPath).ToLowerInvariant()",
    "    if ($imgName -ne 'mihomo.exe' -and $imgName -ne 'mihomo') { [PSCustomObject]@{ terminated=$false; reason='NAME_MISMATCH' } | ConvertTo-Json -Compress; exit 0 }",
    "    $normImg = $imgPath.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()",
    "    if ($expectedExe -and ($normImg -ne $expectedExe)) { [PSCustomObject]@{ terminated=$false; reason='EXE_PATH_MISMATCH' } | ConvertTo-Json -Compress; exit 0 }",
    "    $creationMs = [NexLinkProcHandleGuard]::GetCreationUnixMs($h)",
    "    if ($expectedStartedAt -gt 0) {",
    "        if ($creationMs -le 0 -or [Math]::Abs($creationMs - $expectedStartedAt) -gt 30000) { [PSCustomObject]@{ terminated=$false; reason='CREATION_TIME_MISMATCH' } | ConvertTo-Json -Compress; exit 0 }",
    "    }",
    "    if ($expectedRt) {",
    "        $cim = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $targetPid) -ErrorAction SilentlyContinue",
    "        if (-not $cim -or -not $cim.CommandLine) { [PSCustomObject]@{ terminated=$false; reason='CMDLINE_UNAVAILABLE' } | ConvertTo-Json -Compress; exit 0 }",
    "        $cmdNorm = ([string]$cim.CommandLine).Replace('/', '\\').ToLowerInvariant()",
    "        if (-not $cmdNorm.Contains($expectedRt)) { [PSCustomObject]@{ terminated=$false; reason='RUNTIME_DIR_MISMATCH' } | ConvertTo-Json -Compress; exit 0 }",
    "    }",
    "    if (-not [NexLinkProcHandleGuard]::IsStillActive($h)) { [PSCustomObject]@{ terminated=$false; reason='EXITED_AFTER_VERIFY' } | ConvertTo-Json -Compress; exit 0 }",
    "    $ok = [NexLinkProcHandleGuard]::TerminateProcess($h, 1)",
    "    [PSCustomObject]@{ terminated=[bool]$ok; reason=$(if ($ok) { 'TERMINATED' } else { 'TERMINATE_FAILED' }) } | ConvertTo-Json -Compress",
    "} finally {",
    "    [void][NexLinkProcHandleGuard]::CloseHandle($h)",
    "}",
  ].join('\r\n');
}

function buildOrphanVerifyEncodedCommand(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number
): string {
  const script = buildWin32HandleVerifyAndTerminateScript(
    pid,
    expectedExePath,
    expectedRuntimeDir,
    expectedStartedAt
  );
  return Buffer.from(script, 'utf16le').toString('base64');
}

function parseOrphanTerminateResult(stdout: string): boolean {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return false;
  const parsed = JSON.parse(trimmed) as { terminated?: boolean; reason?: string };
  return Boolean(parsed?.terminated);
}

function tryTerminateOrphanViaDeps(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number,
  deps?: TerminateOrphanDeps
): boolean | null {
  if (deps?.openHandle) {
    const handle = deps.openHandle(pid);
    if (!handle) return false;
    try {
      if (!handle.isStillActive()) return false;
      const info = handle.probeInfo();
      if (!evaluateOwnedMihomoProcessInfo(info, expectedExePath, expectedRuntimeDir, expectedStartedAt)) {
        return false;
      }
      if (!handle.isStillActive()) return false;
      return Boolean(handle.terminate());
    } finally {
      handle.close();
    }
  }

  if (deps?.runNativeWin32) {
    return Boolean(deps.runNativeWin32(pid, expectedExePath, expectedRuntimeDir, expectedStartedAt)?.terminated);
  }
  return null;
}

export function terminateVerifiedOrphanProcess(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number,
  deps?: TerminateOrphanDeps
): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;

  const depsResult = tryTerminateOrphanViaDeps(
    pid,
    expectedExePath,
    expectedRuntimeDir,
    expectedStartedAt,
    deps
  );
  if (depsResult !== null) return depsResult;

  if (process.platform !== 'win32') {
    return false;
  }

  try {
    const encoded = buildOrphanVerifyEncodedCommand(
      pid,
      expectedExePath,
      expectedRuntimeDir,
      expectedStartedAt
    );
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 3500, windowsHide: true }
    );
    return parseOrphanTerminateResult(out);
  } catch {
    return false;
  }
}

export async function terminateVerifiedOrphanProcessAsync(
  pid: number,
  expectedExePath?: string,
  expectedRuntimeDir?: string,
  expectedStartedAt?: number,
  deps?: TerminateOrphanDeps
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;

  const depsResult = tryTerminateOrphanViaDeps(
    pid,
    expectedExePath,
    expectedRuntimeDir,
    expectedStartedAt,
    deps
  );
  if (depsResult !== null) return depsResult;

  if (process.platform !== 'win32') {
    return false;
  }

  try {
    const encoded = buildOrphanVerifyEncodedCommand(
      pid,
      expectedExePath,
      expectedRuntimeDir,
      expectedStartedAt
    );
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 3500, windowsHide: true }
    );
    return parseOrphanTerminateResult(stdout);
  } catch {
    return false;
  }
}
