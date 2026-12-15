# An answer to Watcher's own question goes to this computer, run live on Windows and forge

December 15, 2026. Commits `74bb2f460` and `dda76fbc5`, which fix what Zach hit that morning: an answer on a card of Watcher's own question (#2228) was sent to forge, the host he had selected. forge refused it as a stale request, so the card held at "Sotto could not confirm this answer", and Watcher never heard it. The second commit, from review, leaves a card that names another host with that host and asks the same Watcher-off check as every other command, so both computers were run again on it.

## Set-up

- **The app.** The built app (`npm run build`, then Electron) ran with `SOTTO_E2E` unset and its own data folder (Electron's `--user-data-dir`), so no real Sotto data, threads or credentials were touched. On forge it ran under a private Xvfb display. On Windows it ran as an ordinary window on the development laptop.
- **Watcher.** Each data folder started with this computer's host ID, a current Watcher whose conversation is on this computer, and one open question of Watcher's with two choices.
- **The other host.** On Windows, the app had a saved host on forge with its own installation and data folders (`~/sotto-verify-4d2f/`). The host archive was packaged on forge from this commit (`npm run package:host`, which smoke-tests the archive) and unpacked there. The launch script started it as a detached process on a port of its own. forge's own host, and its data, were not touched. forge has no SSH to itself, so on forge only this computer could be connected.
- **Driving.** A script reached the main window over the DevTools protocol. It selected the other host the way the host picker does (`window.sotto.hosts.command({ type: 'select' })`) and answered the way the card does (`window.sotto.agents.command`, with Watcher's own thread ID, which names no host). Then it pressed again, read `watcher-questions.json` and `watcher-told.json` back, and quit through Sotto's own Quit.

## What happened

| Run | Selected host | First press | Second press | Question on disk | News saved for Watcher | Quit |
|---|---|---|---|---|---|---|
| Windows, `main`'s router | forge (isolated host) | Refused: "This request has already changed or been answered. Refresh the thread before answering." | The same refusal | Still open | None | Exited in 1.0 s |
| Windows, `74bb2f460` | forge (isolated host) | Taken, no error | "This question of Watcher's no longer waits on you. Nothing was sent." | Answered, "Option A" | One event, naming the question | Exited in 0.75 s |
| forge, `74bb2f460` | This computer | Taken, no error | "…no longer waits on you…" | Answered, "Option A" | One event, naming the question | Exited in 0.25 s |
| Windows, `dda76fbc5` | forge (isolated host) | Taken, no error | "…no longer waits on you…" | Answered, "Option A" | One event, naming the question | Exited in 0.75 s |
| forge, `dda76fbc5` | This computer | Taken, no error | "…no longer waits on you…" | Answered, "Option A" | One event, naming the question | Exited in 0.25 s |

The run on `main`'s router reproduces the window's banner from that morning word for word, from a real host's socket server, and leaves the question open with nothing told, as Zach's own records showed. With the fix the same steps take the answer on this computer, and the isolated host on forge hears nothing of it.

The seeded Watcher has no conversation to send news to, so its news stays saved in `watcher-told.json`, where Watcher's wake-ups read it. Its delivery while Watcher's turn is running, and once that turn ends, is covered by `tests/integration/watcherOwnQuestion.test.ts`.

The forge host's code is the same at both commits, so the archive packaged at `74bb2f460` served both Windows runs. After each run the isolated host was stopped by the process ID it recorded, and forge's own host was checked to be running with the same host ID, process and port as before. No test Electron process was left on either computer.
