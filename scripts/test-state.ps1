param([ValidateSet('Snapshot', 'Before', 'After')] [string]$Phase = 'Snapshot')
$ErrorActionPreference = 'Stop'

# Only fingerprints leave this process. Do not log proxy URLs, DNS servers or interface names.
function Get-Fingerprint($Value) {
    $json = ConvertTo-Json -InputObject $Value -Compress -Depth 6
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($json))).Replace('-', '')
    } finally {
        $hash.Dispose()
    }
}

function Get-TestState {
    $state = [ordered]@{}
    $proxy = Get-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    foreach ($name in 'ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL', 'AutoDetect') {
        $state[$name] = Get-Fingerprint ($proxy.GetValue($name, $null, 'DoNotExpandEnvironmentNames'))
    }
    $connections = $proxy.OpenSubKey('Connections')
    $state.Connections = Get-Fingerprint $(if ($connections) { $connections.GetValue('DefaultConnectionSettings') })
    $state.Adapters = Get-Fingerprint @(Get-NetAdapter | Sort-Object ifIndex | Select-Object ifIndex, Name, Status)
    $state.DNS = Get-Fingerprint @(Get-DnsClientServerAddress | Sort-Object InterfaceIndex, AddressFamily |
        Select-Object InterfaceIndex, AddressFamily, ServerAddresses)
    # A virtual adapter can rotate its own link-local address even while tests are idle.
    # Keep both fingerprints and report changes to either one.
    $routes = Get-NetRoute | Sort-Object InterfaceIndex, DestinationPrefix, NextHop, RouteMetric |
        Select-Object InterfaceIndex, DestinationPrefix, NextHop, RouteMetric, Protocol
    $local = { $_.Protocol -eq 'Local' -and $_.DestinationPrefix -match '^fe80:.*/128$' }
    $state.LinkLocalIPv6 = Get-Fingerprint @($routes | Where-Object $local)
    $state.Routes = Get-Fingerprint @($routes | Where-Object { -not (& $local) })
    $state.Services = Get-Fingerprint @(Get-Service -Name '*NexLink*' | Sort-Object Name | Select-Object Name, Status, StartType)
    return $state
}

function Complete-TestRun($report, $key, $directory) {
    $before = Get-Content -LiteralPath (Join-Path $report 'before.json') -Raw | ConvertFrom-Json
    $leftovers = @()
    $errors = @()
    if (Test-Path -LiteralPath $key) {
        $leftovers += 'RegistryFixture'
        try { Remove-Item -LiteralPath $key -Force } catch { $errors += 'RegistryFixture' }
    }
    if (Test-Path -LiteralPath $directory) {
        $leftovers += 'AclFixture'
        try {
            $item = Get-Item -LiteralPath $directory
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
            $file = Join-Path $directory 'mihomo.exe'
            if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
            [IO.Directory]::Delete($directory)
        } catch { $errors += 'AclFixture' }
    }

    $after = Get-TestState
    $after | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $report 'after.json')
    $changed = @($after.Keys | Where-Object { $before.$_ -ne $after[$_] })
    $diff = [ordered]@{ Leftovers = $leftovers; CleanupFailed = $errors; Changed = $changed } | ConvertTo-Json
    $diff | Set-Content -LiteralPath (Join-Path $report 'diff.json')
    Write-Output $diff
    if ($changed.Count -or $errors.Count -or $leftovers.Count) {
        throw 'System test state changed. Discard this runner and inspect the report.'
    }
}

# Dot-sourcing exposes the functions for the recovery regression test.
if ($MyInvocation.InvocationName -eq '.') { return }

if ($Phase -eq 'Snapshot') {
    Get-TestState | ConvertTo-Json
    exit 0
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:NEXLINK_SYSTEM_RUN_ID -cnotmatch '^[a-f0-9]{32}$') {
    throw 'Expected a disposable Windows test job'
}
$report = Join-Path $env:RUNNER_TEMP "nexlink-$env:NEXLINK_SYSTEM_RUN_ID"
$key = "HKCU:\Software\NexLink_Batch7_Test_$env:NEXLINK_SYSTEM_RUN_ID"
$directory = Join-Path $env:ProgramFiles "NexLink_Acl_Test_$env:NEXLINK_SYSTEM_RUN_ID"
$baseline = Join-Path $report 'before.json'

if ($Phase -eq 'Before') {
    if ((Test-Path -LiteralPath $key) -or (Test-Path -LiteralPath $directory)) { throw 'Test fixture collision' }
    New-Item -ItemType Directory -Path $report | Out-Null
    Get-TestState | ConvertTo-Json | Set-Content -LiteralPath $baseline
    exit 0
}

# Runs as a separate always() step even when the test runner dies. Only remove this job's fixtures.
Complete-TestRun $report $key $directory
