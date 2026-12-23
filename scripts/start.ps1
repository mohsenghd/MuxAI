<#
.SYNOPSIS
  Start MuxAI locally: data services, database, build, API, worker and web. Safe to re-run.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1
  (-ExecutionPolicy applies to that process only; no machine setting is changed.)
.NOTES
  Everything binds to 127.0.0.1. Nothing is installed system-wide. Owner: ATLAS.
#>
[CmdletBinding()]
param(
    [int]$ApiPort = 0,
    [int]$WebPort = 0,
    [ValidateSet('auto', 'local', 'docker')][string]$DataServices = 'auto',
    [switch]$SkipInstall,
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\common.ps1')
. (Join-Path $PSScriptRoot 'lib\garnet.ps1')

$startedByThisRun = @()

function Show-Urls($State) {
    Write-Host ''
    Write-Host "MuxAI is running (localhost only)."
    Write-Host "  Web:        http://localhost:$($State.webPort)"
    Write-Host "  API:        http://localhost:$($State.apiPort)"
    Write-Host "  Readiness:  http://localhost:$($State.apiPort)/health/ready"
    Write-Host "  Logs:       $($Script:LogDir)"
    if ($State.PSObject.Properties['syntheticPort'] -and $State.syntheticPort) {
        Write-Host "  Synthetic supplier (test fixture, not a real provider): http://127.0.0.1:$($State.syntheticPort)"
    }
    if ($State.muxaiMode -eq 'live') {
        $createOperator = 'pnpm operator:create'
        if ($State.apiDist -ne 'dist') { $createOperator = "node apps/api/$($State.apiDist)/create-operator.js" }
        Write-Host "  Live mode: no demo accounts exist. If there is no operator yet, create one with:"
        Write-Host "    $createOperator --email <address>"
    } else {
        $credentials = Join-Path $Script:Root ".local\demo-credentials$($Script:Instance).txt"
        if (Test-Path -LiteralPath $credentials) { Write-Host "  Demo sign-in credentials: $credentials" }
        else { Write-Host "  Demo sign-in credentials: not generated yet (demo seed not available)" }
    }
    Write-Host "  Stop with:  powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1"
}

function Install-IfNeeded($Pnpm) {
    $lockFile = Join-Path $Script:Root 'pnpm-lock.yaml'
    $modules = Join-Path $Script:Root 'node_modules\.modules.yaml'
    $stamp = Join-Path $Script:DataDir 'install.hash'
    $hash = (Get-FileHash -LiteralPath $lockFile -Algorithm SHA256).Hash
    if (Test-Path -LiteralPath $modules) {
        if ((Test-Path -LiteralPath $stamp) -and ([System.IO.File]::ReadAllText($stamp) -eq $hash)) {
            Write-Host '    dependencies up to date'
            return
        }
        if ((Get-Item -LiteralPath $modules).LastWriteTimeUtc -ge (Get-Item -LiteralPath $lockFile).LastWriteTimeUtc) {
            [System.IO.File]::WriteAllText($stamp, $hash)
            Write-Host '    dependencies up to date'
            return
        }
    }
    $locks = Join-Path $Script:Root '.locks'
    New-Item -ItemType Directory -Force -Path $locks | Out-Null
    $lock = Join-Path $locks 'install'
    if (Test-Path -LiteralPath $lock) { throw "Another install is running ($lock). Retry when it finishes." }
    New-Item -ItemType Directory -Path $lock | Out-Null
    try { Invoke-Native $Pnpm @('install', '--frozen-lockfile') }
    finally { Remove-Item -LiteralPath $lock -Force }
    [System.IO.File]::WriteAllText($stamp, $hash)
}

function Start-DataServices([string]$Mode, [string]$Node) {
    $services = Join-Path $Script:Root 'infra\local\services.mjs'
    if ($Mode -eq 'auto') {
        $Mode = 'local'
        if (Get-Command docker -CommandType Application -ErrorAction SilentlyContinue) {
            $previous = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & docker info 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) { $Mode = 'docker' }
            $ErrorActionPreference = $previous
        }
    }
    if ($Mode -eq 'docker') {
        Write-Warning 'The Docker Compose path has NOT been tested (no Docker on the build machine). Use -DataServices local to avoid it.'
        Invoke-Native $Node @($services, 'env')
        $env:POSTGRES_PASSWORD = [System.IO.File]::ReadAllText((Join-Path $Script:DataDir 'postgres.password')).Trim()
        Invoke-Native 'docker' @('compose', 'up', '-d', '--wait', 'postgres', 'redis')
        return $Mode
    }
    if (-not (Test-DotNet10)) {
        throw 'The .NET 10 runtime is required to run the local Redis-compatible server (Garnet). It was not found (dotnet --list-runtimes). Install it yourself, or set REDIS_URL to an existing Redis and re-run.'
    }
    Install-Garnet (Join-Path $Script:Root '.tools\garnet')
    Invoke-Native $Node @($services, 'start')
    return $Mode
}

