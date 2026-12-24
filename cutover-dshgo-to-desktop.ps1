#requires -Version 5.1
<#
.SYNOPSIS
  One-shot independent cutover: point DSH Go at Desktop's bridge endpoint and stop DSH Go's old managed `dsh web`.
  Must run from Windows Task Scheduler (outside DSH/DSH Go process trees).
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$TaskName = 'DSH-Cutover-To-Desktop'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$LogPath = 'D:\Work\PIG\cutover-latest.log'
$BridgeDir = Join-Path $env:USERPROFILE '.dsh-app-remote'
$BridgePid = Join-Path $BridgeDir 'web.pid'
$BridgeLog = Join-Path $BridgeDir 'web.log'

function Write-Log {
  param([string]$Message, [string]$Level = 'INFO')
  $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $Level, $Message
  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
}

function Test-BridgeEndpoint {
  if (-not (Test-Path -LiteralPath $BridgePid) -or -not (Test-Path -LiteralPath $BridgeLog)) {
    return @{ Ok = $false; Reason = 'bridge files missing' }
  }
  $pidText = (Get-Content -LiteralPath $BridgePid -Raw).Trim()
  $procId = 0
  if (-not [int]::TryParse($pidText, [ref]$procId)) { return @{ Ok = $false; Reason = "bad pid: $pidText" } }
  if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) {
    return @{ Ok = $false; Reason = "pid $procId not alive" }
  }
  $line = (Get-Content -LiteralPath $BridgeLog -Raw).Trim()
  $m = [regex]::Match($line, 'https?://[^\s]+')
  if (-not $m.Success) { return @{ Ok = $false; Reason = 'no url in web.log' } }
  $url = $m.Value
  try {
    # Use curl.exe to inspect raw status line and cookies without PowerShell cookie-jar quirks
    $out = & curl.exe -s -i --max-time 8 $url 2>&1
    $text = ($out | Out-String)
    $statusLine = ($text -split "`r?`n")[0]
    $hasCookie = $text -match '(?i)set-cookie:\s*dsh-auth-'
    $ok = ($statusLine -match 'HTTP/1\.1 (302|303)') -and $hasCookie
    return @{ Ok = [bool]$ok; Reason = "status='$statusLine' hasCookie=$hasCookie"; Pid = $procId; Url = $url }
  } catch {
    return @{ Ok = $false; Reason = $_.Exception.Message }
  }
}

