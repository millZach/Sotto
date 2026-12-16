# Windows engine startup with an existing workspace

On Windows, Owl 0.1.44-owl.20261216.1 repeatedly lost its engine during provider connection.
The window stayed open and asked for a restart. Windows reported resource exhaustion on five
launches. Reopening the same workspace repeated the work.

The workspace included 30 delegations of uncertain outcome whose threads were settled, idle
Claude Code threads Watcher followed and a local server listed identically in both Antigravity
profiles. Skipping the old delegation sessions alone still left too little room to start.

## Observed launches

The same Windows session and workspace were used for both launches. The process count includes
the desktop and its descendants. Memory is available system commit from Windows, rounded to MiB.
These are sampled extremes, not a performance budget.

| Launch | Sample interval | Most processes | Least commit left | Result |
| --- | ---: | ---: | ---: | --- |
| Installed Owl | 28 s | 218 | 70 MiB | Engine exited |
| Local recovery build | 154 s | 130 | 1,221 MiB | Threads opened |

In the recovery build, Settings opened, Performance reported that main was keeping up, and
returning to Threads showed no engine warning. The same engine was still running 16 minutes
later. No provider prompt was sent as a test. Screenshots and raw logs are omitted because the
workspace contains private conversations.

## Reviewed changes

The live recovery build tested the three reductions together. Review added checks for a settled
project, unfinished work, sessions already open, saved answers and exact equality of server
settings.

- The focused Vitest run passed 48 tests across seven files, including delegation observation
  counts, an idle interval, restart, reconnect, the next send and duplicate server handling.
- Both tests in `tests/e2e/engine-lazy-load.spec.ts` passed on the rebuilt desktop with isolated
  profiles. Each mode returned a host ID.
- A separate local copy of the installed package loaded the rebuilt engine. Of 1,293 files
  checked in the archive, only the desktop engine chunk changed.

## Repeat launch

The first reviewed revision still failed with the existing workspace. It treated an old subagent
of unknown outcome just like a working one. Eleven settled Codex threads and one settled Muse
thread had those entries with no live session, running turn, pending question or background task.
Their clients started again. The process sample reached 17 Codex processes.

The revised check leaves the unknown entries in the roster and counts them for outcome news.
They no longer open a process on their own. The desktop reached Threads again, with at most
six Codex processes sampled during the first minute. This run had more system memory available
at launch. It verifies which clients opened, without establishing a minimum memory requirement.
The focused follow-up run passed 28 tests, including settled threads with unknown subagents,
open sessions and working subagents.
