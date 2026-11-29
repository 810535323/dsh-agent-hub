# Codex 和 Antigravity 从机架构

简体中文 | [English](DESKTOP-WORKERS.en.md)

DSH 提供微信主控和 Harness 从机。Codex 和 Antigravity 安装各自的从机插件，通过同一套 Hub 协议接入。已有 Harness 配对、账本和固定会话沿用原路径。

~~~mermaid
flowchart LR
    WX[微信] <--> DSH[DSH 主会话]
    DSH <--> HUB[Agent Hub 和 SQLite]
    HUB <-->|WSS| H[Harness 从机]
    HUB <-->|WSS| C[Codex 从机]
    HUB <-->|WSS| A[Antigravity 从机]
    CU[Codex 插件管理入口] --> C
    AU[Antigravity MCP App] --> A
    C --> CS[Codex App Server]
    A --> AS[Antigravity ACP]
~~~

## 模块和边界

| 目录 | 职责 |
| --- | --- |
| `src/hub.js`、`src/worker.js` | 配对身份、任务状态、附件和回执。由配对时保存的运行时确定执行入口 |
| `src/desktop/` | 从机进程生命周期、本机管理接口、MCP 管理工具和 Web 管理页 |
| `src/adapters/desktop/` | 每个平台的本机进程协议、会话和完成事件 |
| `plugins/` | Codex 插件和 Antigravity MCP App/Sidecar 安装入口 |

新从机分别存储配对凭据、设备 ID 和会话账本。使用专用配对标记授权 Codex 或 Antigravity，旧版独立 Codex 凭据不能直接启用新入口。DSH 旧版 WSS 帧和附件协商保持兼容。

Worker 处理配对和任务收发，管理页提供状态、连接检查及固定会话绑定。管理操作经过本机鉴权。已绑定会话按原生 ID 和本地项目目录核对。新建专用会话是显式操作。单个会话串行执行，已有任务时不可切换绑定。重连后以任务和运行尝试编号对账；在提交结果未知的情况下保留待核查状态。

Codex 使用本机 App Server 发起并跟踪轮次；Antigravity 使用本机 ACP 接口。Agent Hub 从机只回传最终结果和显式附件，模型配置和登录凭据留在本机。管理页支持查看绑定的原生编号；运行时接受的既有会话才可绑定。并发写锁和本地审批由各运行时执行。

## Windows Codex 从机

1. 到 DSH 主机的「设置 → Agent Hub 设备」检查构建标识和 Worker 类型。主机须明确列出 Codex 能力；旧主机即使 `/health` 返回 200，也可能尚需[升级主机插件](INSTALL.md)。私有 CA 在主机端导出公开 PEM；使用公信证书时直接使用系统信任链。
2. 确认本机 Node.js 24 或更新版本，先在 Codex 登录。解压整个 `agent-hub-codex.zip`，双击 `install-codex.cmd`。包内已包含 Worker 依赖。安装器检查本机原生 `codex.exe` 和登录状态，注册市场、验证插件启用并打开本机管理页。
3. 首次安装时，在管理页填主机地址。使用私有 CA 时从文件导入，再看兼容性检查。它分别报告证书、网络、协议或 Worker 能力问题，并显示主机实际构建。检查通过后，再到主机生成一次性配对码。
4. 选择已有 Codex 会话可自动带入工作目录，也可以指定项目目录创建专用会话。配对后查看插件、设备连接、会话就绪等状态，以及会话名、ID 和目录。若已有会话被其他进程持有写锁，结束那里的操作后再尝试绑定。新建的空会话可能要等第一条任务完成才出现在 Codex 侧栏。
5. 在 DSH 主机选择该入口并点击「发送测试任务」，核对任务编号、目标会话、执行结果和持久化回执。

升级时重复运行同一个安装入口。已有配对和固定会话会继续使用。Worker 正在执行任务时会推迟切换，待空闲后重跑安装入口。首次从不支持安全重启的旧 Companion 升级时，安装器会提示延后激活，待当前任务结束后注销或重启 Windows，再从开始菜单打开管理页。

高级用法可运行 `scripts/install-codex.ps1`，用 `-NodePath` 或 `-CodexPath` 指定可执行文件，用 `-NoOpen` 跳过打开浏览器。`-PackagePath` 用于指定其他安装包。每种运行时有独立的 `~/.dsh/agent-hub-desktop/<runtime>/` 数据目录。

### 在 Codex 中查看

在 Codex 插件列表查找 **Agent Hub Worker**。支持插件设置引导的客户端可从详情使用「设置」，支持 MCP Apps 的客户端可在会话中显示状态卡。点击卡上的「打开本机管理页」进入完整控制台。Windows 上也可直接从开始菜单搜索 **Agent Hub 管理（Codex）**。插件详情中没有独立控制页面时，用这个入口即可。

Codex 加载 MCP 服务时会启动 Worker。也可在 Codex 提示时信任 `SessionStart` hook，在打开或恢复会话时启动。 [OpenAI 插件设置引导](https://developers.openai.com/plugins/build/plugins) · [MCP 应用界面](https://developers.openai.com/plugins/build/chatgpt-ui)

## Antigravity 从机

在已登录并支持 ACP 的 `agy` 和 Node.js 24+ 环境，从仓库根目录安装并注册插件。

~~~powershell
npm install -g .
agy plugin install ./plugins/antigravity
agent-hub-companion open antigravity
~~~

在管理页检查主机、配对并绑定工作目录下可通过 ACP 恢复的会话。Antigravity 桌面端可通过 Sidecar 启动 Worker。在 `~/.gemini/config/config.json` 中合并以下条目，再重启 Antigravity。

~~~json
{
  "sidecars": {
    "agent-hub-worker/worker": { "enabled": true }
  }
}
~~~

## 手动安装 Codex

~~~powershell
npm install -g .
codex plugin marketplace add ./plugins
codex plugin add agent-hub-worker@agent-hub-local
agent-hub-companion open codex
~~~

常驻机器可用操作系统用户服务运行 `agent-hub-companion serve codex` 或 `agent-hub-companion serve antigravity`。若应用启动环境找不到 CLI，可用 `AGENT_HUB_CODEX_BIN` 或 `AGENT_HUB_ANTIGRAVITY_BIN` 指定原生可执行文件。两种从机都由本机运行时执行权限策略。

官方参考：[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)、[Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/)、[Sidecars](https://antigravity.google/docs/sidecars/)。

## 实施与验收

1. 为新运行时扩展配对与派发，验证旧凭据不能冒充新从机。
2. 实现两个运行时适配器，验证创建、恢复、两轮连续执行和中断处理。
3. 实现共享管理入口及两种插件包，验证配对、会话绑定、断线重连和结果回传。
4. 跑协议与旧 Harness 回归测试，检查打包内容与公开仓库，再发布。
