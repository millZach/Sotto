# Thread detail delta hot path - December 8, 2026

`diffAgentThreadDetail`, `applyAgentThreadDetailDelta`, and `agentActivitySignature` (`src/shared/agentThreadDetail.ts`)
plus `DetailSends` (`src/main/agents/detailSends.ts`) run on every streaming text token and tool-output chunk in main,
on paired hosts, and in the renderer's `AgentContext`. On long threads (hundreds of messages and a thousand or more
activity records), every chunk repeated avoidable O(M) and O(A) work:

- `applyAgentThreadDetailDelta` always copied `base.messages`, allocated `M + 1` intermediate `[id, position]` tuple
  arrays via `messages.map(...)`, and built a full `Map` over every message — even when `delta.messageDeltas` had 0 or
  1 item (whereas `activities` already had a `FEW_RECORDS = 8` backward-scan fast path and frozen-list reuse).
- `DetailSends.detailUpdate` called `diffAgentThreadDetail` (which calls `applyAgentThreadDetailDelta` internally to
  verify the delta) and then called `applyAgentThreadDetailDelta` a second time on the exact same inputs, rescanned
  certified `pane` activities with `pane.every(...)` even though the diff had already verified order, and cloned
  `messageDeltas` in `decorateDetailDelta` even when the delta held only text appends.
- `diffAgentThreadDetail` used `base.messages.entries()` without an early `base.messages === next.messages` or
  `held === message` reference check, cloned `{ ...message, text: held.text }` on every text append, allocated
  `.slice(...)` arrays on empty message tails and on activity tails/verifications, allocated `new Set([])` even when
  `base.activities === next.activities`, and built `Map`/`Set` for single-tail activity updates.
- `agentActivitySignature` allocated up to nine intermediate arrays per call before joining with `'|'`.

## What changed

- **Backward-scan and frozen-list fast paths for messages (`src/shared/agentThreadDetail.ts`).** `applyAgentThreadDetailDelta`
  reuses `base.messages` by identity when `delta.messageDeltas.length === 0 && Object.isFrozen(base.messages)`, scans
  backward from the end when `delta.messageDeltas.length <= FEW_RECORDS` (matching `Map` last-occurrence semantics for
  duplicate IDs without building a `Map` or tuple arrays), and populates `Map` in plain loops when `> FEW_RECORDS` for
  both messages and activities.
- **Zero-allocation streaming diff and single-apply handoff (`src/shared/agentThreadDetail.ts`, `src/main/agents/detailSends.ts`).**
  Added `diffAgentThreadDetailWithApplied` returning `{ delta, applied }` so `DetailSends.detailUpdate` reuses the
  already-verified snapshot without applying the delta twice, freezes private snapshot message arrays so activity-only
  deltas skip copying them, skips the redundant `pane.every(...)` scan on certified immutable activity arrays, and
  returns `delta` untouched in `decorateDetailDelta` when no whole message needs decoration. Inside
  `diffAgentThreadDetailWithApplied`, `base.messages === next.messages` and `held === message` skip unchanged scans,
  `sameMessageExceptText` avoids object cloning on appends, single-tail activity updates avoid `slice`/`Map`/`Set`,
  `sameOrderFrom` checks order in place without slicing, and `agentActivitySignature` concatenates directly with
  byte-for-byte identical output.
- **Work-count guards and parity tests (`tests/perf/agentThreadDetail.perf.test.ts`, `tests/unit/shared/agentThreadDetailDelta.test.ts`).**
  CI always verifies zero `.id` reads on earlier messages when applying streaming text/activity deltas, exact `===`
  reuse of frozen `base.messages` on activity-only deltas, zero `.id` reads on same-reference messages during diffing,
  and zero redundant external `applyAgentThreadDetailDelta` calls in `DetailSends.detailUpdate`; wall-clock timing runs
  only when `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`8c357bb28`) | After (`perf/detail-delta-hot-path`) |
|---|---:|---:|
| Earlier message `.id` reads on 1-message `appendText` apply (500 messages) | 499 | 0 |
| Message `.id` reads on 1-activity `appendOutput` diff with same-ref `messages` (500 messages) | 3,500 | 0 |
| Frozen `base.messages` preserved by `===` on activity-only delta apply | no (copied) | yes (`===`) |
| Redundant external `applyAgentThreadDetailDelta` calls in `DetailSends.detailUpdate` | 1 per update | 0 |

## Paired benchmarks (`tests/perf/agentThreadDetail.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`8c357bb28`) versus `perf/detail-delta-hot-path`:

| Scenario | Before (`8c357bb28`) | After | After / before |
|---|---:|---:|---:|
| `applyAgentThreadDetailDelta` text append on 500 msgs / 1,000 acts (×2,000) | 32.33 ms (28.41–45.73) | 2.32 ms (2.27–6.20) | 0.07 |
| `applyAgentThreadDetailDelta` activity append on 500 msgs / 1,000 acts (×2,000) | 31.53 ms (28.70–35.09) | 1.94 ms (1.52–2.29) | 0.06 |
| `diffAgentThreadDetail` text append on 500 msgs / 1,000 acts (×1,000) | 25.46 ms (22.66–28.37) | 5.63 ms (5.14–6.25) | 0.22 |
| `diffAgentThreadDetail` activity append on 500 msgs / 1,000 acts (×1,000) | 28.32 ms (25.58–33.06) | 2.44 ms (2.00–3.05) | 0.09 |
| `DetailSends.detailUpdate` streaming 200 text + 200 activity chunks (500 msgs / 1,000 acts) | 32.49 ms (30.60–33.92) | 12.86 ms (10.31–15.18) | 0.40 |
| `agentActivitySignature` over mixed activity records (×20,000) | 8.96 ms (7.13–10.43) | 6.31 ms (5.59–7.05) | 0.70 |

## Re-run

```powershell
npx vitest run tests/perf/agentThreadDetail.perf.test.ts tests/unit/shared/agentThreadDetailDelta.test.ts tests/unit/shared/agentThreadDetail.property.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/agentThreadDetail.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
