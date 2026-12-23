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
    $state = $null
    if (Test-Path -LiteralPath $Script:StateFile) {
        $state = Get-Content -LiteralPath $Script:StateFile -Raw | ConvertFrom-Json
        if ($ApiPort -eq 0) { $ApiPort = $state.apiPort }
        if ($WebPort -eq 0) { $WebPort = $state.webPort }
    }
    if ($ApiPort -eq 0) { $ApiPort = 4000 }
    if ($WebPort -eq 0) { $WebPort = 3000 }

    # Check the data the running stack uses, not whatever DATABASE_URL this shell happens to hold.
    $source = 'environment / .env (the stack recorded no database; restart it to record one)'
    if (-not $state) { $source = 'environment / .env (no recorded stack)' }
    if ($state -and $state.PSObject.Properties['databaseServer']) {
        $source = 'recorded by start.ps1'
        $env:DATABASE_URL = Set-UrlTarget $env:DATABASE_URL $state.databaseServer $state.databasePath
        $env:REDIS_URL = Set-UrlTarget $env:REDIS_URL $state.redisServer $state.redisPath
        if ($state.redisKeyPrefix) { $env:REDIS_KEY_PREFIX = $state.redisKeyPrefix }
    }
    $target = Get-UrlTarget $env:DATABASE_URL
    Write-Step "Verifying API port $ApiPort, web port $WebPort"
    Write-Host "    database $($target.Path.TrimStart('/')) on $($target.Server), from $source"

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
    # The mail mode of the running API (never the server address, which carries a password).
    if ($meta.Status -eq 200) {
        $mail = ($meta.Body | ConvertFrom-Json).data.mail
        if ($mail) { Write-Host "    mail: MAIL_DRIVER=$mail" }
    }
    $webRoot = Get-HttpStatus "http://127.0.0.1:$WebPort/"
    Add-Check ($webRoot.Status -ge 200 -and $webRoot.Status -lt 400) 'web root' "HTTP $($webRoot.Status)"

    # Demo mode only; live mode has no synthetic supplier and no check for one.
    $mode = $env:MUXAI_MODE
    if ($state -and $state.PSObject.Properties['muxaiMode']) { $mode = $state.muxaiMode }
    if ($mode -ne 'live') {
        $synthetic = 0
        if ($state -and $state.PSObject.Properties['syntheticPort']) { $synthetic = [int]$state.syntheticPort }
        if ($synthetic -eq 0) { $synthetic = Get-SyntheticPort }
        Add-Check (Test-SyntheticSupplier $synthetic) 'synthetic supplier' "port $synthetic, expects the x-muxai-synthetic header (test fixture, not a real provider)"
        # The seed registers them; a supplier restarted on its own has forgotten them.
        $registered = Get-SyntheticAccountCount $synthetic
        Add-Check ($registered -ge 4) 'synthetic accounts registered' "$registered of 4 demo accounts (run stop.ps1 then start.ps1 to register them)"
    }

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
        Add-Result 'FAIL' 'migrations applied' 'the repository contains no migrations'
    } else {
        $databaseDir = Join-Path $Script:Root 'packages\database'
        try {
            # Exit code of "prisma migrate status" against the configured database.
            Invoke-Native 'node' @((Join-Path $databaseDir 'node_modules\prisma\build\index.js'), 'migrate', 'status') $databaseDir
            Add-Result 'PASS' 'migrations applied' ''
        } catch {
            Add-Result 'FAIL' 'migrations applied' 'pending or diverged (see output above)'
        }
    }

    Write-Step 'Reconciliations (customer ledger, procurement book, supply capacity, supplier accounts)'
    $apiDir = Join-Path $Script:Root 'apps\api'
    $apiDist = 'dist'
    if ($env:MUXAI_AGENT) { $apiDist = "dist-$($env:MUXAI_AGENT)" }
    if ($state -and $state.PSObject.Properties['apiDist']) { $apiDist = $state.apiDist }
    $reconcile = Join-Path $apiDir "$apiDist\reconcile.js"
    $checks = [ordered]@{
        ledger      = 'ledger reconciliation'
        procurement = 'procurement reconciliation'
        capacity    = 'supply capacity invariants'
        inventory   = 'supplier account identity'
    }
    if (-not (Test-Path -LiteralPath $reconcile)) {
        foreach ($name in $checks.Values) { Add-Result 'SKIP' $name "not run: $reconcile is missing (run start.ps1 to build)" }
    } else {
        $previous = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        Push-Location -LiteralPath $apiDir
        try { $output = @(& node --enable-source-maps $reconcile 2>&1 | ForEach-Object { "$_" }) }
        finally {
            Pop-Location
            $ErrorActionPreference = $previous
        }
        $output | ForEach-Object { Write-Host "    $_" }
        foreach ($key in $checks.Keys) {
            # One summary line per check; anything else than "0 difference(s)" is a failure.
            $summary = @($output | Where-Object { $_ -match "^reconcile: $($key): (\d+ difference\(s\)|could not run.*)$" }) | Select-Object -Last 1
            if (-not $summary) { Add-Result 'FAIL' $checks[$key] 'the check did not report (see output above)' }
            else { Add-Check ($summary -eq "reconcile: $($key): 0 difference(s)") $checks[$key] ($summary -replace "^reconcile: $($key): ", '') }
        }
    }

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
