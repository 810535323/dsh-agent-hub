[CmdletBinding()]
param(
  [ValidateSet('status', 'close', 'open', 'touch', 'watch')]
  [string]$Action = 'status',
  [switch]$Wait,
  [int]$TimeoutSeconds = 300,
  [int]$PollSeconds = 5,
  [int]$ReopenAfterSeconds = 3600,
  [string]$CodexPath,
  [string]$NodePath
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$stateDir = Join-Path $dshHome 'agent-hub'
$statePath = Join-Path $stateDir 'codex-gui-state.json'

function Read-GuiState {
  if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) { return $null }
  try { return (Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json) } catch { return $null }
}

function Write-GuiState($obj) {
  if (-not (Test-Path -LiteralPath $stateDir -PathType Container)) {
    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
  }
  [IO.File]::WriteAllText($statePath, ($obj | ConvertTo-Json -Depth 10), $utf8)
}

function Stop-Watchdog($state) {
  if ($state -and $state.timer_pid) {
    try {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId = $($state.timer_pid)" -ErrorAction SilentlyContinue
      if ($p -and $p.CommandLine -match 'codex-desktop-control\.ps1.*-Action\s+watch') {
        Stop-Process -Id $state.timer_pid -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
}

function Get-CodexGuiProcesses {
  Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath -like '*\WindowsApps\OpenAI.Codex_*' }
}

function Get-CodexGuiExe {
  $pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($pkg) {
    $exe = Join-Path $pkg.InstallLocation 'app\ChatGPT.exe'
    if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
  }
  $fallback = Get-ChildItem 'C:\Program Files\WindowsApps\OpenAI.Codex_*\app\ChatGPT.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($fallback) { return $fallback.FullName }
  return $null
}

function Get-CodexCliExe {
  if ($CodexPath -and (Test-Path -LiteralPath $CodexPath -PathType Leaf)) { return $CodexPath }
  if ($env:AGENT_HUB_CODEX_BIN -and (Test-Path -LiteralPath $env:AGENT_HUB_CODEX_BIN -PathType Leaf)) { return $env:AGENT_HUB_CODEX_BIN }
  $pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($pkg) {
    $exe = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
    if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
  }
  $fallback = Get-ChildItem 'C:\Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($fallback) { return $fallback.FullName }
  return $null
}

function Get-NodeExe {
  if ($NodePath -and (Test-Path -LiteralPath $NodePath -PathType Leaf)) { return $NodePath }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
  if ($cmd) { return $cmd }
  return $null
}

function Get-CompanionDaemon {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'agent-hub-companion\.js.*(daemon|serve)\s+codex' }
}

function Get-ActiveCodexThreads {
  $codexBin = Get-CodexCliExe
  $nodeBin = Get-NodeExe
  if (-not $codexBin -or -not $nodeBin) { return @() }
  $probe = @'
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const bin = process.env.PROBE_CODEX_BIN;
const child = spawn(bin, ['app-server', '--listen', 'stdio://'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
let seq = 0;
const pending = new Map();
const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const req = (method, params) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, 8000);
  pending.set(id, { resolve, reject, timer });
  send({ id, method, params });
});
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  try {
    const m = JSON.parse(line);
    const p = pending.get(m.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message || 'rpc-error'));
    else p.resolve(m.result);
  } catch {}
});
try {
  await req('initialize', { clientInfo: { name: 'codex-desktop-control', version: '5.0.0' }, capabilities: { experimentalApi: true } });
  send({ method: 'initialized', params: {} });
  const active = [];
  let cursor;
  for (let page = 0; page < 4; page++) {
    const res = await req('thread/list', { cursor, limit: 25, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'appServer'], modelProviders: [], archived: false, useStateDbOnly: true });
    for (const t of res?.data || []) {
      if (t?.status?.type === 'active') active.push({ session_id: t.id, title: t.name || null, cwd: t.cwd || '' });
    }
    cursor = res?.nextCursor;
    if (!cursor) break;
  }
  process.stdout.write(JSON.stringify(active));
} catch {
  process.stdout.write('[]');
} finally {
  child.kill();
}
'@
  $prev = $env:PROBE_CODEX_BIN
  try {
    $env:PROBE_CODEX_BIN = $codexBin
    $raw = (& $nodeBin --input-type=module -e $probe 2>$null | Out-String).Trim()
    if (-not $raw) { return @() }
    $parsed = $raw | ConvertFrom-Json
    if ($null -eq $parsed) { return @() }
    return @($parsed)
  } catch {
    return @()
  } finally {
    $env:PROBE_CODEX_BIN = $prev
  }
}

