# Sotto Connect in Settings, run live on Windows and forge

December 14, 2026. This is slice 11 of [the Sotto Connect plan](../plans/2026-12-05-sotto-connect.md): Settings › Hosts & phones in layout B, and the **Pair a phone** dialog with the Connect link. Commit `360cc8e4a`.

## Set-up

- **The relay.** `workers/connect/` ran under `wrangler dev` on forge. It was reachable only on the tailnet, through `tailscale serve`, at `https://forge.tail5728ca.ts.net:9443`, as in [the slice 10 note](2026-12-14-connect-desktop-listener.md).
- **The app.** The built app ran on each computer with its own data folder (`SOTTO_E2E_USER_DATA`) and `SOTTO_OWL_FEATURES=sotto-connect=1`. On forge it ran under a private Xvfb display; on Windows, as a window on the development laptop.
- **How it was driven.** Over the DevTools protocol:
  - pages were opened and settings changed with `window.sotto.updateSettings`;
  - the viewport was sized to 1600x1000, 1280x800 and 820x560 by emulation;
  - keys were sent to the page only;
  - screenshots came from `Page.captureScreenshot`.
- **Not used:** Playwright, the design capture suite, and any input at the operating-system level.

## What happened

| Check | forge | Windows |
|---|---|---|
| **From anywhere** on, with the Relay address set | The status read "Connected to your relay", and the relay logged `computer-attached` | Same, under that computer's own relay ID |
| Both cards and the dialog, light and dark, at 1600x1000, 1280x800 and 820x560 | Nothing overflowed the page, and nothing clipped at 820x560 | Same |
| **Pair a phone** | It showed the QR code, the link, **Copy link**, **Make a new link**, **Cancel link**, and "Works once. Expires in 4:58" | Same |
| The QR code on screen, read with `zbarimg` | It decoded to exactly the link the dialog shows (237 characters) | Not decoded; the same encoder was checked on forge |
| Keyboard path on the page | Tab moved from **Let phones connect** to **Reach this computer from anywhere**, **Use Sotto's relay**, **Change**, **Pair a phone**, then **Name on phones** | The same order through **Pair a phone** |
| Keyboard path in the dialog | Enter on **Pair a phone** put focus on **Close**. Tab went round **Copy link**, **Make a new link**, **Cancel link** and **Close**, and stayed inside the dialog. Escape closed it and put focus back on **Pair a phone** | Same |
| Reduced motion | The dialog drew the same with `prefers-reduced-motion: reduce` | Not repeated |
| Relaunched with `sotto-connect` off, using the saved settings that had Connect on | No From anywhere card and no **Pair a phone**. The tailnet's **Let phones connect** was as before, `window.sotto.connectLink` was absent, and nothing attached | Same |
| Sotto's own Quit | Exited within 2 seconds | Exited within 1 second, with no Electron process left |

## Screenshots

- forge, dark, 1280x800, both cards: [forge-cards-dark-1280x800.png](../../artifacts/connect-settings/forge-cards-dark-1280x800.png)
- forge, light, at the 820x560 minimum: [forge-cards-light-820x560.png](../../artifacts/connect-settings/forge-cards-light-820x560.png)
- forge, the dialog, dark, 820x560: [forge-pair-dark-820x560.png](../../artifacts/connect-settings/forge-pair-dark-820x560.png)
- forge, the dialog, light, 1600x1000: [forge-pair-light-1600x1000.png](../../artifacts/connect-settings/forge-pair-light-1600x1000.png)
- forge, `sotto-connect` off: [forge-owl-off-dark-1280x800.png](../../artifacts/connect-settings/forge-owl-off-dark-1280x800.png)
- Windows, light, 1280x800, both cards: [windows-cards-light-1280x800.png](../../artifacts/connect-settings/windows-cards-light-1280x800.png)
- Windows, the dialog, light, 1600x1000: [windows-pair-light-1600x1000.png](../../artifacts/connect-settings/windows-pair-light-1600x1000.png)
- Windows, `sotto-connect` off: [windows-owl-off-dark-1280x800.png](../../artifacts/connect-settings/windows-owl-off-dark-1280x800.png)

The links in these screenshots belonged to throwaway test keys. Both expired within five minutes, and their data folders were deleted afterwards.

## Not covered

- **Design captures.** The committed design captures run with Owl features off, and `sotto-connect` is off on stable, so this slice leaves them as they are. The Owl-off screenshots above show the page unchanged. The new cards and dialog are recorded here instead, because the capture suite runs only on Windows, under Playwright.
- **Pairing a real phone.** No phone scanned the code. That is slice 15's hand test on a real iPhone.
