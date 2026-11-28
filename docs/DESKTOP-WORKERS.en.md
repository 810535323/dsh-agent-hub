# Codex and Antigravity workers

[简体中文](DESKTOP-WORKERS.md) | English

DeepSeek Harness can be the WeChat hub or a worker. Codex and Antigravity are worker-only plugins. Each directly enrolled worker has its own credential, local ledger, working directory, and one verified native session. Existing Harness pairings and sessions continue using the original paths.

Each worker connects to the Hub over the existing outbound WSS protocol. The Hub pins the runtime at enrollment and checks it at connection and dispatch. Paired workers go online before accepting tasks. A worker advertises a ready endpoint once its local adapter confirms the saved session.

The desktop management layer handles local pairing, connection checks, session binding, and unpairing. It shares the durable Worker with Harness. The Codex adapter manages a local App Server thread and the Antigravity adapter manages an ACP session through the local CLI. Accounts, credentials, sandbox settings and project permissions stay on the worker.

Each worker executes serially in its fixed native session. A rebind requires idle state. A worker restart recovers a durably recorded result when possible. When the evidence cannot prove whether a turn ran or finished, the task remains pending reconciliation and blocks additional runs in that session.

## Installation

1. Upgrade the DSH Hub and generate a pairing code in **Settings → Agent Hub devices**. Existing Harness workers can use their current profiles.
2. On a desktop worker, install Node.js 24 or newer and sign in to the appropriate native CLI. Run `npm install -g .` from this repository, or install the tarball produced by `pnpm pack`.
3. Register the desktop plugin from this repository:

   ~~~powershell
   # Codex
   codex plugin marketplace add ./plugins
   codex plugin add agent-hub-worker@agent-hub-local

   # Antigravity
   agy plugin install ./plugins/antigravity
   ~~~

4. Open Agent Hub management from the plugin. Use `agent-hub-companion open codex` or `agent-hub-companion open antigravity` to open the same local page from a terminal.
5. Enter the Hub URL, pairing code, device name and workspace. Paste the public CA certificate if the Hub uses a private CA. Pair, check communication, then create a dedicated session or bind a verified existing ID.
6. Dispatch when the DSH Hub shows the device online and its fixed endpoint ready.

The local management page supports pairing, connection checks, session binding, and unpairing. A compatible MCP Apps client can open it from an embedded status view. The worker stays running after the management page closes. Loading the Codex plugin's MCP server starts the worker. Trust the plugin's `SessionStart` hook when Codex prompts you to also start the worker when opening or resuming a session. To launch it with Antigravity, merge the following into `~/.gemini/config/config.json` and restart the app:

~~~json
{
  "sidecars": {
    "agent-hub-worker/worker": { "enabled": true }
  }
}
~~~

To keep a worker running independently of a desktop app, configure an operating-system user service to run `agent-hub-companion serve codex` or `agent-hub-companion serve antigravity`. Profiles are separate under `~/.dsh/agent-hub-desktop/<runtime>/`. Set `AGENT_HUB_CODEX_BIN` or `AGENT_HUB_ANTIGRAVITY_BIN` to an absolute executable path if it is missing from the app's PATH.

A Codex thread owned by another process can report a writer lock. Bind a dedicated thread for unattended work. On Windows, if your PATH only contains npm's `codex.cmd`, set `AGENT_HUB_CODEX_BIN` to the native `codex.exe`. Antigravity requires a conversation that the local ACP server can list and resume. The native runtime applies local permissions and the Hub forwards supported approval prompts.

Official references: [Codex App Server](https://learn.chatgpt.com/docs/app-server), [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/), [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/), and [Sidecars](https://antigravity.google/docs/sidecars/).
