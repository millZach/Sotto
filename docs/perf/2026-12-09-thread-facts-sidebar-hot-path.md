# Sidebar threadFacts hot path - December 9, 2026

`threadDescriber`, `organizeWorkspace`, `listThreads`, `delegationTops`, `withoutDelegated`, `describeNeedsYou`,
`groupByStatus`, and `settledShelfRows` (`src/renderer/src/agents/threadFacts.ts`) run in the renderer sidebar on every
published shell update and on every keystroke in the search box across all retained threads (1,000+ at the owner's
scale). Before this change, every update repeated avoidable per-thread and per-comparison allocations:

- `listThreads` and `organizeWorkspace` called `query.trim().toLocaleLowerCase()` once per thread even on empty
  queries, allocated a 6-element array per row in `matchesThreadQuery`, built two full-size `Set`s (`matched` and
  `isListed`), and ran four separate `.filter()` passes per project (including an O(U × S) `!asleep.includes(row)`
  check when snoozed threads existed).
- `byActivity` required `{ activityAt, id }` object literals on both sides of every `.sort()` comparison in `folder`,
  `holdSettledRows`, `groupByStatus`, `snoozedShelfRows`, and `settledShelfRows`.
- `threadDescriber` called `host.providers.some(...)` and allocated a fresh `RowInputs` object on every unchanged
  thread, plus a full `rows` array even when no row changed.
- `delegationTops` and `withoutDelegated` allocated a full `parents` `Map`, `[id, parent]` tuples, and `waiting`/`working`
  maps even when no thread in the workspace was delegated, and allocated a `Set` for every 1-hop delegation.
- `describeNeedsYou`, `folder`, `groupByStatus`, and `settledAtOf` ran redundant multi-pass `.filter()`/`.reduce()`
  chains and allocated temporary arrays per row.

## What changed

- **Direct comparator and finite-max helpers (`src/renderer/src/agents/threadFacts.ts`).** Added `compareActivity`
  taking `(firstAt, firstId, secondAt, secondId)` directly (eliminating wrapper object allocations during sorting while
  preserving `localeCompare` tie-breaking) and `maxFinite2`/`maxFinite4` replacing temporary arrays in `describe`,
  `groupByStatus`, and `settledAtOf`.
- **Fewer allocations on empty queries and single-pass organization (`src/renderer/src/agents/threadFacts.ts`).**
  `listThreads` and `organizeWorkspace` skip `toLocaleLowerCase()`, `Set` construction, and filtering when `query` is
  blank; non-empty searches lower-case the query once and scan fields directly without per-row arrays.
  `organizeWorkspace` partitions open, snoozed, and settled rows in one pass (removing the quadratic `includes` check),
  `folder` computes `working`/`needs`/`activityAt` in one pass, `describeNeedsYou` returns `EMPTY_NEEDS_YOU` by
  identity when no row needs attention and computes `shown`/overflow counts in one pass, and `groupByStatus`,
  `snoozedShelfRows`, and `settledShelfRows` avoid `flatMap` and intermediate arrays.
- **Fast-path delegation and copy-on-write `threadDescriber` (`src/renderer/src/agents/threadFacts.ts`).**
  `delegationTops` and `withoutDelegated` short-circuit with zero map/set allocations when no delegated threads exist
  and avoid allocating a cycle-detection `Set` on 1-hop delegations. `threadDescriber` precomputes a
  `connectedProviders` `Set` once per update (instead of `host.providers.some(...)` per thread), skips `RowInputs`
  allocation on unchanged rows, and uses copy-on-write on the `rows` array.
- **Work-count guards and paired benchmark (`tests/perf/threadFactsHotPath.perf.test.ts`).** CI always checks zero
  `toLocaleLowerCase` calls on empty queries (with a non-empty positive control), `EMPTY_NEEDS_YOU` identity when
  nothing needs the user, and zero `host.providers.some` calls in `threadDescriber` (with a `describeThread` positive
  control and a provider-disconnect verification); wall-clock timing runs only under `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`91210876f`) | After (`perf/thread-facts-sidebar-hot-path`) |
|---|---:|---:|
| `String.prototype.toLocaleLowerCase` calls on empty query (`listThreads` + `organizeWorkspace`, 500 threads) | 1,001 | 0 |
| `host.providers.some` scans in `threadDescriber` on an unchanged update (500 threads) | 500 | 0 |
| `describeNeedsYou` when zero threads need the user | fresh object | `EMPTY_NEEDS_YOU` (`===`) |

## Paired benchmarks (`tests/perf/threadFactsHotPath.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`91210876f`) versus `perf/thread-facts-sidebar-hot-path`:

| Scenario | Before (`91210876f`) | After | After / before |
|---|---:|---:|---:|
| `organizeWorkspace` empty query on 1,000 mixed threads (×10) | 8.82 ms (5.77–10.43) | 4.20 ms (4.13–5.26) | 0.48 |
| `organizeWorkspace` search query on 1,000 mixed threads (×10) | 7.27 ms (6.84–7.98) | 5.68 ms (4.10–6.69) | 0.78 |
| `groupByStatus` on 1,000 open threads (×10) | 13.76 ms (12.76–14.40) | 7.78 ms (6.41–9.01) | 0.57 |
| `settledShelfRows` on 1,000 settled threads (×10) | 3.96 ms (3.64–4.46) | 2.23 ms (1.74–3.99) | 0.56 |
| `threadDescriber` updating 1 changed thread of 1,000 (×20) | 10.22 ms (9.38–12.36) | 6.53 ms (4.65–9.59) | 0.64 |

## Re-run

```powershell
npx vitest run tests/perf/threadFactsHotPath.perf.test.ts tests/unit/renderer/agents/sidebarOrder.property.test.ts tests/unit/renderer/agents/threadFacts.test.tsx --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/threadFactsHotPath.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
