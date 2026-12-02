# Clearing a failed turn from Watcher's needs-you list

December 1, 2026. Carries out Zach's three picks in [ADR-0092's December 1 amendment](../adr/0092-a-failed-turn-is-attention-until-a-client-shows-it.md): a seen failure leaves Watcher's Needs you everywhere, and a failed turn's row in the needs-you list ends with Dismiss (variant A of [the prototype](../prototypes/watcher-failed-dismiss-prototype.html)), and, after the spec review, a thread whose failed turn has since rested leaves too, as the sidebar reads it. It is a fix, so it goes straight to stable.

## The report, read on forge

Watcher's header said **1 needs you** for F1 Engine Teardown, a Codex thread on forge whose turn had failed on its usage limit. forge's host record (`~/.sotto/agents.json`) already held a `failuresSeen` mark for that thread, so the host was publishing `failureSeen: true` and the Threads sidebar rested its row as Done. Watcher's grouping in `src/shared/watcherOverview.ts` never read the field, so the thread stayed in Needs you, in All threads and in `list_threads`. Nothing in Watcher's list could clear it.

The iPhone's Watcher tab counts only question and permission cards (`WatcherPage.needsYou`), so the stuck row was a desktop-only problem. The Android client has no Watcher page, and owlets are kept out of Watcher's overview (ADR-0213). Watcher's owl glows only for a question or a permission, so its glow needed no change.

Codex keeps a thread whose last turn failed in error when it reads the thread back after a restart (`src/main/agents/providers/codex/codex.ts`, where history sets `status`), so forge's host keeps naming the failure and its seen mark holds. `tests/unit/main/failuresSeen.test.ts` checks that a mark saved before a restart is published again after it and keeps the thread, on a paired host, out of Watcher's Needs you.

## Local checks, on forge

All runs used Node 24.22.1 and `--maxWorkers=2`.

- `npm run typecheck` passed. ESLint passed on every changed source, test and spec file.
- `npm run i18n:extract` updated the `features` catalogs, and `tests/unit/shared/interfaceCatalogs.test.ts` passed.
- Unit tests passed: `shared/watcherOverview`, `renderer/watcherView`, `renderer/themeTokens`, `renderer/needsYouQueue`, `renderer/threadDelegation`, `main/watcherSlimReads` and `release/adrNumbers`.
- The new unit tests cover: a seen failure leaving Needs you, including on a paired host's thread; a seen failure going back to its usual group; questions and permissions staying in Needs you whether seen or not; Dismiss only on named failures; the second press while the first is still pending; focus moving to the next row and to `onGone`; and the room sending `dismiss-failures` and nothing else.

## In the built app

`npm run build`, then `xvfb-run` (1920 × 1200) and Playwright ran the new spec, `tests/e2e/watcher.spec.ts`, "a failed turn is dismissed from the needs-you list…", against the real coordinator and the E2E host. It passed. The coordinator named the fixture's Streaming WAV stall failure, so its row showed Dismiss. The permission row had none. The keyboard reached Dismiss after the row's name. Enter dropped the count to **1 needs you**, and the focus went to the remaining row. All threads listed the thread under Idle with its failed ring and Done, and the host's state read `status: 'error'`, `failureSeen: true`, not settled.

| | Capture |
| --- | --- |
| The list, dark, 1280 × 800 | [needs-you-dismiss.png](../../artifacts/watcher-failed-dismiss/needs-you-dismiss.png) |
| The list, light, 1280 × 800 | [needs-you-dismiss-light.png](../../artifacts/watcher-failed-dismiss/needs-you-dismiss-light.png) |
| The list at the 820 × 560 minimum: the spec checks Dismiss stays inside it | [needs-you-dismiss-820x560.png](../../artifacts/watcher-failed-dismiss/needs-you-dismiss-820x560.png) |
| After Dismiss: one left, focus on it | [needs-you-after-dismiss.png](../../artifacts/watcher-failed-dismiss/needs-you-after-dismiss.png) |
| All threads after Dismiss | [all-threads-after-dismiss.png](../../artifacts/watcher-failed-dismiss/all-threads-after-dismiss.png) |

Two other tests in the spec that pass through the needs-you list could not finish on forge, for reasons that have nothing to do with this change. "A thread opens beside Watcher at its request" got past its needs-you steps, then waited for `.threads-view__winctl`, the Windows window controls, which Linux does not draw. "Tab follows the eye" stopped earlier, on a page tab count. Windows CI runs both.

## Not checked here

- A Dismiss sent to a real paired host. The router splits `dismiss-failures` by host, and that path is unchanged and tested (ADR-0092). The forge thread that prompted this report already carries its seen mark, so it leaves the list once the desktop runs this build. It needs no Dismiss.
- Windows and macOS design captures. No baseline shows a failed row with a failure ID, so none should change.
