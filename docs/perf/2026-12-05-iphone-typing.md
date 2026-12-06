# Typing on the iPhone while threads work - December 5, 2026

Zach reported after #2981 that keys still lagged in a thread's reply box, and that Watcher's thread lagged too. This note
records how typing was measured, what held the keys up, what changed and what the open pull request #2989 would have
done instead.

## How it is measured

`--bench-journey typing` (`apps/ios/Sotto/Bench.swift`) opens the benchmarks' long thread (200 turns, a 300-thread list,
`docs/perf/2026-10-31-iphone-benchmarks.md`) and Watcher's page with 60 earlier turns, and types 100 keys into each box
through the text view's own `insertText`, ten a second, in three conditions:

- **Nothing arriving** (`type-thread`, `type-watcher`).
- **Other threads at work** (`type-thread-pushes`, `type-watcher-pushes`): a list push every quarter second moving
  one of the other working threads' records, as a computer with a few threads at work sends them.
- **Its own conversation streaming** (`type-thread-stream`: the long thread's reply streams word by word with a list
  push every fifth word; `type-watcher-stream`: Watcher's answer grows a sentence every quarter second, its page sent
  whole in a shell push, read off the main actor and taken as any shell is). `watcher-stream` is Watcher writing with no
  key typed. A current host sends a phone that accepts `watcher-phone-parts` Watcher's page whole once and then only the
  conversation's change (ADR-0025, November 22 amendment), so these two phases make and read more than a paired iPhone
  does, in both builds alike.

Each key is timed from when it was due, a tenth of a second after the one before, so a key kept waiting behind other
work on the main thread counts that wait; a key due while the one before it was still being measured is timed from when
that one was, since the wait is already in the earlier key's time. `key work` runs to the main run loop's next wait,
`key to frame` to the next display-link tick after it, the first frame that can show it. CPU is the app's, every thread
of it (`getrusage`), per second of the phase. A phase whose box loses the keyboard or misses a key fails the run.
`bench-typing.sh` runs the journey three times and once sampled (`BENCH_TRACE=1`); `bench-typing-summary.py` gives the
medians of the three. These runs took both builds on one `macos-26` runner through `ios-perf.yml`, dispatched from a
scratch branch whose workflow ran `bench-typing.sh` in place of `bench.sh`. Times in the simulator on a shared runner
drift from run to run, so compare a run's two columns, not columns from different runs; the view counts do not drift.

## What held the keys up

Typing into a box with nothing arriving cost about one view body a key and 15 ms of the main thread at the median
in every build measured. The lag came with other threads at work:

1. **Other threads' list pushes ran the open page.** The open thread's page, its conversation and its reply box, and
   Watcher's page, its dock and hero, watched the whole model, and a list push about any thread publishes the model.
   Each push ran the thread page and its conversation two or three times, and Watcher's pane, dock, hero and box once.
2. **Every model publish rebuilt the window's environment.** `SottoApp` held the model as a `@StateObject`, so the
   scene's body ran again for every publish and handed the window its tint and resolved theme anew. SwiftUI then checked
   every view that reads its environment, resolved its text again and updated its UIKit views: with the page bodies
   gone, the sampled journey still spent most of each push in `ViewGraph.updateOutputs`, `PropertyList.Tracker`,
   `ResolvedTextFilter` and `PlatformViewChild.updateValue`, under no view of the app's own.

## What changed

- The model keeps a **page revision** that moves with every change it publishes but one that moved only thread
  records. A shell is records alone when everything else in it is equal, its catalog included: by revision from a
  host that names one, compared whole from one that sends it whole. The open thread's page and its conversation watch
  that revision, the thread's own record and its Agents count (`OpenThreadWatch`); the reply dock watches the same and its
  follow-up queue (`ReplyDockWatch`); Watcher's page watches it and what its cards and receipts show of the threads
  they name (`WatcherPageWatch`), which Watcher's store lists once per page; the reply fields and Watcher's box, hero and
  view watch the revision alone.
- A key changes **its own box's draft** in place and checks only that box (`AppModel.setDraft`), not every draft kept.
- `SottoApp` holds the model in `@State`, so a publish no longer runs the scene.
- On the desktop, the replies Watcher's transcript keeps in view are a context of their own
  (`WatcherKeptRepliesContext`), so a streamed chunk of Watcher's reply no longer runs every turn of the transcript.

## Before and after

