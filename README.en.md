# Agent Hub for DeepSeek Harness

DSH can run as the WeChat hub or as a worker. Codex and Antigravity have dedicated worker plugins that run tasks in a fixed native conversation. See [desktop worker architecture and installation](docs/DESKTOP-WORKERS.en.md).

[简体中文](README.md) | English

The main Agent dispatches work to a fixed session on the selected device. The Hub saves results durably and sends one WeChat report after the main Agent summarizes them.

```mermaid
flowchart LR
  WX[WeChat] <--> IM[DSH-IM]
  IM <--> MAIN[Main Harness Agent]
  MAIN <--> HUB[Hub]
  HUB <-->|Outbound WSS| WORKER[Worker Harness plugin]
  WORKER <--> SESSION[Persistent Harness Session]
  HUB <-->|WSS| CODEX[Codex worker · fixed Thread]
  HUB <-->|WSS| AGY[Antigravity worker · fixed ACP session]
```

- One Harness plugin with Hub and worker roles; starts and stops with Harness.
- Settings page for pairing codes, device status, communication checks, Session binding and unpairing.
- Serial execution per Session and concurrent execution across devices, with durable receipts and reconnect reconciliation.
- Separate records for result receipt, main-AI summarization and WeChat delivery; results wait durably while the main Session is busy.
- Each worker uses its own models, credentials and permissions.

## Install by role

| Target | Prerequisites | Install |
| --- | --- | --- |
| **DSH Hub** | Harness with bundled Node 24+ and DSH-IM WeChat session sync | Install or update from Harness **Settings → Plugins**, then choose the Hub role and bind WeChat in **Agent Hub devices**. [Hub setup](docs/INSTALL.en.md) |
| **DSH worker** | Harness with bundled Node 24+, Hub URL and pairing code | Install the same DSH plugin, then choose the worker role in **Agent Hub devices**. [DSH worker setup](docs/INSTALL.en.md) |
| **Codex worker** | Node 24+ and a signed-in local Codex | On Windows, extract `agent-hub-codex.zip` and double-click `install-codex.cmd`. The installer verifies the plugin and opens local management. [Codex setup](docs/DESKTOP-WORKERS.en.md) |
| **Antigravity worker** | Node 24+ and `agy` with ACP support | Install the Antigravity plugin and enable its sidecar. [Antigravity setup](docs/DESKTOP-WORKERS.en.md#antigravity-worker) |

For upgrades, check the Hub build and supported worker types, update the Hub first, then update the workers. Existing devices reuse their pairing and fixed sessions. For a new worker, complete preflight, pairing and binding, then send a test task from the Hub console and check the receipt.

## Tasks and notifications

The main Agent lists endpoints with `agent_hub_devices` and dispatches to the selected runtime's fixed session with `agent_hub_dispatch`. Dispatch returns a task ID immediately and rejects offline devices. Use `agent_hub_tasks_search` to find records by keyword, task ID or fixed session, `agent_hub_task` for status and results, and `agent_hub_cancel` to request cancellation.

Results remain in a durable queue until the main Session becomes idle. The plugin requests a summary for the exact task and result revision, saves the main AI’s completed answer, then sends one consolidated WeChat report. It never sends the worker answer first. An unavailable main Session or failed summary leaves the report visible for investigation. Delivery retries reuse the saved summary; ambiguous delivery is not blindly retried. The main Agent can still query `agent_hub_pending_reports` for follow-up.

`completed` means the native turn ended. Evidence determines whether the user's goal was achieved. Results can include the final answer, status, verification summary, exit codes, device-local artifact references, and explicitly requested [task attachments](docs/V2.md#文件传输). Full conversations, reasoning and raw command output stay on the execution device.

## Documentation and development

- [Installation, pairing and unpairing](docs/INSTALL.en.md)
- [Architecture, recovery and privacy](docs/ARCHITECTURE.en.md)
- [Deployment and migration](docs/DEPLOY.en.md)
- [Contributing and DSH conventions](CONTRIBUTING.md) · [Security reports](SECURITY.md)

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run check:public
pnpm test
```

Tests require OpenSSL 1.1.1+. On Windows, Git for Windows' OpenSSL is detected automatically; override it with `AGENT_HUB_OPENSSL`. Optional native and browser smoke tests use isolated profiles without model inference or real WeChat messages. CI runs unit and protocol tests on Windows and Linux; Linux desktop installation is not yet verified.

The plugin name is always `dsh-agent-hub`; the installer archive is `agent-hub-harness.zip`. User-facing releases use **latest**, while internal semantic and protocol versions support package management and compatibility. [MIT licensed](LICENSE). This is an independent community plugin, not an official DeepSeek product.
