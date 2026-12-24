#requires -Version 5.1
<#
.SYNOPSIS
  Independently restart the official DeepSeek Harness desktop app and DSH Go.
  Designed to be launched by Windows Task Scheduler (outside DSH / DSH Go process trees).

.PARAMETER DryRun
  Only report matched processes and verify paths. Never closes or starts anything.

.PARAMETER TaskName
  Scheduled task name to unregister on completion (self-cleanup).
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$TaskName = 'DSH-OneShot-Restart'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$WorkDir      = 'D:\Work\PIG'
$LogPath      = Join-Path $WorkDir 'restart-dsh-latest.log'
$DshExe       = 'D:\Code\DeepSeek Harness\DeepSeek Harness.exe'
$DshGoExe     = 'D:\Code\DSH Go\dsh_go.exe'
$DshGoNodeExe = 'D:\Code\DSH Go\data\node\node.exe'
$DshCmd       = 'C:\Users\user\.local\bin\dsh.cmd'
$DshBinJs     = 'D:\Code\dsh\console-030\node_modules\@deepseek-ai\dsh\lib\bin.js'

function Write-Log {
  param([string]$Message, [string]$Level = 'INFO')
  $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $Level, $Message
  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
  if ($DryRun) { Write-Output $line }
}

function Get-TargetProcessList {
  $all = Get-CimInstance Win32_Process
  $targets = @{}

  foreach ($p in $all) {
    $procId = [int]$p.ProcessId
    if ($procId -eq $PID) { continue }
    $exe = if ($p.ExecutablePath) { [string]$p.ExecutablePath } else { '' }
    $cmd = if ($p.CommandLine) { [string]$p.CommandLine } else { '' }
    $name = [string]$p.Name

    # Safety: never touch the script host itself
    if ($cmd -like '*restart-dsh-stack.ps1*') { continue }

    $cat = $null
    # 1. Official DeepSeek Harness desktop app processes
    if ($exe -eq $DshExe) {
      $cat = 'DSH-Desktop'
    }
    elseif ($exe -like 'D:\Code\DeepSeek Harness\resources\*' -and $cmd -like '*app.asar*dsh-desktop-host*') {
      $cat = 'DSH-Desktop'
    }
    # 2. DSH Go main app and its own bundled node host
    elseif ($exe -eq $DshGoExe -or $exe -eq $DshGoNodeExe) {
      $cat = 'DSH-Go'
    }
    # 3. DSH web backends started through dsh.cmd / source checkout bin.js (includes current 57332 session)
    elseif ($name -eq 'cmd.exe' -and $cmd -like '*\.local\bin\dsh.cmd*') {
      $cat = 'DSH-WebBackend'
    }
    elseif ($name -eq 'node.exe' -and $cmd -like "*$DshBinJs*") {
      $cat = 'DSH-WebBackend'
    }
    elseif ($name -eq 'node.exe' -and $cmd -like '*\console-030\node_modules\@deepseek-ai\dsh-subprocess-local\lib\runner.js*') {
      $cat = 'DSH-SubprocessRunner'
    }

    if ($cat) {
      if (-not $targets.ContainsKey($procId)) {
        $shortCmd = if ($cmd.Length -gt 180) { $cmd.Substring(0, 180) + '...' } else { $cmd }
        $targets[$procId] = [PSCustomObject]@{
          PID      = $procId
          Category = $cat
          Name     = $name
          Cmd      = $shortCmd
          IsMainGui = (($exe -eq $DshExe -and $cmd -notlike '*--type=*') -or $exe -eq $DshGoExe)
        }
      }
    }
  }
  return @($targets.Values)
}

function Start-CleanGuiApp {
  param([string]$ExePath, [string]$WorkDirPath, [string]$Label)
  Write-Log "Starting $Label from $ExePath ..."
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ExePath
  $psi.WorkingDirectory = $WorkDirPath
  $psi.UseShellExecute = $false
  foreach ($key in @($psi.EnvironmentVariables.Keys)) {
    if ($key -like 'DSH*' -or $key -eq 'ELECTRON_RUN_AS_NODE') {
      $psi.EnvironmentVariables.Remove($key) | Out-Null
    }
  }
  $proc = [System.Diagnostics.Process]::Start($psi)
  Write-Log "Launched $Label (initial PID $($proc.Id))."
  return $proc.Id
}

