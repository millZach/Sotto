# A paired host's browser: clicks, and Google's sign-in

Checked on forge (Omarchy, Chromium 152.0.7977.82) on November 30, 2026. The host's browser module from `main` and from
this branch were each bundled and driven the way a pane drives a page, against forge's own `/usr/bin/chromium`. ADR-0198's
November 30 amendment records the decision.

## Why clicks failed on forge

forge's `/tmp` is a tmpfs with per-user quotas, and the user's share was full (6.2 GB, mostly other jobs' folders), so any
write there failed with "Disk quota exceeded". The host kept the browser's temporary profile in `/tmp`. Chromium could not
write it, its GPU process exited with code 133 again and again, and Chromium quit ("GPU process isn't usable. Goodbye.")
about three seconds after drawing a page. Every page closed, and the pane's next click failed. `--disable-gpu` and the
other GPU switches did not help. With the profile in the home folder, Chromium ran cleanly while `/tmp` was still full.
The host now keeps the profile in its data folder (`~/.sotto/browser-profiles` on forge).

## What a page sees

With the profile outside `/tmp`, on a page served from forge's loopback:

| | `main` | This branch |
| --- | --- | --- |
| `navigator.webdriver` | `true` | `false` |
| User agent | `... HeadlessChrome/152.0.0.0 ...` | `... Chrome/152.0.0.0 ...` |
| `Sec-CH-UA` | `"Not?A_Brand";v="24", "Chromium";v="152"` | the same |
| `navigator.userAgentData.brands` | `Not?A_Brand/24, Chromium/152` | the same |

Chromium 152's client hints never named `HeadlessChrome`; only the user agent did. Older Chrome builds name it in both,
and the unit tests cover that.

## Google's sign-in

Each version opened `accounts.google.com`'s sign-in page, typed a made-up address and pressed Enter.

- `main`: redirected to `/v3/signin/rejected`, "Couldn't sign you in. This browser or app may not be secure."
- This branch: stayed on `/v3/signin/identifier` and said "Couldn't find this account", the answer for an address that
  does not exist, so the browser check passed.

The password step was not reached, since that needs a real account.

## The pane's clicks

A double click and a drag sent as pane input reached the page as `mousedown:1:1`, `mouseup:0:1`, `click`, `mousedown:1:2`,
`mouseup:0:2`, `click`, `dblclick`, then `mousedown:1:1`, `mousemove:1:0`, `mouseup:0:1` (event, `buttons`, `detail`).
Chromium 152 gave the same `buttons` from `main`'s events too, since it works them out from the button; the host now sends
the bitmask the DevTools protocol asks for, which older builds need.

The pane's queue (moves coalesced to the newest, a press sent after a move to its own point, a lost hover not reported,
the warning cleared by the next input that arrives, double and triple clicks counted in the pane) is covered by
`tests/unit/renderer/tools/hostPageView.test.tsx`. It was not driven in the built desktop app.

## Not checked here

Windows and macOS hosts, Google Chrome and Edge on a host, and the desktop pane against a live host.
