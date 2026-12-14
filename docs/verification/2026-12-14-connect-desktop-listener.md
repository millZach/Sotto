# The desktop's Connect listener, run live on Windows and forge

December 14, 2026. Slice 10 of [the Sotto Connect plan](../plans/2026-12-05-sotto-connect.md), [ADR-0224](../adr/0224-sotto-connect-reaches-a-computer-through-a-relay-that-cannot-read-it.md). Commit `08aa9fe5f`.

## Set-up

- **The relay.** `workers/connect/` ran under `wrangler dev` on forge. `tailscale serve` put it on the tailnet only, at `https://forge.tail5728ca.ts.net:9443`, and `--local-upstream` gave the Worker that origin, so the attach proof was checked against the same address the desktop signed.
- **The app.** The built app (`npm run build`, then Electron) ran with its own data folder (`SOTTO_E2E_USER_DATA`), so no real Sotto data or credentials were touched.
  - On forge it ran under a private Xvfb display.
  - On Windows it ran as an ordinary window on the development laptop.
  - Each run started with `SOTTO_OWL_FEATURES=sotto-connect=1`, except the Owl-off runs.
- **Switching.** The settings changed through `window.sotto.updateSettings` in the main window, over the DevTools protocol, because Settings shows no Connect controls until slice 11.
- **Counting.** Relay attaches were counted from the relay's `computer-attached` events. Open attachments were counted as the app's established connections to port 9443.

## What happened

The same steps ran on both computers, with the same results:

| Step | Result |
|---|---|
| Connect on, Relay address set | One attachment; the relay checked the proof and logged `computer-attached` |
| Connect off | No connection to the relay |
| Connect on with `http://not-https.example` | No connection to the relay |
| Address set back, then on, off, on in quick succession | Exactly one connection |
| Every attach from one computer | The same relay ID, so the key made at the first switch-on was kept |
| Relaunched with `sotto-connect` off and saved settings saying Connect is on (fresh data folder) | No attach and no connection. No `connect-key` was made; on Windows no credentials file was written at all |
| Sotto's own Quit | The app exited within 2 seconds, with no Electron process left |

Each computer attached under its own relay ID. Afterwards the relay, its `tailscale serve` port, the forge worktree and every test data folder were removed.

No phone was paired in these runs. Nothing can show a Connect link until slice 11, and the iPhone side is slice 14. Pairing and answer records are covered by `tests/integration/phoneAccess.test.ts` and the Connect host contract.
