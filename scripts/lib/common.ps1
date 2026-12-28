# Shared helpers for start.ps1, stop.ps1 and verify.ps1. Owner: ATLAS.
# Keep ASCII only. Must run on Windows PowerShell 5.1 and PowerShell 7.

$Script:Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$Script:DataDir = Join-Path $Script:Root '.data'
# One installation per MUXAI_AGENT value: a developer stack keeps its own PID files, state and
# logs, so it never mistakes the main installation for itself (or stops it).
$Script:Instance = ''
if ($env:MUXAI_AGENT) {
    if ($env:MUXAI_AGENT -notmatch '^[A-Za-z0-9_]{1,20}$') { throw 'MUXAI_AGENT may contain only letters, digits and "_" (at most 20).' }
    $Script:Instance = "-$($env:MUXAI_AGENT)"
}
$Script:PidDir = Join-Path $Script:DataDir "pids$($Script:Instance)"
$Script:LogDir = Join-Path $Script:DataDir "logs$($Script:Instance)"
$Script:StateFile = Join-Path $Script:PidDir 'state.json'
$Script:ServiceNames = @('api', 'worker', 'web')
# The SYNTHETIC supplier (a test fixture, not a real provider) runs beside them in demo mode only.
$Script:SyntheticService = 'synthetic'

function Write-Step([string]$Message) { Write-Host "==> $Message" }

# Run a native command and fail on a non-zero exit code. Native stderr output must not
# terminate the script (Windows PowerShell 5.1 turns it into error records when redirected).
function Invoke-Native {
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory = $Script:Root)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $File @Arguments 2>&1 | ForEach-Object {
            $text = "$_"
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $text = $_.Exception.Message }
            if ($text -ne 'System.Management.Automation.RemoteException') { Write-Host "    $text" }
        }
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) { throw "Command failed with exit code ${code}: $File $($Arguments -join ' ')" }
}

# Load .env into this process only. Variables that are already set win (same rule as the API).
function Import-DotEnv {
    $file = Join-Path $Script:Root '.env'
    if (-not (Test-Path -LiteralPath $file)) { return }
    foreach ($line in [System.IO.File]::ReadAllLines($file)) {
        if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') {
            $name = $Matches[1]
            $value = $Matches[2].Trim()
            if (-not [Environment]::GetEnvironmentVariable($name, 'Process')) {
                [Environment]::SetEnvironmentVariable($name, $value, 'Process')
            }
        }
    }
}

# Where a connection URL points, without its credentials: "host:port" and the path ("/name").
function Get-UrlTarget([string]$Url) {
    if ($Url -notmatch '^[a-z0-9+]+://([^@/]*@)?([^/?]+)(/[^?]*)?') { return $null }
    return @{ Server = $Matches[2]; Path = [string]$Matches[3] }
}

# The same URL, credentials and options kept, pointed at another server and path.
function Set-UrlTarget([string]$Url, [string]$Server, [string]$Path) {
    if ($Url -notmatch '^([a-z0-9+]+://(?:[^@/]*@)?)[^/?]+(?:/[^?]*)?(\?.*)?$') { return $Url }
    return "$($Matches[1])$Server$Path$($Matches[2])"
}

function Test-PortInUse([int]$Port) {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($endpoint in $listeners) { if ($endpoint.Port -eq $Port) { return $true } }
    return $false
}

function Get-FreePort([int]$Preferred, [int[]]$Exclude = @()) {
    for ($port = $Preferred; $port -lt ($Preferred + 100); $port++) {
        if (($Exclude -notcontains $port) -and -not (Test-PortInUse $port)) { return $port }
    }
    throw "No free port found between $Preferred and $($Preferred + 99)."
}

# PID files hold "<pid> <process start time in ticks>" so a reused PID is never touched.
function Save-ServicePid([string]$Name, [System.Diagnostics.Process]$Process) {
    $line = "$($Process.Id) $($Process.StartTime.ToUniversalTime().Ticks)"
    [System.IO.File]::WriteAllText((Join-Path $Script:PidDir "$Name.pid"), $line)
}

function Get-ServiceProcess([string]$Name) {
    $file = Join-Path $Script:PidDir "$Name.pid"
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    $parts = [System.IO.File]::ReadAllText($file).Trim() -split '\s+'
    if ($parts.Count -ne 2) { return $null }
    $process = Get-Process -Id ([int]$parts[0]) -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    if ($process.StartTime.ToUniversalTime().Ticks -ne [long]$parts[1]) { return $null }
    return $process
}

