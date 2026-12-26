param(
    [string]$DataDir,
    [ValidateRange(1,65535)][int]$Port = 17890,
    [switch]$PetOnly,
    [switch]$NoBrowser,
    [switch]$WebPet,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$BaseUrl = "http://127.0.0.1:$Port"
$CliRepo = Join-Path $RepoRoot 'apps\cli\dist\cli.js'
$CliGreen = Join-Path $RepoRoot 'cli.mjs'
$Cli = if (Test-Path $CliRepo) { $CliRepo } else { $CliGreen }
$Pet = Join-Path $PSScriptRoot 'desktop-pet-minimal.py'
$LogDir = Join-Path $RepoRoot 'logs'
if (-not $DataDir) {
    $DataDir = Join-Path $RepoRoot 'data'
    if (-not (Test-Path $DataDir)) { $DataDir = Join-Path $env:USERPROFILE 'pig-data' }
}
$DataDir = [IO.Path]::GetFullPath($DataDir)

function Test-PigHealth {
    try {
        $result = Invoke-RestMethod -Uri "$BaseUrl/health" -TimeoutSec 2 -UseBasicParsing
        return ($result.ok -and $result.nodeId -and $result.status -eq 'ok')
    } catch { return $false }
}

function Start-PigComponent($Name, $File, $Arguments) {
    $errFile = Join-Path $LogDir "$Name.err.log"
    $proc = Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $LogDir "$Name.out.log") -RedirectStandardError $errFile
    for ($i = 0; $i -lt 100; $i++) {
        Start-Sleep -Milliseconds 250
        $proc.Refresh()
        if ($proc.HasExited) { throw "$Name 已退出，退出码 $($proc.ExitCode)。请查看 $errFile" }
        if ($Name -eq 'pig-runtime') {
            if (Test-PigHealth) { return $proc }
        } elseif ($proc.MainWindowHandle -ne 0 -and $proc.Responding) {
            $ready = Get-Content (Join-Path $LogDir "$Name.out.log") -Tail 5 -ErrorAction SilentlyContinue
            if ($ready -match "PIG ready pid=$($proc.Id) ") { return $proc }
        }
    }
    throw "$Name 启动超时，PID $($proc.Id)。请查看 $errFile"
}

if ($DryRun) {
    Write-Output "DRY_RUN OK BaseUrl=$BaseUrl DataDir=$DataDir PetOnly=$PetOnly WebPet=$WebPet"
    exit 0
}
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
trap {
    $message = "$(Get-Date -Format s)  $($_.Exception.Message)"
    Add-Content -LiteralPath (Join-Path $LogDir 'pig-launcher.err.log') -Value $message -Encoding UTF8
    [Console]::Error.WriteLine($message)
    exit 1
}
# 两个快捷入口可能被连续双击，串行检查端口及窗口。
$startupLock = [System.Threading.Mutex]::new($false, 'Local\PIG.Desktop.Start')
try {
    $locked = $startupLock.WaitOne(60000)
} catch [System.Threading.AbandonedMutexException] {
    $locked = $true
}
if (-not $locked) { throw '另一个 PIG 启动任务仍在运行，请查看 logs 目录。' }
try {
    # 子进程只使用本项目的临时目录，用户的系统设置保持原样。
    $env:TEMP = (New-Item -ItemType Directory -Path (Join-Path $RepoRoot 'tmp\desktop') -Force).FullName
    $env:TMP = $env:TEMP
    if (-not (Test-PigHealth)) {
        if (-not (Test-Path $Cli)) { throw "缺少 $Cli，请在仓库执行 pnpm build。" }
        $node = (Get-Command node.exe).Source
        if (-not (Test-Path $DataDir)) {
            & $node $Cli init --dir $DataDir | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "初始化失败 $DataDir" }
        }
        $runtime = Start-PigComponent 'pig-runtime' $node @(('"' + $Cli + '"'), 'start', '--dir', ('"' + $DataDir + '"'), '--port', $Port, '--host', '127.0.0.1')
    }
    Write-Output "PIG Runtime OK $BaseUrl"
    $FramesMarker = Join-Path $RepoRoot 'design\assets\pig3d\frames\a_fold\ready.txt'
    if (-not $WebPet -and (-not (Test-Path $Pet) -or -not (Test-Path $FramesMarker))) {
        Write-Output 'Native Python pet or 3D frames missing; falling back to WebPet (-WebPet).'
        $WebPet = $true
    }
    if (-not $WebPet) {
        $existing = Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" | Where-Object {
            $_.CommandLine -match '(?:^|[\\/\s"])desktop-pet-minimal\.py(?:"|\s|$)'
        } | Select-Object -First 1
        if ($existing) {
            $petProc = Get-Process -Id $existing.ProcessId
            if ($petProc.MainWindowHandle -eq 0 -or -not $petProc.Responding) { throw "桌宠进程存在，但窗口未就绪。PID $($petProc.Id)" }
            if ($existing.CommandLine -match '--backend\s+"?([^"\s]+)' -and $Matches[1] -ne $BaseUrl) { throw "桌宠已连接到 $($Matches[1])。" }
        } else {
            $python = $env:PIG_PYTHON
            if (-not $python) {
                $python = @((Join-Path $RepoRoot '.venv\Scripts\python.exe'), 'D:\Code\anaconda\python.exe', (Get-Command python.exe -ErrorAction SilentlyContinue).Source) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
            }
            if (-not $python -or -not (Test-Path -LiteralPath $python)) { throw '找不到 Python，请将 PIG_PYTHON 指向装有 Pillow 和 NumPy 的 python.exe。' }
            $petProc = Start-PigComponent 'pig-desktop' $python @('-X', 'utf8', '-u', ('"' + $Pet + '"'), '--backend', $BaseUrl)
        }
        Write-Output "PIG Desktop OK PID $($petProc.Id)"
    }
} finally {
    $startupLock.ReleaseMutex()
    $startupLock.Dispose()
}
if ($WebPet -and -not $NoBrowser) {
    $browser = @(
        [Environment]::GetFolderPath('ProgramFilesX86') + '\Microsoft\Edge\Application\msedge.exe'
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
    ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($browser) {
        Start-Process -FilePath $browser -ArgumentList @("--app=$BaseUrl/pet", "--window-size=380,560", "--no-first-run")
    } else {
        Start-Process "$BaseUrl/pet"
    }
}
if (-not $NoBrowser -and -not $PetOnly) { Start-Process "$BaseUrl/console" }