function Start-ReopenWatchdog {
  $psExe = (Get-Process -Id $PID).Path
  if (-not $psExe) { $psExe = 'powershell.exe' }
  $scriptFile = $PSCommandPath
  $proc = Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', $scriptFile, '-Action', 'watch') -WindowStyle Hidden -PassThru
  return $proc.Id
}

if ($Action -eq 'watch') {
  while ($true) {
    $state = Read-GuiState
    if (-not $state -or $state.closed_by_hub -ne $true -or -not $state.reopen_after_seconds -or [int]$state.reopen_after_seconds -le 0) {
      return
    }
    if (@(Get-CodexGuiProcesses).Count -gt 0) {
      $state.closed_by_hub = $false
      $state.timer_pid = $null
      Write-GuiState $state
      return
    }
    $anchor = if ($state.last_task_finished_at) { [DateTimeOffset]::Parse($state.last_task_finished_at) } else { [DateTimeOffset]::Parse($state.closed_at) }
    $due = $anchor.AddSeconds([int]$state.reopen_after_seconds)
    $remaining = [int][Math]::Ceiling(($due - [DateTimeOffset]::UtcNow).TotalSeconds)
    if ($remaining -gt 0) {
      Start-Sleep -Seconds ([Math]::Min($remaining, 60))
      continue
    }
    if (@(Get-ActiveCodexThreads).Count -gt 0) {
      Start-Sleep -Seconds 30
      continue
    }
    $exe = Get-CodexGuiExe
    if ($exe) {
      Start-Process -FilePath $exe | Out-Null
    }
    $state.closed_by_hub = $false
    $state.reopened_at = [DateTimeOffset]::UtcNow.ToString('o')
    $state.timer_pid = $null
    Write-GuiState $state
    return
  }
}

if ($Action -eq 'touch') {
  $state = Read-GuiState
  if ($state -and $state.closed_by_hub -eq $true) {
    $nowIso = [DateTimeOffset]::UtcNow.ToString('o')
    $state.last_task_finished_at = $nowIso
    Write-GuiState $state
    [pscustomobject]@{ action = 'touch'; updated = $true; last_task_finished_at = $nowIso } | ConvertTo-Json -Compress
  } else {
    [pscustomobject]@{ action = 'touch'; updated = $false } | ConvertTo-Json -Compress
  }
  return
}

if ($Action -eq 'status') {
  $gui = @(Get-CodexGuiProcesses)
  $daemon = @(Get-CompanionDaemon)
  $active = @(Get-ActiveCodexThreads)
  $state = Read-GuiState
  $reopenDueAt = $null
  if ($state -and $state.closed_by_hub -eq $true -and $gui.Count -eq 0 -and $state.reopen_after_seconds -gt 0) {
    $anchor = if ($state.last_task_finished_at) { [DateTimeOffset]::Parse($state.last_task_finished_at) } else { [DateTimeOffset]::Parse($state.closed_at) }
    $reopenDueAt = $anchor.AddSeconds([int]$state.reopen_after_seconds).ToString('o')
  }
  [pscustomobject]@{
    action = 'status'
    gui_running = $gui.Count -gt 0
    gui_pids = @($gui | Select-Object -ExpandProperty ProcessId)
    companion_running = $daemon.Count -gt 0
    companion_pids = @($daemon | Select-Object -ExpandProperty ProcessId)
    active_threads = $active
    closed_by_hub = [bool]($state -and $state.closed_by_hub -eq $true -and $gui.Count -eq 0)
    last_task_finished_at = if ($state) { $state.last_task_finished_at } else { $null }
    reopen_due_at = $reopenDueAt
  } | ConvertTo-Json -Compress -Depth 5
  return
}

