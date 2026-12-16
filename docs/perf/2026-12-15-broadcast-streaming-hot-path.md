# Broadcast streaming hot path (`agentStateBroadcast.ts`)

## What was slow

`src/main/agents/agentStateBroadcast.ts` runs in main on every window broadcast (up to 17 times a second while a reply streams) and on every Watcher phone push:

1. **`withKeptParts` and `withWatcherPhoneParts` allocated `[key, value]` tuple arrays with `Object.entries`** on every broadcast, and `withKeptParts` spread `{ ...top, ...kept, host }` into a second top-level object after already constructing `top`.
2. **`changedAt` spread and sorted `replaced` (`[...replaced].sort(...)`) on every single-thread streaming patch**, even though streaming updates almost always replace a single thread (`replaced.size === 1`) or zero threads (`replaced.size === 0`).
3. **`walk` allocated a fresh `order` array, ran `base.order.filter(id => !records.has(id))`, and ran `order.some(...)`** even when every thread stayed at the same index and no base thread could be missing. It also pushed every thread into `changed` when `base === null` only to discard it.
4. **`AgentStateBroadcaster.send`, `encode`, and `withRepeats` allocated per-broadcast `confirmed` / `positions` arrays and `encodeClientHost` + `clientHosts.map` closures** on every steady-state broadcast where catalogs were already omitted.
5. **`diffWatcherReceiptGroups` built two `${requestId}\0${replyMessageId ?? ''}` template strings per receipt group** and called `samePlainData` even when `prevGroup === nextGroup` by identity.

## What changed

- **`withKeptParts` and `withWatcherPhoneParts`**: walk own enumerable keys with `for...in` + `Object.hasOwn` (zero `Object.entries` tuple arrays), and assign `top.kept` / `top.host` in place on the newly built `top` object.
- **`diffWatcherReceiptGroups`**: compare `(requestId, replyMessageId ?? '')` directly via `sameReceiptGroupKey` (checking `a === b` first), short-circuit `prevGroup === nextGroup` before reading any properties or calling `samePlainData`, and lazily allocate `replaced` only when a group actually changes. Note: comparing `requestId` and `replyMessageId ?? ''` directly avoids the old `'\0'` separator collision if an ID ever contained a NUL character.
- **`changedAt`**: fast-path `replaced.size === 0` (`[]`) and `replaced.size === 1` (`replaced.values().next().value`, no array allocation or `.sort(...)`), keeping list-order sorting for `replaced.size >= 2`.
- **`walk`**: detect order changes inline in the single thread loop, reuse `base.order` by identity when `!moved` (materializing a fresh `order` array only when `base === null` or an index diverges), skip `changed.push` when `base === null`, and skip the `removed` scan when `!moved` (since a unique list with identical index-by-index IDs cannot omit any base thread).
- **`AgentStateBroadcaster.send`, `encode`, and `withRepeats`**: allocate `confirmed` and `positions` lazily only when needed, and replace `encodeClientHost` + `clientHosts.map` and `forEach` with indexed `for` loops (preserving `host.models` before `clientHosts` call order).

## Deterministic work-count guards (always run in CI)

Verified by `tests/perf/agentStateBroadcastHotPath.perf.test.ts` with positive controls:

| Operation | Before (`3ca6e2afd`) | After |
| --- | ---: | ---: |
| `Object.entries` across 20 single-thread patched `AgentStateBroadcaster.send` calls | 40 | **0** |
| `Array.prototype.sort` across 20 single-thread patched `AgentStateBroadcaster.send` calls | 20 | **0** |
| `Array.prototype.map` across 20 patched `AgentStateBroadcaster.send` calls (2 `clientHosts`) | 20 | **0** |
| `Array.prototype.filter` / `Array.prototype.some` on unchanged-order `walk` (60 threads) | 1 / 1 | **0 / 0** |
| `Object.entries` in `withWatcherPhoneParts` | 1 | **0** |
| Property reads on 100 identity-unchanged receipt groups (`withWatcherPhoneParts`, `receiptDeltas: true`) | 404 | **0** |

## Paired before/after benchmark

Windows 11, Node `v24.14.1`, Vitest `v4.1.10`, `--maxWorkers=1`, median (min–max) across 7 timed runs after 1 warm-up run against `origin/main` (`3ca6e2afd`):

| Benchmark | Before (`3ca6e2afd`) | After | Speedup |
| --- | ---: | ---: | ---: |
| `sendPatched300x1000Ms` (300 threads, 1,000 patched `send` calls) | 7.45 ms (5.37–9.69) | **5.23 ms (4.61–9.95)** | **1.42×** (−29.8%) |
| `walkUnchangedOrder300x500Ms` (300 threads, 500 unchanged-order walks) | 12.74 ms (10.08–14.38) | **9.72 ms (6.17–14.25)** | **1.31×** (−23.7%) |
| `withKeptParts5000Ms` (5,000 `withKeptParts` calls) | 4.53 ms (4.34–5.63) | **2.47 ms (2.22–5.02)** | **1.83×** (−45.5%) |
| `withWatcherPhoneParts200x200Ms` (200 receipt groups × 200 calls, `receiptDeltas: true`) | 7.32 ms (6.85–8.26) | **0.34 ms (0.22–0.49)** | **21.5×** (−95.4%) |

## Re-run

```sh
# Deterministic CI work-count guard
npx vitest run tests/perf/agentStateBroadcastHotPath.perf.test.ts --maxWorkers=1

# Paired benchmark on HEAD
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/agentStateBroadcastHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept -t "benchmarks"

# Compare against origin/main (restore afterwards)
git checkout origin/main -- src/main/agents/agentStateBroadcast.ts
SOTTO_PERF_BENCH=1 npx vitest run tests/perf/agentStateBroadcastHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept -t "benchmarks"
git checkout HEAD -- src/main/agents/agentStateBroadcast.ts
```
