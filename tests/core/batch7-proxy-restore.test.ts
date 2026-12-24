import { systemRunId } from '../../scripts/test-groups.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildProxyGuardScript,
  buildProxyRestorePlan,
} from '../../src/main/network/proxy-guard';
import { SystemProxyManager } from '../../src/main/network/system-proxy';

describe('Batch 7 系统代理恢复完整性、ProxyGuard 备份还原与 NSIS 卸载守护测试', () => {
  it('1. buildProxyRestorePlan 精确生成第三方代理、纯 PAC 与空白环境还原计划（含删除残留键）', () => {
    // 1) 第三方代理 (7897) + 自定义 bypass + 无 PAC
    const thirdPartyPlan = buildProxyRestorePlan(
      {
        proxyEnable: 1,
        proxyServer: '127.0.0.1:7897',
        proxyOverride: 'localhost;127.*;*.internal',
      },
      7890
    );
    assert.deepStrictEqual(thirdPartyPlan, {
      proxyEnable: 1,
      proxyServer: '127.0.0.1:7897',
      proxyOverride: 'localhost;127.*;*.internal',
      autoConfigURL: null,
      restoredThirdParty: true,
    });

    // 2) 原有仅 PAC（无 ProxyServer，无 ProxyOverride）-> 恢复 AutoConfigURL 并删除接管写入的 ProxyOverride
    const pacOnlyPlan = buildProxyRestorePlan(
      {
        proxyEnable: 0,
        autoConfigURL: 'https://pac.example.com/proxy.pac',
      },
      7890
    );
    assert.deepStrictEqual(pacOnlyPlan, {
      proxyEnable: 0,
      proxyServer: '',
      proxyOverride: null,
      autoConfigURL: 'https://pac.example.com/proxy.pac',
      restoredThirdParty: false,
    });

    // 3) 原有空白直连环境 -> 清零并显式标记删除 ProxyOverride 与 AutoConfigURL
    const cleanPlan = buildProxyRestorePlan({ proxyEnable: 0 }, 7890);
    assert.deepStrictEqual(cleanPlan, {
      proxyEnable: 0,
      proxyServer: '',
      proxyOverride: null,
      autoConfigURL: null,
      restoredThirdParty: false,
    });
  });

  it('2. ProxyGuard 在真实 Windows 注册表隔离测试键上完整还原 PAC、第三方代理并清理残留键', () => {
    if (process.platform !== 'win32') return;

    const testKeyLeaf = `NexLink_Batch7_Test_${systemRunId(process.platform, process.env)}`;
    const psRegPath = `HKCU:\\Software\\${testKeyLeaf}`;
    const winRegPath = `HKCU\\Software\\${testKeyLeaf}`;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-b7-guard-'));
    const backupFile = path.join(tempDir, 'proxy-backup.json');

    const runPs = (script: string) => {
      const wrapped = `$ProgressPreference = 'SilentlyContinue';\n${script}\nexit 0`;
      const base64 = Buffer.from(wrapped, 'utf16le').toString('base64');
      return execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', base64],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }
      );
    };

    const readTestRegJson = () => {
      const out = runPs(
        `Get-ItemProperty -Path '${psRegPath}' | Select-Object ProxyEnable,ProxyServer,ProxyOverride,AutoConfigURL | ConvertTo-Json -Compress`
      );
      return JSON.parse(out.trim());
    };

    try {
      runPs(`New-Item -Path '${psRegPath}' -Force | Out-Null`);

      // 场景 A: 备份包含 PAC (AutoConfigURL)，原本无 ProxyOverride
      fs.writeFileSync(
        backupFile,
        JSON.stringify({ proxyEnable: 0, autoConfigURL: 'http://corp.local/proxy.pac' }),
        'utf8'
      );
      runPs(`
        Set-ItemProperty -Path '${psRegPath}' -Name ProxyEnable -Value 1 -Type DWord
        Set-ItemProperty -Path '${psRegPath}' -Name ProxyServer -Value '127.0.0.1:17899' -Type String
        Set-ItemProperty -Path '${psRegPath}' -Name ProxyOverride -Value 'localhost;127.*;<local>' -Type String
        Remove-ItemProperty -Path '${psRegPath}' -Name AutoConfigURL -ErrorAction SilentlyContinue
      `);
      runPs(
        buildProxyGuardScript(
          { parentPid: 0, proxyPort: 17899, backupFilePath: backupFile },
          psRegPath
        )
      );
      const afterPac = readTestRegJson();
      assert.strictEqual(afterPac.ProxyEnable, 0);
      assert.strictEqual(afterPac.ProxyServer, '');
      assert.strictEqual(afterPac.AutoConfigURL, 'http://corp.local/proxy.pac');
      assert.strictEqual(afterPac.ProxyOverride, null, '原备份无 ProxyOverride 时必须删除残留键值');
      assert.strictEqual(fs.existsSync(backupFile), false, '恢复后应清理临时 proxy-backup.json');

      // 场景 B: 备份包含第三方代理 (7897) 与自定义 ProxyOverride
      fs.writeFileSync(
        backupFile,
        JSON.stringify({
          proxyEnable: 1,
          proxyServer: '127.0.0.1:7897',
          proxyOverride: 'localhost;*.corp',
        }),
        'utf8'
      );
      runPs(`
        Set-ItemProperty -Path '${psRegPath}' -Name ProxyEnable -Value 1 -Type DWord
        Set-ItemProperty -Path '${psRegPath}' -Name ProxyServer -Value '127.0.0.1:17899' -Type String
        Set-ItemProperty -Path '${psRegPath}' -Name AutoConfigURL -Value 'http://stale.invalid/pac' -Type String
      `);
      runPs(
        buildProxyGuardScript(
          { parentPid: 0, proxyPort: 17899, backupFilePath: backupFile },
          psRegPath
        )
      );
      const afterThirdParty = readTestRegJson();
      assert.strictEqual(afterThirdParty.ProxyEnable, 1);
      assert.strictEqual(afterThirdParty.ProxyServer, '127.0.0.1:7897');
      assert.strictEqual(afterThirdParty.ProxyOverride, 'localhost;*.corp');
      assert.strictEqual(afterThirdParty.AutoConfigURL, null, '原备份无 PAC 时必须删除残留 AutoConfigURL');

      // 场景 C: 若用户已切换到第三方 7897，ProxyGuard 绝不误清或修改当前配置
      runPs(
        buildProxyGuardScript(
          { parentPid: 0, proxyPort: 17899, backupFilePath: backupFile },
          psRegPath
        )
      );
      const untouched = readTestRegJson();
      assert.strictEqual(untouched.ProxyServer, '127.0.0.1:7897');
    } finally {
      try {
        execFileSync('reg.exe', ['delete', winRegPath, '/f'], { windowsHide: true });
      } catch {
        // 忽略清理异常
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('3. 备份读取失败时标记 backupFailed 并中止 enableProxy 接管，绝不盲写 { proxyEnable: 0 }', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexlink-b7-fail-'));
    try {
      const mgr = new SystemProxyManager();
      mgr.initialize(tempDir);
      (mgr as any).readLiveProxyFn = () => ({ enabled: false, readFailed: true });

      const backupOk = await mgr.backupOriginalSettings(7890);
      assert.strictEqual(backupOk, false);
      assert.strictEqual(mgr.hasBackupFailed(), true);
      assert.strictEqual(mgr.getOriginalBackup(), null, '读取失败不得写入伪造 { proxyEnable: 0 } 备份');
      assert.strictEqual(fs.existsSync(path.join(tempDir, 'proxy-backup.json')), false);

      const enabled = await mgr.enableProxy(7890);
      assert.strictEqual(enabled, false, '备份失败时必须中止接管系统代理');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('4. build/installer.nsh 包含 ProgramData ($4) 非空保护、轮询 STOPPED 且提权 PowerShell 命令经真实 AST 解析 0 语法错误', () => {
    const nsh = fs.readFileSync(path.resolve('build/installer.nsh'), 'utf8');
    const codeOnly = nsh
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith(';'))
      .join('\n');
    assert.ok(codeOnly.includes('${if} $4 != ""'), '卸载脚本必须判断 ProgramData ($4) 非空后再操作目录');
    assert.ok(codeOnly.includes('STOPPED'), '卸载脚本必须轮询 sc.exe query 是否进入 STOPPED 状态');
    assert.strictEqual(/^\s*Sleep\s+1000\b/m.test(codeOnly), false, '不应再依赖固定 Sleep 1000 盲删服务');

    const psExecLine = nsh
      .split(/\r?\n/)
      .find((line) => line.includes('ExecShellWait') && line.includes('powershell.exe'));
    assert.ok(psExecLine, '非管理员分支必须包含 ExecShellWait powershell.exe 调用');
    assert.strictEqual(psExecLine!.includes("''"), false, "NSIS 单引号字符串中禁止使用 '' 转义单引号");

    const cmdMatch = psExecLine!.match(/-Command\s+"([\s\S]+)"'\s+SW_HIDE/);
    assert.ok(cmdMatch && cmdMatch[1], '必须能提取传给 powershell.exe -Command 的参数体');

    // 按 NSIS 单引号字符串展开规则还原: $$ -> $, $\' -> '
    const expandedPsCode = cmdMatch![1].replace(/\$\$/g, '$').replace(/\$\\'/g, "'");
    assert.ok(expandedPsCode.includes("-match 'STOPPED'"));
    assert.ok(expandedPsCode.includes("Join-Path $env:ProgramData 'NexLink'"));

    if (process.platform === 'win32') {
      const codeB64 = Buffer.from(expandedPsCode, 'utf8').toString('base64');
      const parseCheckScript = `
$code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${codeB64}'))
$tokens = $null
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  $msgs = ($errors | ForEach-Object { $_.Message }) -join '; '
  Write-Error "PowerShell AST parse errors: $msgs"
  exit 1
}
Write-Output 'AST_OK'
`;
      const encodedCheck = Buffer.from(parseCheckScript, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedCheck],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }
      );
      assert.strictEqual(out.trim(), 'AST_OK');
    }
  });

  it('5. Patch C: isPortMatching / isLocalProxy 严格按分号与主机边界解析，ProxyGuard 具备 $coreInit + Path + StartTime 防 PID 复用', async () => {
    const { isLocalProxy } = await import('../../src/main/network/system-proxy');
    const { isPortMatching } = await import('../../src/main/network/proxy-guard');

    // isPortMatching: 分号多条目 + [::1] + 精确端口边界
    assert.strictEqual(isPortMatching('127.0.0.1:7890', 7890), true);
    assert.strictEqual(isPortMatching('http=127.0.0.1:7890;https=[::1]:7890', 7890), true);
    assert.strictEqual(isPortMatching('[::1]:7890', 7890), true);
    assert.strictEqual(isPortMatching('http://evil.com/127.0.0.1:7890', 7890), false);
    assert.strictEqual(isPortMatching('127.0.0.1:78901', 7890), false);
    assert.strictEqual(isPortMatching('127.0.0.2:7890', 7890), false);

    // isLocalProxy: 主机边界校验
    assert.strictEqual(isLocalProxy('127.0.0.1:7890'), true);
    assert.strictEqual(isLocalProxy('http=localhost:7890'), true);
    assert.strictEqual(isLocalProxy('socks=[::1]:1080'), true);
    assert.strictEqual(isLocalProxy('my-localhost-proxy.com:8080'), false);
    assert.strictEqual(isLocalProxy('proxy.127.0.0.1.nip.io:8080'), false);

    // ProxyGuard 脚本应包含预期 mihomoExePath、$coreInit 判空及 StartTime + Path 双重比对
    const script = buildProxyGuardScript({
      parentPid: 1234,
      proxyPort: 7890,
      mihomoPid: 5678,
      mihomoExePath: 'C:\\Program Files\\NexLink\\resources\\mihomo\\mihomo.exe',
    });
    assert.ok(script.includes('$coreInit = Get-Process -Id $mihomoPid'));
    assert.ok(script.includes('$null -ne $coreInit'));
    assert.ok(script.includes('$coreProc.StartTime -eq $coreInit.StartTime'));
    assert.ok(script.includes('$expectedMihomoPath'));
    assert.ok(script.includes('$coreProc.Path'));
    assert.ok(script.includes('$parentInit.WaitForExit()'));
    assert.strictEqual(script.includes('if (-not $parentInit)'), false, '冷启动期间父进程退出也不得提前 exit 0');
  });

  it('6. Patch C: build/installer.nsh 卸载清代理脚本具备 C:\\ProgramData 回退、TCP 端口探测且经 AST 解析 0 语法错误', () => {
    const nsh = fs.readFileSync(path.resolve('build/installer.nsh'), 'utf8');
    assert.ok(nsh.includes('AllowRootDirInstall true'), '必须允许选择磁盘根目录后由 instFilesPre 自动补全 \\NexLink');
    assert.ok(nsh.includes('StrCpy $4 "C:\\ProgramData"'), 'ProgramData 为空时必须回退到 C:\\ProgramData');
    const svcDeleteIdx = nsh.indexOf('sc.exe delete NexLinkCoreService');
    const tcpCleanIdx = nsh.indexOf('System.Net.Sockets.TcpClient');
    assert.ok(svcDeleteIdx > 0 && tcpCleanIdx > svcDeleteIdx, '卸载清代理必须在停删 NexLinkCoreService 之后执行');

    const proxyCleanLine = nsh
      .split(/\r?\n/)
      .find((line) => line.includes('nsExec::ExecToStack') && line.includes('powershell.exe') && line.includes('TcpClient'));
    assert.ok(proxyCleanLine, '必须包含基于 TcpClient 探测的卸载清代理 PowerShell 调用');

    const cmdMatch = proxyCleanLine!.match(/-Command\s+"([\s\S]+)"'/);
    assert.ok(cmdMatch && cmdMatch[1], '必须能提取卸载清代理 PowerShell 命令体');

    const expandedPsCode = cmdMatch![1]
      .replace(/\$\$/g, '$')
      .replace(/\$\\'/g, "'")
      .replace(/\\"/g, '"');
    assert.ok(expandedPsCode.includes('TcpClient'));
    assert.ok(expandedPsCode.includes('anyAlive'));

    if (process.platform === 'win32') {
      const codeB64 = Buffer.from(expandedPsCode, 'utf8').toString('base64');
      const parseCheckScript = `
$code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${codeB64}'))
$tokens = $null
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  $msgs = ($errors | ForEach-Object { $_.Message }) -join '; '
  Write-Error "PowerShell AST parse errors: $msgs"
  exit 1
}
Write-Output 'AST_OK'
`;
      const encodedCheck = Buffer.from(parseCheckScript, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedCheck],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }
      );
      assert.strictEqual(out.trim(), 'AST_OK');
    }
  });
});