try {
  Write-Log '================ Cutover run started ================'
  Write-Log "Running as PID $PID, DryRun=$DryRun"

  # Step 1: Wait until bridge endpoint is verified healthy (never cut over to a broken bridge)
  $ready = $null
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $r = Test-BridgeEndpoint
    Write-Log ("Bridge pre-check: Ok={0}, Reason={1}" -f $r.Ok, $r.Reason)
    if ($r.Ok) { $ready = $r; break }
    Start-Sleep -Seconds 2
  }
  if (-not $ready) {
    Write-Log 'Bridge not healthy within 30s. Aborting cutover WITHOUT stopping current backend (safe fallback).' 'ERROR'
    exit 2
  }
  $bridgePort = ([uri]$ready.Url).Port
  Write-Log "Bridge healthy at port $bridgePort (desktop host PID $($ready.Pid))."

  if ($DryRun) {
    Write-Log 'DryRun complete. No stop/start actions performed.'
    return
  }

  # Step 2: Read DSH Go host API credentials
  $hostCfgPath = Join-Path $env:USERPROFILE '.dsh-go\agents\host.json'
  $hostCfg = Get-Content -LiteralPath $hostCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $hostUrl = $hostCfg.url
  $headers = @{ Authorization = "Bearer $($hostCfg.token)" }
  Write-Log "DSH Go host API: $hostUrl"

  # Step 3: Ask DSH Go to stop its own managed `dsh web` (never touches Desktop process)
  Write-Log 'Calling DSH Go POST /dsh-go/v1/dsh {action: stop}...'
  try {
    $stopResp = Invoke-WebRequest -Uri "$hostUrl/dsh-go/v1/dsh" -Method POST -Headers $headers -ContentType 'application/json' -Body '{"action":"stop"}' -UseBasicParsing -TimeoutSec 60
    $sj = $stopResp.Content | ConvertFrom-Json
    Write-Log ("Stop response: status={0}, running={1}, managed={2}, port={3}, stopped={4}" -f $stopResp.StatusCode, $sj.running, $sj.managed, $sj.port, $sj.stopped)
  } catch {
    Write-Log "Stop API threw (may still have stopped): $($_.Exception.Message)" 'WARN'
  }

  Start-Sleep -Seconds 3

  # Ensure old managed dsh web process is really gone; if still alive, kill its recorded PID tree (never Desktop PID)
  $managedPidFile = Join-Path $env:USERPROFILE '.dsh-go\agents\dsh\web.pid'
  if (Test-Path -LiteralPath $managedPidFile) {
    $mp = 0
    $mpText = (Get-Content -LiteralPath $managedPidFile -Raw).Trim()
    if ([int]::TryParse($mpText, [ref]$mp) -and $mp -gt 0 -and $mp -ne $ready.Pid -and $mp -ne $PID) {
      if (Get-Process -Id $mp -ErrorAction SilentlyContinue) {
        Write-Log "Managed web wrapper PID $mp still alive after stop API; running taskkill /T /F on that PID." 'WARN'
        & taskkill.exe /PID $mp /T /F 2>&1 | Out-String | ForEach-Object { Write-Log $_ }
      }
    }
    # Remove stale managed pid file so DSH Go cleanly falls through to the external desktop bridge
    try { Remove-Item -LiteralPath $managedPidFile -Force -ErrorAction Stop; Write-Log 'Removed stale managed web.pid.' } catch { Write-Log "Could not remove managed web.pid: $($_.Exception.Message)" 'WARN' }
  }

  # Step 4: Call start so DSH Go attaches its runtime `ready` state to the existing desktop bridge (launch() reuses running remote endpoint)
  Start-Sleep -Seconds 2
  Write-Log 'Calling DSH Go POST /dsh-go/v1/dsh {action: start} (expected to reuse desktop bridge, not spawn new)...'
  try {
    $startResp = Invoke-WebRequest -Uri "$hostUrl/dsh-go/v1/dsh" -Method POST -Headers $headers -ContentType 'application/json' -Body '{"action":"start"}' -UseBasicParsing -TimeoutSec 60
    $stj = $startResp.Content | ConvertFrom-Json
    Write-Log ("Start response: running={0}, managed={1}, port={2}, installed={3}" -f $stj.running, $stj.managed, $stj.port, $stj.installed)
  } catch {
    Write-Log "Start API threw: $($_.Exception.Message)" 'WARN'
  }

  Start-Sleep -Seconds 2
  try {
    $final = (Invoke-WebRequest -Uri "$hostUrl/dsh-go/v1/dsh" -Headers $headers -UseBasicParsing -TimeoutSec 15).Content | ConvertFrom-Json
    Write-Log ("FINAL STATUS: running={0}, managed={1}, port={2}, installed={3}, pid={4}" -f $final.running, $final.managed, $final.port, $final.installed, $final.pid)
    if ([int]$final.port -eq [int]$bridgePort) {
      Write-Log 'CUTOVER VERIFIED: DSH Go endpoint is now Desktop bridge port!' 
    } else {
      Write-Log "CUTOVER MISMATCH: expected port $bridgePort, got $($final.port)" 'ERROR'
    }
  } catch {
    Write-Log "Final status check failed: $($_.Exception.Message)" 'ERROR'
  }
  Write-Log '================ Cutover run finished ================'
}
finally {
  if (-not $DryRun -and $TaskName) {
    try {
      if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
        Write-Log "Unregistered one-shot scheduled task '$TaskName'."
      }
    } catch {
      Write-Log "Failed to unregister scheduled task: $($_.Exception.Message)" 'WARN'
    }
  }
}
