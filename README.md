# Agent Hub for DeepSeek Harness

简体中文 | [English](README.en.md)

微信主控与多设备固定会话任务插件。DSH 负责主控，也可以作为从机。Codex 和 Antigravity 分别通过从机插件在绑定的原生会话中执行任务。结果持久保存，经主机 AI 总结后统一推送微信。

```mermaid
flowchart LR
  WX[微信] <--> IM[DSH-IM]
  IM <--> MAIN[主 Harness Agent]
  MAIN <--> HUB[Hub]
  HUB <-->|从机主动连接 WSS| WORKER[从机 Harness 插件]
  WORKER <--> SESSION[固定 Harness Session]
  HUB <-->|WSS| CODEX[Codex 从机 · 固定 Thread]
  HUB <-->|WSS| AGY[Antigravity 从机 · 固定 ACP 会话]
```

- 一个 Harness 插件，提供主机、从机两种角色；随 Harness 开启和退出。
- 设置页面生成配对码、查看设备、检查通信、绑定 Session 和解绑。
- 同一会话串行、不同设备并行；断线后对账，持久回执确认后才停止重传。
- 执行结果、主机 AI 总结和微信投递分别保存；主会话忙碌时持久排队，空闲后总结并推送。
- 从机保留自己的模型、凭据和权限。Codex 和 Antigravity 插件各管理一个固定会话，适用于没有安装 DSH 的从机。[桌面从机架构及安装](docs/DESKTOP-WORKERS.md)

## 按角色安装

| 目标 | 前置条件 | 安装入口 |
| --- | --- | --- |
| **DSH 主机** | DeepSeek Harness 内置 Node 24+，已启用 DSH-IM 微信会话同步 | 在 DSH「设置 → 插件」安装或升级，然后进「Agent Hub 设备」选主机并绑定微信。[主机安装与升级](docs/INSTALL.md) |
| **DSH 从机** | DeepSeek Harness 内置 Node 24+，主机地址和配对码 | 安装同一个 DSH 插件，在「Agent Hub 设备」选从机并配对。[DSH 从机安装](docs/INSTALL.md) |
| **Codex 从机** | Node 24+，已登录的本机 Codex | Windows 解压 `agent-hub-codex.zip`，双击 `install-codex.cmd`。安装器会验证插件并打开本机管理页。[Windows 指南](docs/DESKTOP-WORKERS.md) |
| **Antigravity 从机** | Node 24+，支持 ACP 的 `agy` | 安装 Antigravity 插件并启用 Sidecar。[Antigravity 安装](docs/DESKTOP-WORKERS.md#antigravity-从机) |

升级先核对主机的构建号和 Worker 能力，再更新 DSH 主机，最后更新从机。现有设备继续使用已配对身份和固定会话。首次安装按管理页完成主机检查、配对和会话绑定。在 DSH 主机中点「发送测试任务」核实执行和回执。

## 任务与通知

主 Agent 用 `agent_hub_devices` 查看入口，再用 `agent_hub_dispatch` 向所选运行时的固定会话派发。派发立即返回任务编号，离线设备直接拒绝。用 `agent_hub_tasks_search` 按关键词、任务编号或固定会话查找记录，用 `agent_hub_task` 查状态和结果，用 `agent_hub_cancel` 请求取消。

任务结果到达后，先保存在“待处理任务结果”中。主会话空闲时，插件提交与任务及结果修订号对应的总结请求；只在主机 AI 明确完成后保存总结，并统一推送一次微信，不先发从机原文。总结失败或主会话不可用时保留待处理状态；投递重试复用已保存的总结，发送结果不明时待核查、不自动重发。主 Agent 仍可通过 `agent_hub_pending_reports` 补查结果。

`completed` 表示原生轮次结束，业务目标是否达成仍需核查证据。任务回传最终答复、状态、验证摘要、退出码、产物引用和显式启用的附件。完整对话、思考或原始命令输出留在执行端。

### 传输附件

把要发送的 `notes.md` 放到主机数据目录下的 `attachment-inbox/`，然后从绑定的主会话调用 `agent_hub_dispatch`：

```json
{
  "endpoint_id": "<agent_hub_devices 返回的入口>",
  "prompt": "阅读 notes.md，把摘要保存为 summary.txt 并回传。",
  "attachments": ["notes.md"],
  "return_attachments": true
}
```

从机在执行前会收到本地输入文件路径和本任务的输出目录。用任务编号调用 `agent_hub_task`，在 `task.result.attachments` 查看主机文件路径和 SHA-256。单文件最多 10 MiB，单任务双向合计最多 20 MiB。旧从机继续执行文本任务，并返回 `attachment_status: "unsupported-peer"`。[协议、限制和 API](docs/V2.md#文件传输)

## 文档与开发

- [安装、配对与解绑](docs/INSTALL.md) · [Installation](docs/INSTALL.en.md)
- [架构、恢复与隐私](docs/ARCHITECTURE.md) · [Architecture](docs/ARCHITECTURE.en.md)
- [部署与迁移](docs/DEPLOY.md) · [Deployment](docs/DEPLOY.en.md)
- [Codex、Antigravity 从机](docs/DESKTOP-WORKERS.md) · [Desktop workers](docs/DESKTOP-WORKERS.en.md)
- [开发与 DSH 插件规范](CONTRIBUTING.md) · [安全报告](SECURITY.md)

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run check:public
pnpm test
```

测试需要 OpenSSL 1.1.1+；Windows 可使用 Git for Windows 自带的 OpenSSL，或设置 `AGENT_HUB_OPENSSL`。真实 Harness 和页面检查使用隔离配置，不调用真实模型或微信，详见开发指南。CI 在 Windows 和 Linux 运行单元与协议测试；这不代表已验证 Linux 桌面安装器。

插件名固定为 `dsh-agent-hub`，安装包固定为 `agent-hub-harness.zip`，发布名称统一为“最新版本”。内部语义版本与通信协议版本用于包管理和兼容性。采用 [MIT License](LICENSE)。本项目是第三方插件，不是 DeepSeek 官方产品。
