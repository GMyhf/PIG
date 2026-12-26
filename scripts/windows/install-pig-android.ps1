param(
    [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Apk = Join-Path $RepoRoot 'platforms\android\app\build\outputs\apk\debug\app-debug.apk'

Write-Host '=============================================='
Write-Host '  PIG 猪伙伴 App - 手机一键安装/更新工具'
Write-Host '=============================================='

if (-not (Test-Path $Apk)) {
    Write-Host '[错误] 未找到编译好的 APK：' $Apk -ForegroundColor Red
    Write-Host '请先执行 platforms/android 的 assembleDebug 构建。'
    if (-not $NoPause) { Read-Host '按回车退出' }
    exit 1
}

# Locate adb.exe from local.properties, ANDROID_HOME or PATH
$Adb = $null
$lp = Join-Path $RepoRoot 'platforms\android\local.properties'
if (Test-Path $lp) {
    foreach ($line in Get-Content $lp -Encoding UTF8) {
        if ($line -like 'sdk.dir=*') {
            $sdk = $line.Substring(8).Replace('\:', ':').Trim()
            $cand = Join-Path $sdk 'platform-tools\adb.exe'
            if (Test-Path $cand) { $Adb = $cand; break }
        }
    }
}
if (-not $Adb -and $env:ANDROID_HOME) {
    $cand = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
    if (Test-Path $cand) { $Adb = $cand }
}
if (-not $Adb) {
    $cmdAdb = Get-Command adb.exe -ErrorAction SilentlyContinue
    if ($cmdAdb) { $Adb = $cmdAdb.Source }
}
if (-not $Adb) {
    Write-Host '[错误] 找不到 adb.exe（请确认已安装 Android platform-tools）。' -ForegroundColor Red
    if (-not $NoPause) { Read-Host '按回车退出' }
    exit 1
}

# Check connected devices in 'device' state (retry a few seconds for USB settle)
$Serial = $null
for ($i = 0; $i -lt 6; $i++) {
    $raw = (& $Adb devices) -join "`n"
    foreach ($line in ($raw -split "`n")) {
        $t = $line.Trim()
        if ($t -match '^(\S+)\s+device$') { $Serial = $Matches[1]; break }
    }
    if ($Serial) { break }
    if ($i -eq 0) { Write-Host '正在检测 USB 连接的手机（最多等几秒）…' }
    Start-Sleep -Seconds 1
}

if (-not $Serial) {
    Write-Host '[未检测到手机]' -ForegroundColor Yellow
    Write-Host '请检查：1) USB 线已插好并在手机上点了“允许 USB 调试”；2) 手机“开发者选项 -> USB 调试”已开启。'
    Write-Host '连上后重新双击本文件即可。'
    if (-not $NoPause) { Read-Host '按回车退出' }
    exit 2
}

Write-Host "检测到手机：$Serial，正在安装最新 APK..." -ForegroundColor Cyan
& $Adb -s $Serial install -r $Apk
if ($LASTEXITCODE -ne 0) {
    Write-Host '[安装失败] 请查看上方错误信息（如签名冲突可先卸载旧版）。' -ForegroundColor Red
    if (-not $NoPause) { Read-Host '按回车退出' }
    exit 3
}

# Configure USB reverse tunnel so App reaches PC over 127.0.0.1, then launch App
& $Adb -s $Serial reverse tcp:17890 tcp:17890 | Out-Null
& $Adb -s $Serial shell am force-stop ai.pig.mobile | Out-Null
& $Adb -s $Serial shell am start -n ai.pig.mobile/.MainActivity -e base_url auto | Out-Null

Write-Host ''
Write-Host '[安装成功] PIG 猪伙伴已安装并启动！' -ForegroundColor Green
Write-Host '使用提示：在 App 首页点一下或双击小猪即可弹出键盘对话；开启悬浮球后双击悬浮猪也能对话。'
if (-not $NoPause) { Read-Host '按回车关闭此窗口' }
exit 0
