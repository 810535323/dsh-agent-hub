# Calling Codex through worker Harness

[简体中文](CODEX.md) | English

This guide covers Codex calls made by Harness. See [desktop worker installation](DESKTOP-WORKERS.en.md) to connect Codex directly as a worker.

The target device's Harness plugin coordinates Codex. Upgrade the Hub and worker plugins to use Windows desktop continuation. Existing pairings remain valid.

- When an interactive ChatGPT/Codex desktop window is running in the same Windows login session, the worker resolves the native thread through the local Codex index and continues in the window using UI Automation. This requires PowerShell 7, a visible window, supported Chinese or English controls, and a unique project and thread title in the sidebar. Before sending, the worker verifies the exact thread ID using the default Ctrl+Alt+L Copy chat deep link shortcut, then restores the clipboard. Handle Codex approvals in the desktop app.
- When the desktop app is absent, the existing Harness tools resume the exact thread through Codex CLI. Headless CLI processes do not count as the desktop app. New tasks still use the existing Harness tools.
- A busy thread, inaccessible window, existing draft, ambiguous title or unverifiable log blocks submission. After a click with no matching confirmation, the worker marks the task uncertain and checks for the original turn's result. To interrupt an already submitted turn, stop it in the desktop app.

Run this read-only process/window probe from the plugin directory:

~~~powershell
'{"action":"probe"}' | powershell.exe -NoProfile -NonInteractive -STA -File src/adapters/codex-gui-bridge.ps1
~~~

| Intent | Behavior |
| --- | --- |
| Ordinary Codex request | `single`: independent task in a new saved native conversation |
| Explicit new conversation | `new`: create and save, without `--ephemeral` |
| Find or list sessions | `search`: read-only; never starts a continuation |
| Continue previous or ongoing work | `continue`: search related Hub tasks, then ask worker Harness to discover native sessions |

The main Agent can use `agent_hub_tasks_search` with keywords, endpoint, project, task ID or native Session ID. `agent_hub_dispatch` accepts an optional `codex` object: `mode` (defaults to `auto`), `query`, `project_path`, `task_id`, `session_id`. The Agent should supply it explicitly when conversation context refers to Codex, even if the latest sentence omits its name. Explicit modes take precedence over automatic text classification.

An existing running task returns `wait`; pending approval/input returns `interaction_required`; uncertain execution returns `needs_reconciliation`. None starts a duplicate task or interrupts the original turn. A status-only question should query the existing task.

Discovery returns only native session ID, title, absolute project directory, update time, live state and match reason. A continuation is created atomically only for a unique, matching, verified-idle session. The worker must recheck before explicit-ID resume. It must not use `--last` or silently create another conversation after resume fails. Multiple candidates require user selection. Missing matches, unknown state, missing capabilities, changed bindings and offline devices stop continuation with an explanation. Completed task references supply saved identity and project context but still require fresh discovery.

`agent_hub_task` exposes `codex_resolution` and `followup_task`. Successful discovery is an internal step, not completion of the user request, and produces no separate WeChat report. The final execution result is summarized by the main AI and delivered once. Cancelling the original search ID cancels its follow-up; late results cannot restart a cancelled search.

Native session metadata is stored for later lookup when available. Missing recoverable IDs are marked `codex_tracking=unavailable`. The desktop bridge checks the task marker and new turn in the selected thread log, then returns the final reply and session metadata.
