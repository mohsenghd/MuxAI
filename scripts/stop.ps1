<#
.SYNOPSIS
  Stop the processes started by start.ps1 (by recorded PID only).
.PARAMETER Services
  Also stop the data services (PostgreSQL and the Redis-compatible server). Data is kept.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1 -Services
#>
[CmdletBinding()]
param([switch]$Services)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\common.ps1')

try {
    $mode = 'local'
    if (Test-Path -LiteralPath $Script:StateFile) {
        $mode = (Get-Content -LiteralPath $Script:StateFile -Raw | ConvertFrom-Json).dataServices
    }
    Write-Step 'Stopping MuxAI processes'
    foreach ($name in @('web', 'api', 'worker')) { Stop-MuxaiService $name }
    # Recorded only by a demo-mode start.
    if (Test-Path -LiteralPath (Join-Path $Script:PidDir "$($Script:SyntheticService).pid")) { Stop-MuxaiService $Script:SyntheticService }
    Remove-Item -LiteralPath $Script:StateFile -Force -ErrorAction SilentlyContinue

    # The data services are shared by every instance (see MUXAI_AGENT in lib\common.ps1).
    $others = @(Get-ChildItem -LiteralPath $Script:DataDir -Directory -Filter 'pids*' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -ne $Script:PidDir -and (Test-Path -LiteralPath (Join-Path $_.FullName 'state.json')) })
    if ($Services -and $others.Count -gt 0) {
        Write-Warning "Data services left running: another instance is recorded in $($others[0].FullName). Stop it first."
    } elseif ($Services) {
        Write-Step 'Stopping data services'
        if ($mode -eq 'docker') { Invoke-Native 'docker' @('compose', 'stop', 'postgres', 'redis') }
        else { Invoke-Native 'node' @((Join-Path $Script:Root 'infra\local\services.mjs'), 'stop') }
    } else {
        Write-Host '    data services left running (use -Services to stop them)'
    }
    exit 0
} catch {
    Write-Host "STOP FAILED: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