try {
  Write-Log '================ Restart run started ================'
  Write-Log "Running as PID $PID, user $env:USERDOMAIN\$env:USERNAME, DryRun=$DryRun"

  foreach ($exe in @($DshExe, $DshGoExe)) {
    if (-not (Test-Path -LiteralPath $exe)) {
      throw "Required executable not found: $exe"
    }
  }

  $targets = @(Get-TargetProcessList)
  Write-Log "Matched $($targets.Count) target processes before shutdown."
  foreach ($t in ($targets | Sort-Object Category, PID)) {
    Write-Log ("  [{0}] PID={1} Name={2} Cmd={3}" -f $t.Category, $t.PID, $t.Name, $t.Cmd)
  }

  if ($DryRun) {
    Write-Log 'DryRun complete. Nothing was closed, started, or unregistered.'
    return
  }

  # ---- Step 1: Close DSH and DSH Go simultaneously (graceful first, then force) ----
  Write-Log 'Step 1: Closing DSH desktop, DSH Go, and their DSH web backends...'
  $guiPids = @($targets | Where-Object { $_.IsMainGui } | Select-Object -ExpandProperty PID)
  foreach ($gp in $guiPids) {
    try {
      $p = Get-Process -Id $gp -ErrorAction Stop
      $null = $p.CloseMainWindow()
      Write-Log "Sent CloseMainWindow to PID $gp ($($p.ProcessName))."
    } catch {
      Write-Log "CloseMainWindow skipped for PID ${gp}: $($_.Exception.Message)" 'WARN'
    }
  }

  # Give GUI apps up to 8 seconds to close gracefully
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    $alive = @($targets | Where-Object { Get-Process -Id $_.PID -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }

  $stillAlive = @($targets | Where-Object { Get-Process -Id $_.PID -ErrorAction SilentlyContinue })
  if ($stillAlive.Count -gt 0) {
    Write-Log "Force-killing $($stillAlive.Count) remaining target process trees via taskkill /T /F..."
    foreach ($t in $stillAlive) {
      try {
        $out = & taskkill.exe /PID $t.PID /T /F 2>&1
        Write-Log ("taskkill PID {0} ({1}): {2}" -f $t.PID, $t.Category, (($out | Out-String).Trim()))
      } catch {
        Write-Log "taskkill failed for PID $($t.PID): $($_.Exception.Message)" 'WARN'
      }
    }
  }

  # Second sweep for any newly orphaned runners/web backends from this checkout
  Start-Sleep -Seconds 2
  $remaining = @(Get-TargetProcessList)
  foreach ($t in $remaining) {
    Write-Log "Second sweep: terminating leftover PID $($t.PID) ($($t.Category))" 'WARN'
    try { & taskkill.exe /PID $t.PID /T /F 2>&1 | Out-Null } catch {}
  }

  Start-Sleep -Seconds 3
  foreach ($port in @(57332, 58914)) {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    Write-Log "Port $port listening after shutdown: $([bool]$listener)"
  }

  # ---- Step 2: Start official DSH desktop app ----
  Write-Log 'Step 2: Starting official DeepSeek Harness (DSH) first...'
  $dshPid = Start-CleanGuiApp -ExePath $DshExe -WorkDirPath 'D:\Code\DeepSeek Harness' -Label 'DeepSeek Harness (DSH)'

  # Wait up to 15s for DSH main window + desktop-host child
  $dshReady = $false
  $dshDeadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $dshDeadline) {
    Start-Sleep -Seconds 1
    $mainWin = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -ne '' }
    $hostChild = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*dsh-desktop-host*' }
    if ($mainWin -and $hostChild) { $dshReady = $true; break }
  }
  $mainTitles = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $_.MainWindowTitle })
  Write-Log "DSH window ready=$dshReady; window titles: $($mainTitles -join ' | ')"

  Start-Sleep -Seconds 3

  # ---- Step 3: Start DSH Go ----
  Write-Log 'Step 3: Starting DSH Go second...'
  $dshGoPid = Start-CleanGuiApp -ExePath $DshGoExe -WorkDirPath 'D:\Code\DSH Go' -Label 'DSH Go'

  $goReady = $false
  $goDeadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $goDeadline) {
    Start-Sleep -Seconds 1
    $goProc = Get-CimInstance Win32_Process -Filter "Name='dsh_go.exe'" -ErrorAction SilentlyContinue
    $goHost = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq $DshGoNodeExe -and $_.CommandLine -like '*run.mjs*' }
    if ($goProc -and $goHost) { $goReady = $true; break }
  }

  $goMain = Get-Process -Name 'dsh_go' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -ne '' }
  $goTitles = @($goMain | ForEach-Object { $_.MainWindowTitle })
  Write-Log "DSH Go ready=$goReady; window titles: $($goTitles -join ' | ')"
  Write-Log '================ Restart run completed successfully ================'
}
catch {
  Write-Log "FATAL ERROR: $($_.Exception.Message)`n$($_.ScriptStackTrace)" 'ERROR'
  exit 1
}
finally {
  if (-not $DryRun -and $TaskName) {
    try {
      if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
        Write-Log "Unregistered one-shot scheduled task '$TaskName' (self-cleanup)."
      }
    } catch {
      Write-Log "Failed to unregister scheduled task '${TaskName}': $($_.Exception.Message)" 'WARN'
    }
  }
}
