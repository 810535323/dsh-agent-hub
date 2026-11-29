# 安装与设备管理

[English](INSTALL.en.md)

公开包不预置主机地址或证书。从机主动建立 WSS，无需开放入站端口。主机所有者提供 HTTPS 地址、一次性配对码，以及使用私有 CA 时的公开 CA 证书。

## 在桌面端安装或升级

1. 在 DeepSeek Harness 打开「设置 → 插件」。在添加插件的包地址中填写 `github:810535323/dsh-agent-hub`，也可以使用安装包里的 `dsh-agent-hub.tgz`。如果安装源为本地文件，先放到固定目录，再填 `file:` 加绝对路径。
2. 已安装时在同一页面更新 `dsh-agent-hub`，并按应用提示重新加载或重启。更新本地包时选用新的包路径，以便桌面端区分构建。
3. 打开「设置 → Agent Hub 设备」。首次安装选择主机或从机。升级后核对原角色和主机会话，再检查主机卡片上的构建号和支持的 Worker 类型。

DSH `0.2.2-rc.5` 的 `desktop` profile 由 Electron 管理。安装到桌面应用时优先用上面的界面。Windows 实测该版本的**应用内置 CLI**可在应用完全退出后操作已初始化的桌面 profile；独立 npm CLI 遇到 Electron profile 错误时用桌面应用。`0.2.1-rc.2` 已验证内置 CLI 的安装路径，其他版本可先用 `-CheckOnly` 确认。 [DeepSeek Harness 桌面文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.zh.md)

首次设置主机时填写对外 HTTPS 地址所对应的监听和证书，绑定 DSH-IM 微信会话同步目标。使用私有 CA 时，在 TLS 设置中填写公开 CA 文件路径并保存，随后点「导出公开 CA 证书」分发给从机。公网公信证书可直接使用系统信任链。

## Windows 离线安装器

解压 `agent-hub-harness.zip`。先启动一次 Harness 初始化桌面配置，再完全退出应用，可先运行只读检查，再执行安装或升级。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-harness.ps1 -HarnessPath 'C:\DSH\DeepSeek Harness.exe' -CheckOnly
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-harness.ps1 -HarnessPath 'C:\DSH\DeepSeek Harness.exe'
```

安装器使用 Harness 自带的 Node 和原生插件管理器，要求 Node 24+。已有主机会保留主机角色。新安装默认从机；确实要改角色时可显式指定 `-Role hub` 或 `-Role harness`。插件的本机会话接口不兼容时，页面明确报告启动错误。

打开“设置 → Agent Hub 设备”，或插件详情“打开设备控制台”。主机先选择微信同步目标与对应主 Session，再生成五分钟一次性配对码。从机填写主机地址、配对码、设备名和工作目录，点击“绑定并自动连接”，检查通信及固定 Session 就绪。也可以选已有 Session 绑定。主机可查看设备状态并解绑；从机可解绑主机。收到主机撤销回执后才移除本地绑定，旧 Session、任务和回执保留。

插件随 Harness 开启自动启动并恢复连接，随 Harness 退出停止。无需独立后台服务或登录启动脚本。首次开启软件后才能接收任务。

主机页面的“待处理任务结果”显示等待总结、总结中、总结失败待核查及微信投递状态。结果先落盘；主会话忙碌时排队，空闲后由主机 AI 总结，插件只推送总结，不先发从机原文。总结与投递分别持久保存；投递重试不重复总结，发送结果不明时不盲目重发。主 Agent 可用 `agent_hub_pending_reports` 补查。仅升级主机即可启用此行为，从机协议未变，无需重新配对。

需要 Codex 或 Antigravity 时，在对应机器安装并配对各自的从机插件，绑定固定会话。让主 Agent 从设备列表选择对应运行时，直接派发。见[桌面从机安装指南](DESKTOP-WORKERS.md)。

界面优先。需要命令行协助时，可用 Node 24+ 运行 `node bin/agent-hub.js doctor|check|status|unpair`。配对命令为 `node bin/agent-hub.js pair --hub https://IP:9443 --code CODE --cwd PROJECT`；更换绑定需要 `--replace`，通过当前插件安全停止并恢复。未结束或待核查任务会阻止替换。没有独立 `start` 或新增登录启动功能。

所有新安装使用稳定名称和目录。现有 Harness 安装原地复用账本与凭据。旧独立 Codex Worker 的设备凭据不能用于当前插件。使用新的 Codex 从机插件重新配对，再通过正常解绑流程清理旧设备。
