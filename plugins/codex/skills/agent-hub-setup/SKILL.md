---
name: agent-hub-setup
description: Check Agent Hub Worker after installation and guide the local operator to pairing, connectivity, and fixed Codex session management.
---

Call `agent_hub_status` to check whether the local Codex worker is paired, connected, and has a ready fixed session. Report those stages separately. An enabled plugin can still have an unpaired worker.

If an Agent Hub card is available in this conversation, direct the operator to its **Open management** button. On Windows, the packaged installer adds **Agent Hub 管理（Codex）** to the Start menu. For a manual installation, the local operator can run `agent-hub-companion open codex`.

Use the local management page for the Hub address, CA file, pairing code, and fixed thread. Keep those values out of the conversation. Pairing changes and session binding require the local operator. A successful connection check verifies the Hub round trip. To verify execution and result delivery, send a test task from the DSH hub's Agent Hub device page.
