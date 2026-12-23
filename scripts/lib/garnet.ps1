# Fetch and unpack the project-local Redis-compatible server (Microsoft Garnet, MIT). Owner: ATLAS.
# Nothing is installed system-wide. The package hash is pinned (recorded in BUILD_STATE.md).

$Script:GarnetVersion = '2.2.14'
$Script:GarnetSha512 = 'b884cd5673acc6d213ef63b818751f5a6e411446bb907e4ac23a3ce257fc0b3472b1372733d7e6300dfd2932c5ab171ff92f2c0b60b0cb6ab900dd652dac24b2'

function Install-Garnet([string]$ToolsDir) {
    $dll = Join-Path $ToolsDir 'pkg\tools\net10.0\any\GarnetServer.dll'
    if (Test-Path -LiteralPath $dll) { return }
    $name = "garnet-server.$($Script:GarnetVersion).nupkg"
    $package = Join-Path $ToolsDir $name
    New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
    if (-not (Test-Path -LiteralPath $package)) {
        $url = "https://api.nuget.org/v3-flatcontainer/garnet-server/$($Script:GarnetVersion)/$name"
        Write-Host "    downloading $url"
        # Process-level only; Windows PowerShell 5.1 may not offer TLS 1.2 by default.
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $partial = "$package.partial"
        $progress = $ProgressPreference
        $ProgressPreference = 'SilentlyContinue'
        try { Invoke-WebRequest -Uri $url -OutFile $partial -UseBasicParsing -TimeoutSec 600 }
        finally { $ProgressPreference = $progress }
        Move-Item -LiteralPath $partial -Destination $package -Force
    }
    $hash = (Get-FileHash -LiteralPath $package -Algorithm SHA512).Hash
    if ($hash -ne $Script:GarnetSha512) {
        throw "SHA-512 mismatch for $package. Expected $($Script:GarnetSha512), got $($hash.ToLower()). Delete the file and retry."
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $target = Join-Path $ToolsDir 'pkg'
    if (Test-Path -LiteralPath $target) {
        throw "$target exists but is incomplete. Delete that directory and retry."
    }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($package, $target)
    if (-not (Test-Path -LiteralPath $dll)) { throw "Garnet package did not contain $dll" }
    Write-Host "    garnet $($Script:GarnetVersion) verified and unpacked"
}

function Test-DotNet10 {
    if (-not (Get-Command dotnet -CommandType Application -ErrorAction SilentlyContinue)) { return $false }
    $runtimes = & dotnet --list-runtimes
    return [bool]($runtimes | Where-Object { $_ -match '^Microsoft\.NETCore\.App 10\.' })
}
