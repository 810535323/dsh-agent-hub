import { readFileSync, writeFileSync, copyFileSync, cpSync, mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
const hash = body => createHash('sha256').update(body).digest('hex')

function stagePackage(root, out, runtime) {
  const stage = mkdtempSync(join(root, '.work/' + runtime + '-release-'))
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  for (const file of [...manifest.files, 'package.json']) cpSync(join(root, file), join(stage, file), { recursive: true })
  mkdirSync(join(stage, 'scripts'))
  copyFileSync(join(root, 'scripts/install-' + runtime + '.ps1'), join(stage, 'scripts/install-' + runtime + '.ps1'))
  mkdirSync(join(stage, 'node_modules')); cpSync(realpathSync(join(root, 'node_modules/ws')), join(stage, 'node_modules/ws'), { recursive: true })
  copyFileSync(join(out, 'dsh-agent-hub.tgz'), join(stage, 'dsh-agent-hub.tgz'))
  return stage
}

function archive(stage, out, name) {
  const zip = join(out, name)
  const packaged = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Compress-Archive -Path (Join-Path $env:AGENT_HUB_STAGE "*") -DestinationPath $env:AGENT_HUB_ZIP -Force'], { env: { ...process.env, AGENT_HUB_STAGE: stage, AGENT_HUB_ZIP: zip }, windowsHide: true, encoding: 'utf8' })
  if (packaged.status !== 0) throw Error(name + ' packaging failed: ' + packaged.stderr)
  const checksum = hash(readFileSync(zip))
  writeFileSync(zip + '.sha256', checksum + '  ' + name + '\n')
  console.log(JSON.stringify({ channel: 'latest', zip, sha256: checksum }))
  return checksum
}

export function packageInstallers(root, out) {
  const harness = 'agent-hub-harness.zip'
  const codex = 'agent-hub-codex.zip'
  const checksum = archive(stagePackage(root, out, 'harness'), out, harness)
  const stage = stagePackage(root, out, 'codex')
  copyFileSync(join(root, 'scripts/install-codex.cmd'), join(stage, 'install-codex.cmd'))
  writeFileSync(join(stage, 'CODEX-BUNDLE.json'), JSON.stringify({ format: 1, package: 'dsh-agent-hub.tgz' }))
  const codexChecksum = archive(stage, out, codex)
  const text = `请在当前机器安装或升级 Agent Hub 最新版本，只安装 DeepSeek Harness 插件。

安装包：${harness}
SHA-256：${checksum}
公开安装包不预置运营主机。主机地址、一次性配对码和私有 CA 的公开证书由主机所有者提供。

1. 验证 ZIP 摘要，解压到固定目录。未收到文件时向我索取，不要猜测下载地址。
2. 打开 DeepSeek Harness 的“设置 → 插件”，添加固定目录中的 dsh-agent-hub.tgz。使用内置 CLI 的 Windows 安装可先完全退出 Harness，再运行 powershell -NoProfile -ExecutionPolicy Bypass -File .\\scripts\\install-harness.ps1 -HarnessPath 本机Harness.exe路径。安装器保留主机角色、微信绑定、设备凭据和 Session。
3. 从机打开“设置 → Agent Hub 设备”，填写主机地址、配对码、设备名称和项目目录，点击“绑定并自动连接”。私有 CA 需填写其公开证书的本机路径并向主机所有者核对指纹。只升级时不要重新配对。
4. 检查通信和固定 Harness Session 就绪。后续任务和重启复用该会话。随 Harness 开启自动连接，退出 Harness 后停止。
5. 使用 Codex 或 Antigravity 时，按 docs/DESKTOP-WORKERS.md 安装对应的从机插件，配对并绑定固定会话，再由主机选择对应入口直接派发。
6. 保留模型、会话、工具、凭据和旧执行账本。安装后报告角色、连接和 Session 状态。解绑在同一页面操作。

English guide: README.en.md and docs/INSTALL.en.md.
`
  writeFileSync(join(out, 'INSTALL-HARNESS.txt'), text)
  writeFileSync(join(out, 'INSTALL-CODEX.txt'), `Windows Codex Worker\n\n安装包：${codex}\nSHA-256：${codexChecksum}\n\n登录本机 Codex，确认可用 Node.js 24 或以上。解压整个安装包，双击 install-codex.cmd。安装后从开始菜单打开“Agent Hub 管理（Codex）”。先检查主机能力和证书，再配对并选择固定会话。升级沿用原配对与绑定。\n\n中文和 English: docs/DESKTOP-WORKERS.md / docs/DESKTOP-WORKERS.en.md\n`)
  const files = [harness, harness + '.sha256', codex, codex + '.sha256', 'dsh-agent-hub.tgz', 'dsh-agent-hub.tgz.sha256', 'INSTALL-HARNESS.txt', 'INSTALL-CODEX.txt']
  writeFileSync(join(out, 'release-index.json'), JSON.stringify({ channel: 'latest', version: 'latest', files: files.map(name => {
    const body = readFileSync(join(out, name))
    return { name, size: body.length, sha256: hash(body) }
  }) }, null, 2))
}
