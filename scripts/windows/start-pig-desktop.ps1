# PIG 一键启动桌面体验：后端 Runtime + 浏览器总控制台（含设置）+ 无边框悬浮球窗口
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/windows/start-pig-desktop.ps1
#   ... -DataDir "D:\PIG\data" -Port 17890 -PetOnly -DryRun
param(
    [string]$DataDir = "$env:USERPROFILE\pig-data",
    [int]$Port = 17890,
    [switch]$PetOnly,
    [switch]$NoBrowser,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$BaseUrl = "http://127.0.0.1:$Port"

function Test-PigHealth {
    try {
        $r = Invoke-WebRequest -Uri "$BaseUrl/health" -UseBasicParsing -TimeoutSec 2
        return ($r.StatusCode -eq 200)
    } catch { return $false }
}

if ($DryRun) {
    Write-Output "DRY_RUN OK BaseUrl=$BaseUrl DataDir=$DataDir PetOnly=$PetOnly"
    exit 0
}

if (-not (Test-Path $DataDir)) {
    & node (Join-Path $RepoRoot "apps/cli/dist/cli.js") init --dir $DataDir | Out-Null
}

if (-not (Test-PigHealth)) {
    $cliPath = Join-Path $RepoRoot "apps/cli/dist/cli.js"
    $nodeBin = (Get-Command node).Source
    Start-Process -FilePath $nodeBin -ArgumentList @("`"$cliPath`"", "start", "--dir", "`"$DataDir`"", "--port", "$Port") -WorkingDirectory $RepoRoot -WindowStyle Hidden | Out-Null
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 250
        if (Test-PigHealth) { break }
    }
    if (-not (Test-PigHealth)) { throw "PIG Runtime failed to start on $BaseUrl" }
}

if (-not $NoBrowser) {
    # Find Chromium-based browser for --app frameless window (Edge is built-in on Windows 10/11)
    $candidates = @(
        "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
    )
    $appBrowser = $null
    foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { $appBrowser = $c; break } }

    if (-not $PetOnly) {
        Start-Process "$BaseUrl/console"
    }
    if ($appBrowser) {
        Start-Process $appBrowser -ArgumentList @("--app=$BaseUrl/pet", "--window-size=380,560", "--no-first-run")
    } else {
        Start-Process "$BaseUrl/pet"
    }
}
Write-Output "PIG Desktop started: $BaseUrl/console and floating pet $BaseUrl/pet"