# Stop one service recorded by start.ps1, including its child processes. Never by name or port.
function Stop-MuxaiService([string]$Name) {
    $file = Join-Path $Script:PidDir "$Name.pid"
    $process = Get-ServiceProcess $Name
    if ($process) {
        if ($Name -eq 'worker') {
            # Ask the worker to finish its jobs and exit before forcing it.
            [System.IO.File]::WriteAllText((Join-Path $Script:PidDir 'worker.stop'), 'stop')
            if ($process.WaitForExit(20000)) { Write-Host "    worker: stopped gracefully" }
        }
        if (-not $process.HasExited) {
            $previous = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
            $ErrorActionPreference = $previous
            if (-not $process.WaitForExit(10000)) { throw "Could not stop $Name (PID $($process.Id))." }
            Write-Host "    ${Name}: stopped (PID $($process.Id))"
        }
    } else {
        Write-Host "    ${Name}: not running"
    }
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    if ($Name -eq 'worker') {
        Remove-Item -LiteralPath (Join-Path $Script:PidDir 'worker.stop') -Force -ErrorAction SilentlyContinue
    }
}

function Get-HttpStatus([string]$Url) {
    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 10
        return @{ Status = [int]$response.StatusCode; Body = [string]$response.Content }
    } catch {
        $status = 0
        if ($_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response) {
            $status = [int]$_.Exception.Response.StatusCode
        }
        return @{ Status = $status; Body = '' }
    }
}

# The port of SYNTHETIC_SUPPLIER_URL. Only a loopback address is accepted.
function Get-SyntheticPort {
    $url = 'http://127.0.0.1:4500'
    if ($env:SYNTHETIC_SUPPLIER_URL) { $url = $env:SYNTHETIC_SUPPLIER_URL }
    $uri = [System.Uri]$url
    if ($uri.Scheme -ne 'http' -or @('127.0.0.1', 'localhost') -notcontains $uri.Host) {
        throw 'SYNTHETIC_SUPPLIER_URL must be an http address on 127.0.0.1: the synthetic supplier binds to loopback only.'
    }
    return $uri.Port
}

# Demo accounts the synthetic supplier holds (it keeps them in memory), or -1 when it does not say.
function Get-SyntheticAccountCount([int]$Port) {
    $token = 'synthetic-control-local-only'
    if ($env:SYNTHETIC_SUPPLIER_CONTROL_TOKEN) { $token = $env:SYNTHETIC_SUPPLIER_CONTROL_TOKEN }
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/__control/state" -Headers @{ Authorization = "Bearer $token" } -UseBasicParsing -TimeoutSec 5
        $state = $response.Content | ConvertFrom-Json
        return @($state.accounts | Where-Object { $_.id -like 'demo-*' }).Count
    } catch { return -1 }
}

# True when the listener on this port answers as the synthetic supplier (its response header).
# The probe carries no key, so the expected answer is 401.
function Test-SyntheticSupplier([int]$Port) {
    $value = $null
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/v1/account" -UseBasicParsing -TimeoutSec 5
        $value = $response.Headers['x-muxai-synthetic']
    } catch {
        if (-not $_.Exception.PSObject.Properties['Response'] -or -not $_.Exception.Response) { return $false }
        $headers = $_.Exception.Response.Headers
        if ($headers -is [System.Net.WebHeaderCollection]) {
            $value = $headers['x-muxai-synthetic']          # Windows PowerShell 5.1
        } else {
            $values = $null
            if ($headers.TryGetValues('x-muxai-synthetic', [ref]$values)) { $value = $values }  # PowerShell 7
        }
    }
    return ("$value" -eq 'true')
}

function Get-MigrationCount {
    $dir = Join-Path $Script:Root 'packages\database\prisma\migrations'
    if (-not (Test-Path -LiteralPath $dir)) { return 0 }
    return @(Get-ChildItem -LiteralPath $dir -Recurse -Filter 'migration.sql').Count
}

# The scripts set process environment variables; put the caller's session back afterwards, so
# running .\scripts\start.ps1 from an interactive shell leaves nothing behind.
function Get-EnvironmentSnapshot { return [Environment]::GetEnvironmentVariables('Process') }

function Restore-Environment($Snapshot) {
    foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
        # In PowerShell 7.5+ a typed string parameter can turn $null into an empty
        # string. Remove the entry so Node's environment defaults apply again.
        if (-not $Snapshot.Contains($name)) { Remove-Item -LiteralPath "Env:\$name" -ErrorAction Stop }
    }
    foreach ($name in @($Snapshot.Keys)) {
        if ([string][Environment]::GetEnvironmentVariable($name, 'Process') -cne [string]$Snapshot[$name]) {
            [Environment]::SetEnvironmentVariable($name, $Snapshot[$name], 'Process')
        }
    }
}