function Start-Background([string]$Name, [string]$WorkingDirectory, [string[]]$Command, [string]$Node) {
    $launcher = Join-Path $Script:Root 'scripts\lib\run-logged.mjs'
    $log = Join-Path $Script:LogDir "$Name.log"
    $arguments = (@($launcher, $log) + $Command | ForEach-Object { '"' + $_ + '"' }) -join ' '
    # No -Redirect* here: that keeps Start-Process on ShellExecute, so no handles are inherited.
    $process = Start-Process -FilePath $Node -ArgumentList $arguments -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -PassThru
    Save-ServicePid $Name $process
    return $process
}

function Wait-Until([string]$Name, [System.Diagnostics.Process]$Process, [scriptblock]$Condition, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if ($Process.HasExited) { break }
        if (& $Condition) { Write-Host "    ${Name}: ready"; return }
        Start-Sleep -Milliseconds 500
    }
    $log = Join-Path $Script:LogDir "$Name.log"
    if (Test-Path -LiteralPath $log) {
        Write-Host "---- last lines of $log ----"
        Get-Content -LiteralPath $log -Tail 30 | ForEach-Object { Write-Host "    $_" }
    }
    throw "$Name did not become ready within $Seconds seconds."
}

$environment = Get-EnvironmentSnapshot
try {
    New-Item -ItemType Directory -Force -Path $Script:PidDir, $Script:LogDir | Out-Null

    Write-Step 'Checking prerequisites'
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCommand) { throw 'Node.js 24 or newer is required and "node" was not found on PATH.' }
    $node = $nodeCommand.Source
    $nodeVersion = (& $node --version).Trim()
    if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 24) { throw "Node.js 24 or newer is required, found $nodeVersion." }
    $pnpmCommand = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pnpmCommand) { throw 'pnpm is required and was not found on PATH (see https://pnpm.io/installation).' }
    Write-Host "    node $nodeVersion, PowerShell $($PSVersionTable.PSVersion)"

    # Already running: report and leave everything alone.
    if (Test-Path -LiteralPath $Script:StateFile) {
        $state = Get-Content -LiteralPath $Script:StateFile -Raw | ConvertFrom-Json
        $expected = @($Script:ServiceNames)
        if ($state.PSObject.Properties['syntheticPort'] -and $state.syntheticPort) { $expected += $Script:SyntheticService }
        $alive = @($expected | Where-Object { Get-ServiceProcess $_ })
        if ($alive.Count -eq $expected.Count -and (Get-HttpStatus "http://127.0.0.1:$($state.apiPort)/health/ready").Status -eq 200) {
            if (($ApiPort -ne 0 -and $ApiPort -ne $state.apiPort) -or ($WebPort -ne 0 -and $WebPort -ne $state.webPort)) {
                throw "MuxAI already runs here on API port $($state.apiPort) and web port $($state.webPort), not on the ports you asked for. Run stop.ps1 first, or set MUXAI_AGENT to start a separate developer stack."
            }
            Write-Step 'Already running; nothing to do'
            Show-Urls $state
            exit 0
        }
        if ($alive.Count -gt 0) {
            Write-Step 'Restarting a partially running instance'
            foreach ($name in $expected) { Stop-MuxaiService $name }
        }
        Remove-Item -LiteralPath $Script:StateFile -Force
    }

    Write-Step 'Installing dependencies'
    if ($SkipInstall) { Write-Host '    skipped (-SkipInstall)' } else { Install-IfNeeded $pnpmCommand.Source }

    Write-Step 'Starting data services'
    $mode = Start-DataServices $DataServices $node
    Import-DotEnv

    $preferredApi = $ApiPort
    if ($preferredApi -eq 0) { $preferredApi = 4000; if ($env:API_PORT) { $preferredApi = [int]$env:API_PORT } }
    $preferredWeb = $WebPort
    if ($preferredWeb -eq 0) { $preferredWeb = 3000; if ($env:WEB_PORT) { $preferredWeb = [int]$env:WEB_PORT } }
    $api = Get-FreePort $preferredApi
    $web = Get-FreePort $preferredWeb @($api)
    if ($api -ne $preferredApi) { Write-Host "    port $preferredApi is in use; API uses $api" }
    if ($web -ne $preferredWeb) { Write-Host "    port $preferredWeb is in use; web uses $web" }
    $env:API_PORT = "$api"
    $env:WEB_PORT = "$web"
    $env:WEB_ORIGIN = "http://localhost:$web"
    $env:API_PUBLIC_URL = "http://localhost:$api"
    $env:NEXT_PUBLIC_API_URL = "http://localhost:$api"

    # Demo mode only: the SYNTHETIC supplier. In live mode it is never started or addressed.
    $synthetic = 0
    if (Get-ServiceProcess $Script:SyntheticService) { Stop-MuxaiService $Script:SyntheticService }
    if ($env:MUXAI_MODE -ne 'live') {
        $preferredSynthetic = Get-SyntheticPort
        $synthetic = Get-FreePort $preferredSynthetic @($api, $web)
        if ($synthetic -ne $preferredSynthetic) { Write-Host "    port $preferredSynthetic is in use; synthetic supplier uses $synthetic" }
        $env:SYNTHETIC_SUPPLIER_URL = "http://127.0.0.1:$synthetic"
    }

    # MUXAI_AGENT keeps parallel developer builds apart (same convention as apps/api/scripts/dev.mjs).
    $apiDist = 'dist'
    if ($env:MUXAI_AGENT) { $apiDist = "dist-$($env:MUXAI_AGENT)"; if (-not $env:NEXT_DIST_DIR) { $env:NEXT_DIST_DIR = ".next-$($env:MUXAI_AGENT)" } }

    $databaseDir = Join-Path $Script:Root 'packages\database'
    $prisma = Join-Path $databaseDir 'node_modules\prisma\build\index.js'
    $apiDir = Join-Path $Script:Root 'apps\api'
    $webDir = Join-Path $Script:Root 'apps\web'

    Write-Step 'Generating the database client'
    $generated = Join-Path $databaseDir 'src\generated'
    $newestSchema = (Get-ChildItem -LiteralPath (Join-Path $databaseDir 'prisma\schema') -Filter '*.prisma' | Sort-Object LastWriteTimeUtc | Select-Object -Last 1).LastWriteTimeUtc
    $newestClient = $null
    if (Test-Path -LiteralPath $generated) { $newestClient = (Get-ChildItem -LiteralPath $generated -Recurse -File | Sort-Object LastWriteTimeUtc | Select-Object -Last 1).LastWriteTimeUtc }
    if ($newestClient -and $newestClient -ge $newestSchema) {
        Write-Host '    client up to date'
    } else {
        $locks = Join-Path $Script:Root '.locks'
        New-Item -ItemType Directory -Force -Path $locks | Out-Null
        $lock = Join-Path $locks 'prisma'
        if (Test-Path -LiteralPath $lock) { throw "Another prisma generate is running ($lock). Retry when it finishes." }
        New-Item -ItemType Directory -Path $lock | Out-Null
        try { Invoke-Native $node @($prisma, 'generate') $databaseDir }
        finally { Remove-Item -LiteralPath $lock -Force }
    }

    Write-Step 'Applying database migrations'
    $migrations = Get-MigrationCount
    if ($migrations -eq 0) {
        Write-Warning 'No migrations exist yet: the database schema was NOT applied by this script.'
    } else {
        Invoke-Native $node @($prisma, 'migrate', 'deploy') $databaseDir
    }

    Write-Step 'Building the API and the web app'
    # The API address is compiled into the web app, so a build made for another port cannot be reused.
    $webDist = '.next'
    if ($env:NEXT_DIST_DIR) { $webDist = $env:NEXT_DIST_DIR }
    $webApiStamp = Join-Path (Join-Path $webDir $webDist) 'muxai-api-url.txt'
    if ($SkipBuild) {
        $builtFor = ''
        if (Test-Path -LiteralPath $webApiStamp) { $builtFor = (Get-Content -LiteralPath $webApiStamp -TotalCount 1).Trim() }
        if ($builtFor -ne $env:NEXT_PUBLIC_API_URL) {
            throw "The existing web build was not made for $($env:NEXT_PUBLIC_API_URL). Run start.ps1 without -SkipBuild."
        }
        Write-Host '    skipped (-SkipBuild)'
    } else {
        $swc = Join-Path $apiDir 'node_modules\@swc\cli\bin\swc.js'
        Invoke-Native $node @($swc, 'src', '-d', $apiDist, '--strip-leading-paths', '--delete-dir-on-start') $apiDir
        # .env says NODE_ENV=development for the API; a Next.js build and server are production.
        $nodeEnv = $env:NODE_ENV
        $env:NODE_ENV = 'production'
        Invoke-Native $node @((Join-Path $webDir 'node_modules\next\dist\bin\next'), 'build') $webDir
        $env:NODE_ENV = $nodeEnv
        Set-Content -LiteralPath $webApiStamp -Value $env:NEXT_PUBLIC_API_URL -Encoding ASCII
    }

    # Before the seed, which registers its synthetic accounts with the running supplier.
    if ($synthetic -ne 0) {
        Write-Step 'Starting the synthetic supplier (demo mode only; not a real provider)'
        $cli = Join-Path $Script:Root 'tests\fixtures\synthetic-supplier\src\cli.ts'
        $syntheticProcess = Start-Background $Script:SyntheticService $Script:Root @($cli, '--port', "$synthetic") $node
        $startedByThisRun += $Script:SyntheticService
        Wait-Until $Script:SyntheticService $syntheticProcess { Test-SyntheticSupplier $synthetic } 30
    }

    Write-Step 'Seeding demo data'
    $seed = Join-Path $databaseDir 'seed\run.mjs'
    if ($migrations -eq 0) { Write-Warning 'Demo data was NOT seeded: the schema was not applied.' }
    else { Invoke-Native $node @($seed) }

    Write-Step 'Starting API, worker and web'
    $env:NO_COLOR = '1' # plain text in the log files
    # Which database and Redis this stack uses (never the credentials), so verify.ps1 checks them.
    $database = Get-UrlTarget $env:DATABASE_URL
    $redis = Get-UrlTarget $env:REDIS_URL
    $state = [pscustomobject]@{
        apiPort = $api; webPort = $web; syntheticPort = $synthetic; dataServices = $mode; apiDist = $apiDist; muxaiMode = $env:MUXAI_MODE
        databaseServer = $database.Server; databasePath = $database.Path
        redisServer = $redis.Server; redisPath = $redis.Path; redisKeyPrefix = $env:REDIS_KEY_PREFIX
    }
    Set-Content -LiteralPath $Script:StateFile -Value ($state | ConvertTo-Json) -Encoding ASCII

    $apiProcess = Start-Background 'api' $apiDir @('--enable-source-maps', (Join-Path $apiDir "$apiDist\main.js")) $node
    $startedByThisRun += 'api'
    Wait-Until 'api' $apiProcess { (Get-HttpStatus "http://127.0.0.1:$api/health/ready").Status -eq 200 } 90

    $env:MUXAI_STOP_FILE = Join-Path $Script:PidDir 'worker.stop'
    $workerProcess = Start-Background 'worker' $apiDir @('--enable-source-maps', (Join-Path $apiDir "$apiDist\worker.js")) $node
    Remove-Item Env:MUXAI_STOP_FILE
    $startedByThisRun += 'worker'
    $workerLog = Join-Path $Script:LogDir 'worker.log'
    Wait-Until 'worker' $workerProcess { (Test-Path -LiteralPath $workerLog) -and [bool](Select-String -LiteralPath $workerLog -SimpleMatch '"msg":"started"' -Quiet) } 90

    $env:NODE_ENV = 'production'
    $webProcess = Start-Background 'web' $webDir @((Join-Path $webDir 'node_modules\next\dist\bin\next'), 'start', '--port', "$web", '--hostname', '127.0.0.1') $node
    $startedByThisRun += 'web'
    Wait-Until 'web' $webProcess { $s = (Get-HttpStatus "http://127.0.0.1:$web/").Status; $s -ge 200 -and $s -lt 400 } 90

    Show-Urls $state
    exit 0
} catch {
    Write-Host ''
    Write-Host "START FAILED: $($_.Exception.Message)" -ForegroundColor Red
    foreach ($name in $startedByThisRun) { Stop-MuxaiService $name }
    if ($startedByThisRun.Count -gt 0) { Remove-Item -LiteralPath $Script:StateFile -Force -ErrorAction SilentlyContinue }
    exit 1
} finally {
    Restore-Environment $environment
}
