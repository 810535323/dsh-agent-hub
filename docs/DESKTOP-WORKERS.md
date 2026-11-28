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

## 安装和配对

1. 升级 DSH 主插件。在「设置 → Agent Hub 设备」生成一次性配对码。DSH 从机仍使用原有安装流程。
2. 在 Codex 或 Antigravity 从机安装 Node.js 24 或更新版本，并在该机登录相应 CLI。在本仓库根目录运行 `npm install -g .` 安装本机 Worker。也可以全局安装 `pnpm pack` 生成的包。
3. 注册对应的应用插件和管理入口。命令中的插件目录来自本仓库：

   ~~~powershell
   # Codex
   codex plugin marketplace add ./plugins
   codex plugin add agent-hub-worker@agent-hub-local

   # Antigravity
   agy plugin install ./plugins/antigravity
   ~~~

4. 从应用打开 Agent Hub 管理入口。也可以直接执行 `agent-hub-companion open codex` 或 `agent-hub-companion open antigravity` 打开本机管理页。
5. 输入 Hub 地址、配对码、设备名和本机工作目录。有私有 CA 时粘贴公开 CA 证书。配对后执行「检查连接」。
6. 在管理页点「新建专用会话」，或输入可验证的已有 ID 并保存。DSH 主机显示设备在线且入口就绪后，才派发任务。

本机管理页提供配对、联网状态、固定会话绑定和解绑。支持 MCP Apps 的客户端可从内嵌状态页打开完整管理页。管理页关闭后 Worker 继续运行。Codex 加载插件 MCP 服务时启动 Worker。也可以在 Codex 提示时信任插件的 `SessionStart` hook，让它在打开或恢复会话时启动 Worker。Antigravity 桌面端支持通过 Sidecar 启动 Worker。在 `~/.gemini/config/config.json` 中合并以下条目，再重启 Antigravity：

~~~json
{
  "sidecars": {
    "agent-hub-worker/worker": { "enabled": true }
  }
}
~~~

对于常驻机器，可让操作系统的用户服务运行 `agent-hub-companion serve codex` 或 `agent-hub-companion serve antigravity`。每种运行时有独立的 `~/.dsh/agent-hub-desktop/<runtime>/` 数据目录。CLI 无法从应用启动环境找到时，可设置 `AGENT_HUB_CODEX_BIN` 或 `AGENT_HUB_ANTIGRAVITY_BIN` 为对应可执行文件的绝对路径。

Codex 已在其他进程打开的会话可能报告写锁冲突，通常应绑定专用 Thread。Windows 上若 PATH 只包含 npm 的 `codex.cmd`，请将 `AGENT_HUB_CODEX_BIN` 指向本机原生 `codex.exe`。Antigravity 会话须能通过本机 ACP 列出并恢复。两种从机都由本机运行时执行权限策略，Hub 仅转发该轮明确支持的审批。

官方参考：[Codex App Server](https://learn.chatgpt.com/docs/app-server)、[Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)、[Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/)、[Sidecars](https://antigravity.google/docs/sidecars/)。

## 实施与验收

1. 为新运行时扩展配对与派发，验证旧凭据不能冒充新从机。
2. 实现两个运行时适配器，验证创建、恢复、两轮连续执行和中断处理。
3. 实现共享管理入口及两种插件包，验证配对、会话绑定、断线重连和结果回传。
4. 跑协议与旧 Harness 回归测试，检查打包内容与公开仓库，再发布。
