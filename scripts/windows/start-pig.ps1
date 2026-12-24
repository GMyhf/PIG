param(
    [string]$DataDir = "$env:USERPROFILE\pig-data",
    [int]$Port = 17890
)
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot
node apps/cli/dist/cli.js start --dir $DataDir --port $Port
