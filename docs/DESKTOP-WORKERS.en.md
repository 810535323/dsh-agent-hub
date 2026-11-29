# Codex and Antigravity workers

[简体中文](DESKTOP-WORKERS.md) | English

DeepSeek Harness can be the WeChat hub or a worker. Codex and Antigravity are worker-only plugins. Each directly enrolled worker has its own credential, local ledger, working directory, and one verified native session. Existing Harness pairings and sessions continue using the original paths.

Each worker connects to the Hub over the existing outbound WSS protocol. The Hub pins the runtime at enrollment and checks it at connection and dispatch. Paired workers go online before accepting tasks. A worker advertises a ready endpoint once its local adapter confirms the saved session.

The desktop management layer handles local pairing, connection checks, session binding, and unpairing. It shares the durable Worker with Harness. The Codex adapter manages a local App Server thread and the Antigravity adapter manages an ACP session through the local CLI. Accounts, credentials, sandbox settings and project permissions stay on the worker.

Each worker executes serially in its fixed native session. A rebind requires idle state. A worker restart recovers a durably recorded result when possible. When the evidence cannot prove whether a turn ran or finished, the task remains pending reconciliation and blocks additional runs in that session.

## Windows Codex worker

1. In the DSH Hub, open **Settings → Agent Hub devices** and check the build and supported worker types. The Hub must advertise Codex support. An older Hub may return HTTP 200 at `/health` and still need a [Hub plugin update](INSTALL.en.md). For a private CA, export its public PEM from the Hub console.
2. Install Node.js 24 or newer and sign in to Codex locally. Extract all of `agent-hub-codex.zip` and double-click `install-codex.cmd`. The archive includes the worker dependency. The installer checks the native `codex.exe` and login status, registers the marketplace, verifies that the plugin is enabled, and opens local management.
3. For first setup, enter the Hub URL. Import the CA file if required. The page shows the verified Hub build or a specific certificate, network, protocol or compatibility error. Generate a one-time pairing code after this check passes.
4. Select an existing Codex session to fill its work directory, or choose a project directory for a new session. Check the installed, paired, connected, and session-ready states, along with the session title, ID and work directory. A thread held by another process can report a writer lock. An empty new session may appear in the Codex sidebar after its first task.
5. Select the endpoint in the DSH Hub and send a test task. Check its ID, target session, result and durable receipt.

To update, run the same installer again. It retains the pairing and fixed session. If a task is active, wait for it to finish and rerun the installer. If the previous Companion predates safe restart, the installer shows that activation is deferred. Sign out or restart Windows after current work finishes, then open management from the Start menu.

For advanced installs, run `scripts/install-codex.ps1`. `-NodePath` and `-CodexPath` select a binary, `-NoOpen` skips opening the browser, and `-PackagePath` selects a separate tarball. Each runtime stores its data under `~/.dsh/agent-hub-desktop/<runtime>/`.

### Find Agent Hub in Codex

Look for **Agent Hub Worker** in the Codex plugin list. Clients with plugin onboarding can choose **Set up**. Clients with MCP Apps support can render the conversation status card and use its **Open local management** button. On Windows, search the Start menu for **Agent Hub 管理（Codex）** to open the full control panel.

Loading the plugin's MCP server starts the worker. Trust the `SessionStart` hook when prompted to also launch it upon opening or resuming a session. [OpenAI plugin onboarding](https://developers.openai.com/plugins/build/plugins) · [MCP Apps UI](https://developers.openai.com/plugins/build/chatgpt-ui)

## Antigravity worker

With Node.js 24+ and a signed-in `agy` that supports ACP, run these commands from the repository root.

~~~powershell
npm install -g .
agy plugin install ./plugins/antigravity
agent-hub-companion open antigravity
~~~

Check the Hub, pair and bind a session that the local ACP server can resume. To launch the worker with Antigravity, merge the following into `~/.gemini/config/config.json` and restart the app.

~~~json
{
  "sidecars": {
    "agent-hub-worker/worker": { "enabled": true }
  }
}
~~~

## Manual Codex setup

~~~powershell
npm install -g .
codex plugin marketplace add ./plugins
codex plugin add agent-hub-worker@agent-hub-local
agent-hub-companion open codex
~~~

For independent startup, configure an operating-system user service to run `agent-hub-companion serve codex` or `agent-hub-companion serve antigravity`. Set `AGENT_HUB_CODEX_BIN` or `AGENT_HUB_ANTIGRAVITY_BIN` to the native executable path if it is missing from the app's PATH. Each worker uses the native runtime's local permissions.

Official references: [Codex App Server](https://learn.chatgpt.com/docs/app-server), [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/), [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/), and [Sidecars](https://antigravity.google/docs/sidecars/).
