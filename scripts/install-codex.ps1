[CmdletBinding()]
param(
  [string]$NodePath,
  [string]$CodexPath,
  [string]$PackageManagerPath,
  [string]$PackagePath,
  [string]$InstallRoot = (Join-Path $env:USERPROFILE '.dsh\agent-hub-desktop\install\codex'),
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$marketplaceName = 'agent-hub-local'
$pluginId = 'agent-hub-worker@agent-hub-local'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding($false)

function Invoke-LocalCommand {
  param([string]$Executable, [string[]]$Arguments)
  # Capture output before checking the exit code. Codex login status can show an account or partial API key.
  $ErrorActionPreference = 'Continue'
  $previousCode = $global:LASTEXITCODE
  $previousEncoding = [Console]::OutputEncoding
  try {
    $global:LASTEXITCODE = -1
    [Console]::OutputEncoding = $utf8
    $stdout = & $Executable @Arguments 2>$null
    [pscustomobject]@{ Code = $global:LASTEXITCODE; Output = ($stdout -join "`n") }
  } finally {
    [Console]::OutputEncoding = $previousEncoding
    $global:LASTEXITCODE = $previousCode
  }
}

function Find-Application {
  param([string[]]$Names)
  foreach ($name in $Names) {
    Get-Command $name -All -CommandType Application -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty Source
  }
}

function Find-File {
  param([string[]]$Candidates)
  $candidate = $Candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
  if ($candidate) { (Get-Item -LiteralPath $candidate).FullName }
}

function Find-Node {
  $candidates = if ($NodePath) { @($NodePath) } else {
    @(Find-Application 'node.exe') + @(
      (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
      (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
    )
  }
  foreach ($candidate in $candidates) {
    $path = Find-File $candidate
    if ($path -and [IO.Path]::GetExtension($path) -eq '.exe') {
      $version = Invoke-LocalCommand $path @('--version')
      if ($version.Code -eq 0 -and $version.Output -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24) { return $path }
    }
  }
  throw '[node-version] 需要 Node.js 24 或更高版本。可用 -NodePath 指定 node.exe。 / Node.js 24+ is required. Use -NodePath to specify node.exe.'
}

function Find-NativeCodex {
  $requested = if ($CodexPath) { $CodexPath } else { $env:AGENT_HUB_CODEX_BIN }
  if ($requested) {
    $candidates = @(Find-File $requested) + @(Find-Application $requested)
  } else {
    $candidates = @(Find-Application @('codex.exe', 'codex.cmd', 'codex.ps1')) + @(
      (Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe'),
      (Join-Path $env:APPDATA 'npm\codex.cmd')
    )
  }
  foreach ($candidate in $candidates) {
    $path = Find-File $candidate
    if (-not $path) { continue }
    if ([IO.Path]::GetExtension($path) -eq '.exe') { return $path }
    if ([IO.Path]::GetExtension($path) -notin @('.cmd', '.ps1', '.bat')) { continue }
    $shimRoot = Split-Path -Parent $path
    $native = Find-File (Join-Path $shimRoot 'codex.exe')
    if ($native) { return $native }
    $nodeModules = Join-Path $shimRoot 'node_modules'
    if ((Split-Path -Leaf $shimRoot) -eq '.bin') { $nodeModules = Split-Path -Parent $shimRoot }
    $package = Join-Path $nodeModules '@openai\codex'
    $architectures = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { @('arm64', 'x64') } else { @('x64', 'arm64') }
    foreach ($arch in $architectures) {
      $triple = if ($arch -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
      $packages = @(
        (Join-Path $package "node_modules\@openai\codex-win32-$arch"),
        (Join-Path (Split-Path -Parent $package) "codex-win32-$arch"),
        $package
      )
      $native = Find-File @($packages | ForEach-Object {
        Join-Path $_ "vendor\$triple\codex\codex.exe"
        Join-Path $_ "vendor\$triple\codex.exe"
        Join-Path $_ 'bin\codex.exe'
      })
      if ($native) { return $native }
    }
  }
  throw '[codex-cli] 找不到原生 Codex CLI。请安装 Codex，或用 -CodexPath 指定 codex.exe。 / Native Codex CLI not found. Install Codex or set -CodexPath to codex.exe.'
}

function Find-PackageManager {
  $nodeDir = Split-Path -Parent $node
  $candidates = if ($PackageManagerPath) {
    @(Find-File $PackageManagerPath) + @(Find-Application $PackageManagerPath)
  } else {
    @(
      (Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'),
      (Join-Path $nodeDir 'npm.cmd')
    ) + @(Find-Application @('npm.cmd', 'npm.exe', 'pnpm.cmd', 'pnpm.exe')) + @(
      (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs')
    )
  }
  $path = Find-File $candidates
  if (-not $path -or (Split-Path -Leaf $path) -notmatch '^(npm-cli|npm|pnpm)(\.c?js|\.cmd|\.exe)$') {
    throw '[package-manager] 需要 npm 或 pnpm。可用 -PackageManagerPath 指定。 / npm or pnpm is required. Use -PackageManagerPath to specify it.'
  }
  return $path
}

function Invoke-PackageManager {
  param([string[]]$Arguments)
  if (-not $packageManager) { $script:packageManager = Find-PackageManager }
  if ([IO.Path]::GetExtension($packageManager) -in @('.js', '.cjs')) {
    return Invoke-LocalCommand $node (@($packageManager) + $Arguments)
  }
  return Invoke-LocalCommand $packageManager $Arguments
}

function Invoke-CodexJson {
  param([string[]]$Arguments, [string]$Failure)
  $result = Invoke-LocalCommand $codex ($Arguments + '--json')
  if ($result.Code -ne 0) { throw $Failure }
  try { $result.Output | ConvertFrom-Json }
  catch { throw $Failure }
}

function Get-InstalledWorkerPlugin {
  param([string]$Failure)
  (Invoke-CodexJson @('plugin', 'list', '--marketplace', $marketplaceName) $Failure).installed |
    Where-Object { $_.pluginId -eq $pluginId -and $_.installed -eq $true }
}

function Set-WorkerPluginDisabled {
  param([string]$Failure)
  # Codex CLI has no persistent plugin-disable command. Use its versioned user config writer.
  $configWriter = @'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
const [codex, rpcModule, pluginId] = process.argv.slice(1)
const { CodexRpc } = await import(pathToFileURL(rpcModule))
const rpc = new CodexRpc(spawn(codex, ['app-server'], { windowsHide: true }), {
  timeoutMs: 5000, maxLineBytes: 1048576, receive() {}, disconnect() {},
})
try {
  await rpc.request('initialize', { clientInfo: { name: 'agent-hub-installer', version: '1' } })
  await rpc.send({ method: 'initialized' })
  const result = await rpc.request('config/value/write', {
    keyPath: 'plugins.' + pluginId + '.enabled', value: false, mergeStrategy: 'replace',
  })
  if (!['ok', 'okOverridden'].includes(result?.status)) process.exitCode = 1
} finally { rpc.stop() }
'@
  $rpcModule = Join-Path $packageDir 'src\adapters\desktop\codex-rpc.js'
  $result = Invoke-LocalCommand $node @('--input-type=module', '-e', $configWriter, $codex, $rpcModule, $pluginId)
  if ($result.Code -ne 0) { throw $Failure }
}

function Write-JsonFile {
  param([string]$Path, $Value)
  [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 20), $utf8)
}

function Get-PackageHash {
  param([string]$Path)
  $sha256 = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($Path)
  try { return ([BitConverter]::ToString($sha256.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
  finally { $stream.Dispose(); $sha256.Dispose() }
}

function Install-ManagementShortcut {
  $launcherPath = Join-Path $InstallRoot 'open-management.ps1'
  $launcher = @(
    ('$env:AGENT_HUB_CODEX_BIN = ' + "'" + $codex.Replace("'", "''") + "'")
    ("& '" + $node.Replace("'", "''") + "' '" + $companion.Replace("'", "''") + "' open codex")
    'exit $LASTEXITCODE'
  )
  if ($env:CODEX_HOME) {
    $launcher = @('$env:CODEX_HOME = ' + "'" + $env:CODEX_HOME.Replace("'", "''") + "'") + $launcher
  }
  $launcherStage = Join-Path $stage 'open-management.ps1'
  [IO.File]::WriteAllLines($launcherStage, [string[]]$launcher, [Text.Encoding]::UTF8)
  if (Test-Path -LiteralPath $launcherPath -PathType Leaf) { [IO.File]::Replace($launcherStage, $launcherPath, [NullString]::Value) }
  else { [IO.File]::Move($launcherStage, $launcherPath) }

  $programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
  [IO.Directory]::CreateDirectory($programs) | Out-Null
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut((Join-Path $programs 'Agent Hub 管理（Codex）.lnk'))
  $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $shortcut.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcherPath + '"'
  $shortcut.WorkingDirectory = $InstallRoot
  $shortcut.Save()
}

function Set-PluginLaunchers {
  param([string]$PluginDir)
  $launchEnv = [ordered]@{
    AGENT_HUB_NODE_BIN = $node
    AGENT_HUB_COMPANION = $companion
    AGENT_HUB_CODEX_BIN = $codex
  }
  if ($env:CODEX_HOME) { $launchEnv.CODEX_HOME = [IO.Path]::GetFullPath($env:CODEX_HOME) }
  # Codex accepts an executable name for plugin MCP servers. The wrapper resolves the chosen Node without inheriting PATH.
  $wrapper = '@"%AGENT_HUB_NODE_BIN%" "%~dp0launch.cjs" mcp codex'
  [IO.File]::WriteAllText((Join-Path $PluginDir 'launch-mcp.cmd'), ($wrapper + "`r`n"), $utf8)
  # Codex can merge the native and shared plugin manifests under the same MCP server name.
  foreach ($name in @('.mcp.json', 'mcp.json')) {
    $manifestPath = Join-Path $PluginDir $name
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { continue }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $server = $manifest.mcpServers.'agent-hub'
    $server.command = 'cmd.exe'
    $server.args = @('/d', '/v:off', '/c', '.\launch-mcp.cmd')
    $server.PSObject.Properties.Remove('env_vars')
    $server | Add-Member -NotePropertyName env -NotePropertyValue $launchEnv -Force
    Write-JsonFile $manifestPath $manifest
  }

  $hookPath = Join-Path $PluginDir 'hooks\hooks.json'
  if (Test-Path -LiteralPath $hookPath -PathType Leaf) {
    $hooks = Get-Content -LiteralPath $hookPath -Raw | ConvertFrom-Json
    # A command hook runs through a shell. The encoded PowerShell command keeps executable and
    # plugin paths literal even for a Windows account with spaces or shell metacharacters.
    $hookLoader = "const join = require('node:path').join; const root = process.env.PLUGIN_ROOT; const launcher = join(root, 'launch.cjs'); Object.assign(process.env, require(join(root, '.mcp.json')).mcpServers['agent-hub'].env); process.argv.splice(1, 0, launcher); require(launcher)"
    $start = "& '" + $node.Replace("'", "''") + "' -e '" + $hookLoader.Replace("'", "''") + "' start codex; exit `$LASTEXITCODE"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($start))
    $hooks.hooks.SessionStart[0].hooks[0].command = "powershell.exe -NoProfile -NonInteractive -EncodedCommand $encoded"
    Write-JsonFile $hookPath $hooks
  }
}

$node = Find-Node
$codex = Find-NativeCodex
$auth = Invoke-LocalCommand $codex @('login', 'status')
if ($auth.Code -eq 1) {
  throw '[codex-login] Codex 尚未登录。请在目标账户登录，再运行安装。 / Codex is not signed in. Sign in and rerun; checked with codex login status.'
}
if ($auth.Code -ne 0) {
  throw '[codex-login-status] 无法检查 Codex 登录状态。 / Could not check login status with codex login status.'
}

$bundled = Join-Path $sourceRoot 'dsh-agent-hub.tgz'
$offlineBundle = $false
if ($PackagePath) {
  $PackagePath = Find-File $PackagePath
  if (-not $PackagePath) { throw '[package] 指定的安装包不存在。 / The specified package does not exist.' }
} elseif (Test-Path -LiteralPath $bundled -PathType Leaf) {
  $PackagePath = $bundled
  $bundleMarker = Join-Path $sourceRoot 'CODEX-BUNDLE.json'
  if (Test-Path -LiteralPath $bundleMarker -PathType Leaf) {
    $bundle = Get-Content -LiteralPath $bundleMarker -Raw | ConvertFrom-Json
    if ($bundle.format -ne 1 -or $bundle.package -ne 'dsh-agent-hub.tgz' -or
        -not (Test-Path -LiteralPath (Join-Path $sourceRoot 'node_modules\ws\package.json') -PathType Leaf)) {
      throw '[package-content] 请重新解压完整 Codex 安装包。 / Extract the complete Codex release archive again.'
    }
    $offlineBundle = $true
  }
}
if (-not $PackagePath -and -not (Test-Path -LiteralPath (Join-Path $sourceRoot 'package.json') -PathType Leaf)) {
  throw '[package] 请解压完整安装包或使用项目源码。 / Use the complete release archive or a checkout of the source.'
}

$InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
[IO.Directory]::CreateDirectory($InstallRoot) | Out-Null
try {
  $lock = [IO.File]::Open((Join-Path $InstallRoot 'install.lock'), 'OpenOrCreate', 'Write', 'None')
} catch [IO.IOException] {
  throw '[install-lock] 另一个安装进程正在使用此目录。 / The installation directory is in use.'
}
$stage = Join-Path $InstallRoot ('.setup-' + [guid]::NewGuid().ToString('N'))
$marketplace = Join-Path $InstallRoot 'marketplace'
$backup = Join-Path $stage 'previous-marketplace'
$previousRoot = $null
$previousPlugin = $null
$marketplaceReplaced = $false
$committed = $false
$changeRegistration = $false
$pluginAddAttempted = $false
$fromOldSource = $false
$pushed = $false
$previousIgnoreScripts = $env:npm_config_ignore_scripts
$previousCodexHome = $env:CODEX_HOME
try {
  if ($env:CODEX_HOME) { $env:CODEX_HOME = [IO.Path]::GetFullPath($env:CODEX_HOME) }
  $env:npm_config_ignore_scripts = 'true'
  [IO.Directory]::CreateDirectory($stage) | Out-Null
  if (-not $PackagePath) {
    $source = Get-Content -LiteralPath (Join-Path $sourceRoot 'package.json') -Raw | ConvertFrom-Json
    if ($source.name -ne 'dsh-agent-hub') { throw '[package] 找不到 Agent Hub 源码。 / Agent Hub source is missing.' }
    Push-Location -LiteralPath $sourceRoot
    try {
      $packed = Invoke-PackageManager @('pack', '--pack-destination', $stage)
    } finally { Pop-Location }
    $PackagePath = Find-File (Join-Path $stage ("dsh-agent-hub-" + $source.version + '.tgz'))
    if ($packed.Code -ne 0 -or -not $PackagePath) {
      throw '[package-build] 无法从源码构建安装包。 / Failed to pack the source with npm or pnpm.'
    }
  }

  Push-Location -LiteralPath $InstallRoot
  $pushed = $true
  $registrationError = '[codex-marketplace] 无法读取或注册 Codex 插件市场。请更新 Codex CLI 后重试。 / Could not read or register the Codex marketplace. Update Codex CLI and retry.'
  $previousRoot = (Invoke-CodexJson @('plugin', 'marketplace', 'list') $registrationError).marketplaces |
    Where-Object { $_.name -eq $marketplaceName } | Select-Object -First 1 -ExpandProperty root
  $fromOldSource = $previousRoot -and $previousRoot -ne $marketplace
  $activationError = '[codex-plugin] Codex 未能启用 Agent Hub 插件。 / Codex could not enable the Agent Hub plugin.'
  $previousPlugin = Get-InstalledWorkerPlugin $activationError

  # Keep package-manager links in place and retain prior releases for any running owner.
  $hash = Get-PackageHash $PackagePath
  $prefix = Join-Path $InstallRoot "releases\$hash"
  $packageDir = Join-Path $prefix 'node_modules\dsh-agent-hub'
  $companion = Join-Path $packageDir 'bin\agent-hub-companion.js'
  $ready = Join-Path $prefix '.ready'
  if (-not (Test-Path -LiteralPath $ready -PathType Leaf) -or -not (Test-Path -LiteralPath $companion -PathType Leaf)) {
    if ($offlineBundle) {
      $dependencies = Join-Path $packageDir 'node_modules'
      [IO.Directory]::CreateDirectory($dependencies) | Out-Null
      foreach ($item in @('package.json', 'cordis.patch.yml', 'src', 'bin', 'assets', 'plugins')) {
        Copy-Item -LiteralPath (Join-Path $sourceRoot $item) -Destination $packageDir -Recurse -Force
      }
      Copy-Item -LiteralPath (Join-Path $sourceRoot 'node_modules\ws') -Destination $dependencies -Recurse -Force
    } else {
      $packageManager = Find-PackageManager
      [IO.Directory]::CreateDirectory($prefix) | Out-Null
      if ((Split-Path -Leaf $packageManager) -like 'pnpm.*') {
        $privateManifest = Join-Path $prefix 'package.json'
        if (-not (Test-Path -LiteralPath $privateManifest -PathType Leaf)) {
          Write-JsonFile $privateManifest @{ name = 'agent-hub-companion-install'; private = $true }
        }
        $installed = Invoke-PackageManager @('--dir', $prefix, 'add', '--ignore-scripts', '--reporter=append-only', $PackagePath)
      } else {
        $installed = Invoke-PackageManager @('install', '--prefix', $prefix, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', $PackagePath)
      }
      if ($installed.Code -ne 0) {
        throw '[package-install] 无法安装 Agent Hub 或其依赖。 / Failed to install Agent Hub or its dependencies.'
      }
    }
  }
  $packageManifest = Join-Path $packageDir 'package.json'
  $plugins = Join-Path $packageDir 'plugins'
  $marketManifest = Join-Path $plugins '.agents\plugins\marketplace.json'
  $contentError = '[package-content] 安装包缺少 Agent Hub Codex 插件。 / The package is missing the Agent Hub Codex plugin.'
  foreach ($file in @($packageManifest, $companion, $marketManifest)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw $contentError }
  }
  $package = Get-Content -LiteralPath $packageManifest -Raw | ConvertFrom-Json
  if ($package.name -ne 'dsh-agent-hub') { throw $contentError }
  [IO.File]::WriteAllText($ready, $package.version, $utf8)

  $next = Join-Path $stage 'marketplace'
  [IO.Directory]::CreateDirectory($next) | Out-Null
  foreach ($item in @('.agents', 'codex')) {
    Copy-Item -LiteralPath (Join-Path $plugins $item) -Destination $next -Recurse -Force
  }
  Set-PluginLaunchers (Join-Path $next 'codex')
  if (Test-Path -LiteralPath $marketplace -PathType Container) { [IO.Directory]::Move($marketplace, $backup) }
  [IO.Directory]::Move($next, $marketplace)
  $marketplaceReplaced = $true

  if ($fromOldSource) {
    Invoke-CodexJson @('plugin', 'marketplace', 'remove', $marketplaceName) $registrationError | Out-Null
    $changeRegistration = $true
  }
  if (-not $previousRoot -or $fromOldSource) {
    $changeRegistration = $true
    $registered = Invoke-CodexJson @('plugin', 'marketplace', 'add', $marketplace) $registrationError
    if ($registered.marketplaceName -ne $marketplaceName) { throw $registrationError }
  }
  $pluginAddAttempted = $true
  $added = Invoke-CodexJson @('plugin', 'add', $pluginId) $activationError
  $enabledPlugin = Get-InstalledWorkerPlugin $activationError
  if ($enabledPlugin.enabled -ne $true -or $added.pluginId -ne $pluginId) { throw $activationError }

  $verifyError = '[codex-mcp] Codex 没有加载预期的 Agent Hub MCP 配置。 / Codex did not load the expected Agent Hub MCP configuration.'
  $servers = Invoke-CodexJson @('mcp', 'list') $verifyError
  $server = $servers |
    Where-Object { $_.name -eq 'agent-hub' -and $_.enabled -eq $true }
  if (-not $server -or $server.transport.command -ne 'cmd.exe' -or $server.transport.env.AGENT_HUB_NODE_BIN -ne $node -or
      $server.transport.env.AGENT_HUB_COMPANION -ne $companion -or
      $server.transport.env.AGENT_HUB_CODEX_BIN -ne $codex -or $server.transport.cwd -ne $added.installedPath) {
    throw $verifyError
  }
  Install-ManagementShortcut
  $committed = $true

  $previousCodexBin = $env:AGENT_HUB_CODEX_BIN
  try {
    $env:AGENT_HUB_CODEX_BIN = $codex
    $refreshError = '[companion-activation] 插件已启用，但无法激活管理服务。 / Plugin enabled, but local management could not be activated.'
    $refreshed = Invoke-LocalCommand $node @($companion, 'refresh', 'codex')
    if ($refreshed.Code -ne 0) { throw $refreshError }
    try { $activation = $refreshed.Output | ConvertFrom-Json }
    catch { throw $refreshError }
    if ($activation.activation -notin @('active', 'restart-required')) { throw $refreshError }
    if ($activation.activation -eq 'restart-required') {
      switch ($activation.reason) {
        'runtime-has-active-tasks' {
          Write-Warning '已安装更新。请等正在执行的任务结束或处理完待核查任务，再重新运行安装程序。 / Update installed. Finish or reconcile current work, then rerun the installer.'
        }
        'older-companion-needs-restart' {
          Write-Warning '已安装更新。请在任务完成后注销或重启 Windows 以切换到新版本。 / Update installed. After current work finishes, sign out or restart Windows to activate it.'
        }
        default {
          Write-Warning '已安装更新。暂无法确认新版本已运行，请稍后重试安装程序。 / Update installed. Activation could not be confirmed. Rerun the installer to retry.'
        }
      }
    }
    $mode = if ($NoOpen) { 'status' } else { 'open' }
    $management = Invoke-LocalCommand $node @($companion, $mode, 'codex')
    if ($management.Code -ne 0) {
      throw '[companion-management] 插件已启用，但无法连接本地管理服务。 / Plugin enabled, but local management could not be reached.'
    }
    if ($NoOpen) { Write-Output $management.Output }
  } finally { $env:AGENT_HUB_CODEX_BIN = $previousCodexBin }
} catch {
  if ($committed) { throw }
  $setupFailure = $_
  $rollbackError = '[codex-rollback] 无法完整恢复原来的 Agent Hub 插件状态。 / Could not fully restore the previous Agent Hub plugin state.'
  try {
    if ($marketplaceReplaced) {
      [IO.Directory]::Move($marketplace, (Join-Path $stage 'failed-marketplace'))
    }
    if (Test-Path -LiteralPath $backup -PathType Container) { [IO.Directory]::Move($backup, $marketplace) }
    if ($pluginAddAttempted -and -not $previousPlugin) {
      Invoke-CodexJson @('plugin', 'remove', $pluginId) $rollbackError | Out-Null
    }
    if ($changeRegistration) {
      Invoke-CodexJson @('plugin', 'marketplace', 'remove', $marketplaceName) $rollbackError | Out-Null
      if ($previousRoot) {
        Invoke-CodexJson @('plugin', 'marketplace', 'add', $previousRoot) $rollbackError | Out-Null
      }
    }
    if ($pluginAddAttempted -and $previousPlugin) {
      Invoke-CodexJson @('plugin', 'add', $pluginId) $rollbackError | Out-Null
      if (-not $previousPlugin.enabled) { Set-WorkerPluginDisabled $rollbackError }
      if ((Get-InstalledWorkerPlugin $rollbackError).enabled -ne $previousPlugin.enabled) { throw $rollbackError }
    }
  } catch {
    Write-Warning $rollbackError
  }
  throw $setupFailure
} finally {
  if ($pushed) { Pop-Location }
  $env:npm_config_ignore_scripts = $previousIgnoreScripts
  $env:CODEX_HOME = $previousCodexHome
  $lock.Dispose()
  if (($committed -or -not (Test-Path -LiteralPath $backup)) -and
      (Split-Path -Parent $stage) -eq $InstallRoot -and (Split-Path -Leaf $stage) -like '.setup-*' -and
      (Test-Path -LiteralPath $stage -PathType Container)) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Output "Agent Hub 已启用 / enabled: $pluginId"
if ($activation.installed_build) { Write-Output "已安装构建 / Installed build: $($activation.installed_build)" }
if (-not $NoOpen) { Write-Output '已请求打开本地管理页面。 / Requested opening the local management page.' }
