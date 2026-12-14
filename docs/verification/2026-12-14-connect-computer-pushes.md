# Pushes from the computer, run live on Windows and forge

December 14, 2026. This is slice 17 of [the Sotto Connect plan](../plans/2026-12-05-sotto-connect.md): a computer seals, signs and sends an alert for a paired phone that is not connected. Commit `a2e3db469`.

## Set-up

The check ran the same way on the development laptop (Windows 11, Node 24.14.1) and on forge (Omarchy, Node 24.22.1). On forge it ran from a throwaway worktree, not from the real checkout.

- **The relay.** The Connect relay from `workers/connect/` ran under `wrangler dev --local`, on loopback only.
  - It used a temporary copy that points Apple's host at a fake Apple endpoint on loopback.
  - Its push secrets were throwaway values, made for the run in a temporary `.dev.vars`.
  - The copy and its secrets were deleted afterwards. No real Apple key and no Cloudflare account were used.
- **The computer.** This branch's own code ran in Node: the Connect listener, pairing and the alert watch.
- **The phone.** A test phone from `tests/fixtures/fakeConnectRelay.ts` stood in for the iPhone.
- **Not used:** Playwright, the design capture suite, and any real phone or push.

## What happened

| Step | Windows | forge |
|---|---|---|
| The test phone asked the relay for a push grant | It arrived as a background push at the fake Apple endpoint | Same |
| The phone paired by Connect link, registered its push token, grant and alert key, then disconnected | Done | Same |
| One question was raised on the computer | The fake Apple endpoint received exactly one alert push, with `mutable-content`. The line was "A thread on your computer needs a look." | Same |
| The sealed alert, opened with the test phone's alert key | It decrypted, and its counter was the expected one | Same |
| Clean-up | The relay copy, its secrets and the fake Apple endpoint were gone after the run | Same; the throwaway worktree and its branch were removed |

## Not covered

- **The running app.** This check exercised the computer's code in Node, not the Electron app or the built `sotto-host`.
  - The desktop engine's push path is covered by its integration test.
  - The headless host's push path is covered by `hostPhoneAccess.test.ts`.
  - The Connect listener they extend was run live in the app on Windows and forge in slices 10 to 12.
- **Real pushes.** Real Apple delivery and the iPhone's notification service extension are slice 18. They need Zach's Apple key.
