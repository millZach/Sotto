# Sotto Connect on a headless host, run live on forge and Windows

December 14, 2026. This is slice 12 of [the Sotto Connect plan](../plans/2026-12-05-sotto-connect.md): a host's Phones dialog with **From anywhere**, and `sotto-host connect`, which prints a Connect link and its QR code in the terminal. The app checks ran on commit `9bee5e7f2`. The two commits after it, `1509f1c0c` and `785f7084e`, change one test and where focus goes when a host's link is withdrawn.

## Set-up

- **The relay.** `workers/connect/` ran under `wrangler dev` on forge. It was reachable only on the tailnet, through `tailscale serve`, at `https://forge.tail5728ca.ts.net:9443`, as in [the slice 10 note](2026-12-14-connect-desktop-listener.md).
- **The host on forge.** This branch's headless host ran as an Owl build in its own data folder, beside forge's real host and without touching it.
  - The Relay address was set through the host's administration route.
  - `sotto-host connect` and `sotto-host connect --off` were then run in a terminal there.
- **The app on Windows.** The built app ran with its own data folder and `SOTTO_OWL_FEATURES=sotto-connect=1`. It added "forge" through the end-to-end stand-in for ssh (`tests/fixtures/fakeSsh.mjs`), which runs this branch's real headless host on the laptop, with a Tailscale read from a file, as `host-phones.spec.ts` does.
  - The stand-in was used because adding the real forge would have changed Tailscale Serve on the machine where Zach's own host runs.
  - The host was an Owl build (`SOTTO_E2E_HOST_OWL=1`), and it attached to the real test relay on forge over the tailnet.
- **How the app was driven.** Over the DevTools protocol:
  - pages were opened and buttons pressed in the page;
  - the viewport was sized to 1600x1000, 1280x800 and 820x560 by emulation;
  - keys were sent to the page only;
  - screenshots came from `Page.captureScreenshot`.
- **Not used:** Playwright, the design capture suite, and any input at the operating-system level.

## What happened

### `sotto-host connect` on forge

| Check | Result |
|---|---|
| `sotto-host connect --data <folder>` | Exited 0. It printed "Reach this computer from anywhere: on (forge.tail5728ca.ts.net:9443)", a QR code of 29 rows and the Connect link (237 characters). The host went from 0 to 1 attachment at the relay |
| The terminal QR code, drawn to an image and read with `zbarimg` | It decoded to exactly the printed link |
| `sotto-host connect --off` | Exited 0 and printed "…: off". The host then had no connection to the relay |

### A host's Phones dialog, from Windows

| Check | Result |
|---|---|
| **Open phone access for forge** | The dialog showed **On your tailnet** and **From anywhere** side by side, both off |
| **From anywhere** on, with Sotto's relay | The switch turned on. The status read "Can't reach the Connect relay at connect.saysotto.com", because Sotto's relay is not deployed until slice 13 |
| **Use my own** with `https://forge.tail5728ca.ts.net:9443`, then Enter | "Connected to your relay", with the push notice. The relay logged `computer-attached` and `computer-opened` |
| **From anywhere** off, on and off again | 0, then 1, then 0 established connections from the laptop to the relay |
| **Pair a phone** | It opened "Pair a phone with forge" with focus on **Close**. It showed the QR code, forge's tailnet code, the link, **Copy link**, **Make a new link**, **Cancel link**, and "Works once. Expires in 4:55" |
| The QR code on screen, read with `zbarimg` | It decoded to exactly the link the dialog shows |
| Escape in that dialog | It closed, the link was withdrawn, and the Phones dialog stayed open. Focus fell to the page instead of returning to **Pair a phone**; this is fixed in `785f7084e`, whose unit test failed before the fix |
| The dialog, light and dark, at 1600x1000, 1280x800 and 820x560 | Nothing overflowed the page, and nothing clipped at 820x560. At 820x560 the dialog scrolls inside itself |
| Relaunched with `sotto-connect` off, and the host a stable build | The host's Phones dialog was the one on `main`: **Let phones reach forge** and its steps, with no **From anywhere**. `window.sotto.connectLink` was absent |
| Sotto's own Quit | Exited. The stand-in host, which outlives the app as a real host does, was then stopped |

## Screenshots

- Windows, the Connect link for forge, dark, 1280x800: [windows-host-pair-dark-1280x800.png](../../artifacts/connect-host/windows-host-pair-dark-1280x800.png)
- Windows, both cards with your own relay, light, 1600x1000: [windows-host-cards-light-1600x1000.png](../../artifacts/connect-host/windows-host-cards-light-1600x1000.png)
- Windows, both cards, dark, at the 820x560 minimum: [windows-host-cards-dark-820x560.png](../../artifacts/connect-host/windows-host-cards-dark-820x560.png)
- Windows, `sotto-connect` off and a stable host: [windows-host-owl-off-dark-1280x800.png](../../artifacts/connect-host/windows-host-owl-off-dark-1280x800.png)

The links in these screenshots and in the terminal belonged to throwaway test keys. Each expired within five minutes, and their data folders were deleted afterwards.

## Not covered

- **The Phones dialog in the Linux app.** On forge the host side was run for real, from its own terminal. The dialog is the same renderer code on each computer, and it was run on Windows.
- **Focus after a switch.** While the host works, both switches are disabled, so focus falls to the page after Space. The tailnet switch on `main` does the same, so it is left for a follow-up.
- **Pairing a real phone.** No phone scanned the code. That is slice 15's hand test on a real iPhone.
