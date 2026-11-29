# Installation and device management

[简体中文](INSTALL.md)

Public packages contain no operator address or certificate. Workers initiate outbound WSS connections and need no inbound port. The Hub owner supplies an HTTPS URL, a one-time pairing code and, for private CAs, the public CA certificate.

## Install or update from the desktop app

1. Open Harness **Settings → Plugins**. Add `github:810535323/dsh-agent-hub`, or use `dsh-agent-hub.tgz` from the installer archive. For a local archive, put it in a persistent directory and enter a `file:` specifier with its absolute path.
2. Update an existing `dsh-agent-hub` from the same page and reload or restart as prompted. Use a new archive path when updating from a local file so the desktop app can distinguish builds.
3. Open **Settings → Agent Hub devices**. Choose the Hub or worker role on first setup. After an update, check the existing role and main session, then verify the build and supported worker types shown in the Hub panel.

Electron owns the Desktop profile in DSH `0.2.2-rc.5`. Prefer the app's plugin manager. The bundled CLI was checked on Windows against an initialized Desktop profile with the app closed, and the bundled installer path was previously verified with `0.2.1-rc.2`. If the standalone CLI reports an Electron-only profile, use Settings in Desktop. Run `-CheckOnly` to check another installation. [DeepSeek Harness Desktop docs](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md)

On the Hub, configure the HTTPS listener and bind the synchronized WeChat target in DSH-IM. With a private CA, configure its public certificate path in TLS settings and select **Export public CA certificate** for workers. Publicly trusted certificates use the normal trust store.

## Windows desktop installer

Extract `agent-hub-harness.zip` into a stable directory. When installing from source instead of a built archive, install dependencies first. Open Harness once to initialize the desktop profile, then fully quit it. You can run the read-only check before installing or updating.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-harness.ps1 -HarnessPath 'C:\DSH\DeepSeek Harness.exe' -CheckOnly
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-harness.ps1 -HarnessPath 'C:\DSH\DeepSeek Harness.exe'
```

The installer uses Harness' bundled Node and native plugin manager, requires Node 24+, and preserves an existing Hub role. A new installer-based installation defaults to worker mode. Explicitly choose `-Role hub` or `-Role harness` to change roles. The fixed installation directory is `HarnessHome/plugins/dsh-agent-hub`; upgrades replace the same plugin. The settings page reports incompatible native APIs as startup errors.

## Pairing and Sessions

On the Hub settings page, select the synchronized WeChat target and its actual main Session. Configure the public HTTPS URL, listener and local certificate/key paths, then generate a five-minute one-time pairing code. Direct IP TLS requires an IP SAN in the certificate.

On the worker page, enter the Hub URL, code, device name and project directory, then select **绑定并自动连接**. For a private CA, enter the public CA certificate's local path and verify its fingerprint with the Hub owner. Check communication and Session readiness. The plugin creates a dedicated Session when none is bound; you can instead bind an existing Session. The same Session is reused across tasks and restarts. Model, credential and runtime failures do not cause silent Session replacement.

The plugin connects when Harness opens and stops when Harness exits. No separate login script or background service is needed. Harness must be running to accept tasks.

## Results and optional Codex work

The pending-results panel shows waiting for main-AI summary, summarizing, summary failure and independent WeChat delivery states. Results are saved first and wait while the main Session is busy. The plugin sends only the main AI’s completed summary. Delivery retries reuse that saved summary; ambiguous sends are retained without automatic retry. Updating the Hub alone enables this behavior; the worker protocol and existing pairings are unchanged.

For Codex or Antigravity work, install and pair the corresponding worker plugin and bind its fixed session. Ask the main Agent to dispatch directly to that runtime's endpoint from the device list. See the [desktop worker installation guide](DESKTOP-WORKERS.en.md).

## Unpairing and CLI assistance

Unpair from either device's settings page. The worker removes its local binding only after receiving the Hub's durable revocation receipt; native Sessions, task history and receipts remain. Active or uncertain tasks block unsafe replacement and unpairing.

With Node 24+, `node bin/agent-hub.js doctor`, `check`, `status` and `unpair` help diagnose an installation. Pairing is also available as:

```sh
node bin/agent-hub.js pair --hub https://YOUR_PUBLIC_IP:9443 --code CODE --cwd PROJECT
```

Add `--ca-file PATH` for a private CA. Replacing a binding requires `--replace`; the owning plugin safely closes and restores its worker. Standalone `start` and new login-autostart registrations are intentionally unavailable. Retired Codex-only worker directories are never adopted as Harness credentials.