if ($Action -eq 'close') {
  $active = @(Get-ActiveCodexThreads)
  $waited = $false
  if ($active.Count -gt 0) {
    if (-not $Wait) {
      [pscustomobject]@{
        action = 'close'
        refused = $true
        reason = 'codex-active-turns-running'
        active_threads = $active
      } | ConvertTo-Json -Compress -Depth 5
      exit 2
    }
    $waited = $true
    $deadline = (Get-Date).AddSeconds([Math]::Max(1, $TimeoutSeconds))
    while ($active.Count -gt 0 -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds ([Math]::Max(1, $PollSeconds))
      $active = @(Get-ActiveCodexThreads)
    }
    if ($active.Count -gt 0) {
      [pscustomobject]@{
        action = 'close'
        refused = $true
        waited = $true
        reason = 'wait-timeout-still-active'
        active_threads = $active
      } | ConvertTo-Json -Compress -Depth 5
      exit 2
    }
  }
  # Only terminate the Codex desktop GUI (ChatGPT.exe under OpenAI.Codex_*).
  # Never touch agent-hub-companion or its standalone codex.exe app-server.
  $gui = @(Get-CodexGuiProcesses)
  $closed = @()
  foreach ($proc in $gui) {
    try {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
      $closed += $proc.ProcessId
    } catch {}
  }
  Start-Sleep -Milliseconds 800
  $remaining = @(Get-CodexGuiProcesses)
  $daemon = @(Get-CompanionDaemon)
  $prevState = Read-GuiState
  Stop-Watchdog $prevState
  $nowIso = [DateTimeOffset]::UtcNow.ToString('o')
  $nextState = [pscustomobject]@{
    closed_by_hub = ($remaining.Count -eq 0)
    closed_at = $nowIso
    last_task_finished_at = $nowIso
    reopen_after_seconds = $ReopenAfterSeconds
    timer_pid = $null
  }
  Write-GuiState $nextState
  if ($remaining.Count -eq 0 -and $ReopenAfterSeconds -gt 0) {
    $nextState.timer_pid = Start-ReopenWatchdog
    Write-GuiState $nextState
  }
  [pscustomobject]@{
    action = 'close'
    waited = $waited
    closed_pids = $closed
    gui_running = $remaining.Count -gt 0
    companion_running = $daemon.Count -gt 0
    auto_reopen_after_seconds = if ($remaining.Count -eq 0 -and $ReopenAfterSeconds -gt 0) { $ReopenAfterSeconds } else { 0 }
  } | ConvertTo-Json -Compress -Depth 5
  return
}

if ($Action -eq 'open') {
  $prevState = Read-GuiState
  Stop-Watchdog $prevState
  if ($prevState) {
    $prevState.closed_by_hub = $false
    $prevState.timer_pid = $null
    $prevState.reopened_at = [DateTimeOffset]::UtcNow.ToString('o')
    Write-GuiState $prevState
  }
  $existing = @(Get-CodexGuiProcesses)
  if ($existing.Count -gt 0) {
    [pscustomobject]@{ action = 'open'; already_running = $true; gui_pids = @($existing | Select-Object -ExpandProperty ProcessId) } | ConvertTo-Json -Compress -Depth 5
    return
  }
  $exe = Get-CodexGuiExe
  if (-not $exe) { throw 'Codex desktop executable (OpenAI.Codex\app\ChatGPT.exe) not found.' }
  Start-Process -FilePath $exe | Out-Null
  Start-Sleep -Seconds 2
  $started = @(Get-CodexGuiProcesses)
  [pscustomobject]@{ action = 'open'; launched = $true; gui_running = $started.Count -gt 0; gui_pids = @($started | Select-Object -ExpandProperty ProcessId) } | ConvertTo-Json -Compress -Depth 5
}
