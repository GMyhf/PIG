# PIG Windows 安装初始化脚本（核心 Runtime 无原生编译依赖）
# 用法：powershell -ExecutionPolicy Bypass -File scripts/windows/install-pig.ps1 -DataDir "D:\PIG\data"
param(
    [string]$DataDir = "$env:USERPROFILE\pig-data"
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path

$nodeVer = node --version
Write-Host "[PIG] Node version: $nodeVer"
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    Write-Host "[PIG] Installing pnpm@12.30.1 globally via npm..."
    npm install -g pnpm@12.30.1
}

Push-Location $RepoRoot
try {
    pnpm install
    pnpm -r --sort build
    node apps/cli/dist/cli.js init --dir $DataDir
    node apps/cli/dist/cli.js start --dir $DataDir --once-check
    Write-Host "[PIG] 安装与启动自检完成！数据目录: $DataDir"
} finally {
    Pop-Location
}
