# 通过从机 Harness 调用 Codex

简体中文 | [English](CODEX.en.md)

本文只适用于由 Harness 调用本机 Codex 的场景。直接把 Codex 装成从机，请看[桌面从机安装](DESKTOP-WORKERS.md)。

目标设备的 Harness 插件负责调度 Codex。启用 Windows 桌面续写需要同步升级主机和从机插件，原有配对继续有效。

- Windows 上同一登录会话内有可用的 ChatGPT/Codex 桌面窗口时，从机用本机 Codex 索引找会话，再用 UI Automation 续写。需要 PowerShell 7、可见窗口、受支持的中英文控件，以及左栏中唯一匹配的项目和会话标题。发送前使用默认的 Ctrl+Alt+L 快捷键复制会话链接，核对精确的原生编号，然后恢复剪贴板。Codex 审批在桌面端处理。
- 桌面端未运行时，续写交给原有 Harness 本地工具，通过 Codex CLI 按会话编号恢复。无窗口的普通 CLI 进程不算桌面端。新任务继续走原有 Harness 工具。
- 会话忙碌、窗口不可用、存在草稿、标题不唯一或无法验证日志时，任务停下并报告原因。点击后如果尚无确切回执，状态为待核查，插件继续读取该轮结果。需要中断已经发送的轮次时，在 Codex 桌面手动停止。

本机探测可从插件根目录执行。它只检查进程和窗口：

~~~powershell
'{"action":"probe"}' | powershell.exe -NoProfile -NonInteractive -STA -File src/adapters/codex-gui-bridge.ps1
~~~

| 用户意图 | 选择与行为 |
| --- | --- |
| 普通 Codex 任务 | `single`：独立任务，新建并保存原生对话，不复用最近会话 |
| 明确新建对话 | `new`：新建并保存，不使用 `--ephemeral` |
| 查找、列出历史会话 | `search`：只读检索，不执行续写 |
| 继续之前、已有或正在执行的任务 | `continue`：先查相关 Hub 任务，再由从机检索本地原生会话 |

主 Agent 可用 `agent_hub_tasks_search` 按关键词、设备、项目、任务编号或原生 Session ID 查询相关任务；`agent_hub_dispatch` 的可选 `codex` 参数提供 `mode`（默认 `auto`）、`query`、`project_path`、`task_id` 和 `session_id`。上下文指向 Codex 时，即使新一句没有写 Codex，主 Agent 也应显式提供该参数。明确指定模式优先于自动文本分类。

例如通过微信说：

- “让开发机用 Codex 修复 alpha 项目的测试。” → 独立保存的新任务。
- “继续开发机之前 alpha 项目的 Codex 任务，补上导出功能。” → 先查相关任务及原生会话，再决定续写。
- “看看刚才那个 Codex 任务还在执行吗？” → 主 Agent 查询已有任务，不重复启动。
- “列出开发机之前的 Codex 会话。” → 只读检索，不能据此自动续写。

相关任务正在执行时返回 `wait`；等待审批或输入时返回 `interaction_required`；执行状态不确定时返回 `needs_reconciliation`。此时不创建重复执行任务，也不打断已有轮次。

续写检索只返回真实会话编号、标题、项目绝对目录、更新时间、原生运行状态和匹配原因。只有唯一匹配、目录相符且确认空闲，主机才原子地创建关联续写任务。从机执行前还需再次确认空闲，并按明确编号恢复；不能用 `--last`，恢复失败不能静默新建。多个候选请用户选择；无匹配、状态未知、能力缺失、绑定变更或设备离线时停止并说明原因。引用已完成任务可带回原会话和项目线索，仍需重新检索核对。

`agent_hub_task` 返回检索任务的 `codex_resolution` 和 `followup_task`。检索完成不代表用户目标完成；成功检索属于内部阶段，不单独推送微信。最终执行结果仍先由主机 AI 总结，再统一投递一次。原检索编号可以取消关联后续任务；已取消的检索即使晚到结果也不会再触发续写。

本地工具提供原生编号时保存任务与会话元数据，以便后续查找。工具不提供编号时标记 `codex_tracking=unavailable`。桌面联动从选定会话日志核对本任务标记和新轮次，只回传最终答复和会话元数据。
