<#
.SYNOPSIS
  Check a running MuxAI instance. Exit code 0 only when no check FAILED; checks that could
  not run are reported as SKIP and are never counted as passes.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1
#>
[CmdletBinding()]
param([int]$ApiPort = 0, [int]$WebPort = 0)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\common.ps1')

$Script:Passed = 0
$Script:Failed = 0
$Script:Skipped = 0
function Add-Result([string]$Status, [string]$Name, [string]$Detail) {
    Write-Host ("  [{0}] {1} {2}" -f $Status, $Name, $Detail)
    if ($Status -eq 'PASS') { $Script:Passed++ } elseif ($Status -eq 'FAIL') { $Script:Failed++ } else { $Script:Skipped++ }
}
function Add-Check([bool]$Ok, [string]$Name, [string]$Detail) {
    if ($Ok) { Add-Result 'PASS' $Name $Detail } else { Add-Result 'FAIL' $Name $Detail }
}

$environment = Get-EnvironmentSnapshot
try {
    Import-DotEnv
    if (Test-Path -LiteralPath $Script:StateFile) {
        $state = Get-Content -LiteralPath $Script:StateFile -Raw | ConvertFrom-Json
        if ($ApiPort -eq 0) { $ApiPort = $state.apiPort }
        if ($WebPort -eq 0) { $WebPort = $state.webPort }
    }
    if ($ApiPort -eq 0) { $ApiPort = 4000 }
    if ($WebPort -eq 0) { $WebPort = 3000 }

    Write-Step 'Processes recorded by start.ps1'
    foreach ($name in $Script:ServiceNames) {
        $process = Get-ServiceProcess $name
        if ($process) { Add-Result 'PASS' $name "running (PID $($process.Id))" }
        else { Add-Result 'FAIL' $name 'not running' }
    }

    Write-Step "Health endpoints (API port $ApiPort, web port $WebPort)"
    $live = Get-HttpStatus "http://127.0.0.1:$ApiPort/health/live"
    Add-Check ($live.Status -eq 200) '/health/live' "HTTP $($live.Status)"
    $ready = Get-HttpStatus "http://127.0.0.1:$ApiPort/health/ready"
    Add-Check ($ready.Status -eq 200) '/health/ready' "HTTP $($ready.Status) $($ready.Body)"
    $meta = Get-HttpStatus "http://127.0.0.1:$ApiPort/api/meta"
    Add-Check ($meta.Status -eq 200) '/api/meta' "HTTP $($meta.Status) $($meta.Body)"
    $webRoot = Get-HttpStatus "http://127.0.0.1:$WebPort/"
    Add-Check ($webRoot.Status -ge 200 -and $webRoot.Status -lt 400) 'web root' "HTTP $($webRoot.Status)"

    Write-Step 'Data services (direct connection)'
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = & node (Join-Path $Script:Root 'scripts\lib\check-data.mjs') 2>&1
    $ErrorActionPreference = $previous
    foreach ($name in @('postgresql', 'redis')) {
        $line = ''
        foreach ($item in @($output)) { if ("$item".StartsWith("$name ")) { $line = "$item"; break } }
        if ($line) { Add-Check ($line.StartsWith("$name ok")) $name $line.Substring($name.Length + 1) }
        else { Add-Result 'FAIL' $name "no result from check-data.mjs: $($output -join ' ')" }
    }

    Write-Step 'Database migrations'
    if ((Get-MigrationCount) -eq 0) {
        Add-Result 'SKIP' 'migration status' 'no migrations exist yet'
    } else {
        $databaseDir = Join-Path $Script:Root 'packages\database'
        try {
            Invoke-Native 'node' @((Join-Path $databaseDir 'node_modules\prisma\build\index.js'), 'migrate', 'status') $databaseDir
            Add-Result 'PASS' 'migration status' 'up to date'
        } catch {
            Add-Result 'FAIL' 'migration status' 'pending or diverged (see output above)'
        }
    }

    Write-Step 'Ledger reconciliation'
    # Wired in phase 2 to the reconciliation query owned by the billing domain.
    Add-Result 'SKIP' 'ledger reconciliation' 'not available yet'

    Write-Host ''
    Write-Host "Result: $($Script:Passed) passed, $($Script:Failed) failed, $($Script:Skipped) skipped"
    if ($Script:Failed -gt 0) { exit 1 }
    exit 0
} catch {
    Write-Host "VERIFY FAILED: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    Restore-Environment $environment
}