Run 47595300333: the typing journey on `main` (`f72fe8847`) against the branch with both changes (`6ebb9e337`), median of
three journeys each. The review's later changes to the branch only take work away: a key changes its draft in place,
Watcher's page lists its named threads only when its cards or receipts change, and the dock finds a dispatched message
from the end of the conversation.

| Phase | Key work p50 / p90 ms | Key to frame p90 ms | Keys over 50 ms | App CPU ms/s | Hitches ms/s |
|---|---:|---:|---:|---:|---:|
| Thread, nothing arriving | 14.2 / 19.8 → 14.9 / 24.4 | 24.5 → 27.2 | 0 → 0 | 112 → 110 | 7.6 → 12.1 |
| Thread, other threads at work | 77.2 / 182.5 → **14.8 / 22.3** | 191.3 → **28.7** | 74 → **0** | 665 → **154** | 612.8 → **14.1** |
| Thread, its reply streaming | 24.0 / 209.9 → **13.7 / 21.7** | 218.5 → **28.4** | 43 → **2** | 835 → **494** | 606.6 → **117.1** |
| Watcher, nothing arriving | 15.3 / 22.0 → 16.1 / 22.8 | 25.8 → 25.1 | 0 → 1 | 129 → 145 | 11.8 → 18.9 |
| Watcher, other threads at work | 181.3 / 307.0 → **13.4 / 19.8** | 311.7 → **26.0** | 95 → **0** | 911 → **148** | 858.5 → **9.9** |
| Watcher, its answer growing | 18.0 / 59.6 → **14.0 / 26.9** | 69.4 → **42.9** | 18 → **7** | 376 → **258** | 236.8 → **142.1** |
| Watcher writing, no keys | – | – | – | 318 → **263** | 265.9 → **206.1** |

Views run per key while other threads work, before → after:

| Box | Thread page | Conversation | Reply dock | Watcher's pane | Watcher's hero | The box itself |
|---|---:|---:|---:|---:|---:|---:|
| Thread | 2.04 → 0 | 2.05 → 0.01 | 0.69 → 0.01 | – | – | 1.68 → 1.00 |
| Watcher | – | – | – | 0.93 → 0.01 | 0.92 → 0 | 1.89 → 1.00 |

Each change's own share, from run 47590186504, which measured the page watches without the `@State` change: with other
threads at work the thread box's median key went from 145.1 to 49.6 ms and Watcher's from 198.9 to 143.0 ms, with
Watcher's pane at 0.01 a key, and the window's environment was most of what was left.

## Pull request #2989

#2989 (`fix/ios-composer-typing-lag`, head `584b1fb1d`, not merged) gives each reply box its own text and writes it
through to the drafts (`ComposerTextField`, `DraftStore.writeTyped` and `setExternal`, changes to `DraftPresenceStore`),
pauses the Threads list's `TimelineView`s while a page covers it, and makes `ResolvedThemePalette` `Equatable`.
Run 47577512419 measured it against the same base on the journey as it then stood (keys timed when typed, Watcher's
page applied without a shell):

| Phase | Base: key work p50 / p90 ms, app CPU ms/s | #2989 |
|---|---:|---:|
| Thread, nothing arriving | 5.0 / 10.4, 118 | 5.5 / 11.2, 113 |
| Thread, other threads at work | 9.9 / 21.9, 633 | 10.9 / 21.4, 635 |
| Watcher, nothing arriving | 5.3 / 10.7, 109 | 5.6 / 9.7, 114 |
| Watcher, other threads at work | 19.4 / 93.6, 905 | 14.2 / 25.3, 754 |

Its boxes ran no body per key (1.00 → 0), but a key cost the same with nothing arriving, the thread page still ran 1.8
times a push, and Watcher's pane 0.8. The palette's equality hid part of the second cause for views that read the
palette, which is most of Watcher's gain; holding the model in `@State` removes the cause for every environment value.
None of #2989 is carried over: what it measured is covered here, and the rest is a larger change to how drafts are
written that the numbers do not ask for.

## What is left

- A streaming reply still runs the conversation two or three times a second and its Markdown once per chunk, and
  Watcher's pane, dock and newest message run with each change of Watcher's page (`watcher-stream`, about 3.6 a
  second). That is the conversation drawing what changed.
- Small views that show one thread's facts (the computer banner, a Watcher request card, the state pill, the Watch
  toast) still watch the whole model. Each is small and none ran in the samples above.
- The Watcher phases send Watcher's page whole with every change. Measuring them as a current host sends it, the
  conversation's change alone, would show what a paired iPhone pays for Watcher writing more exactly.
