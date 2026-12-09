# Client identity copy-on-write and key parsing - December 8, 2026

`mapHostReferences` and `parseHostEntityKey` (`src/shared/clientIdentity.ts`) sit on every streaming thread-detail
delta in `desktopHostRouter.ts`, every command route and validation (`ipcCore.ts`, `preload/index.ts`,
`desktopHostRouter.ts`), and every wrapped preload response in `src/preload/hostClientBridge.ts` (`gitChanges.review`,
`files.list`, `subagents`, `browser`, and friends). `projectClientAgentState` projects host snapshots on every
broadcast. Before this change, those paths repeated avoidable allocations:

- `mapHostReferences` called `Object.entries`, `.map()`, `Object.fromEntries`, and `Object.prototype.toString.call`
  on every object and array in the tree, deep-cloning every nested object and array even when zero host references
  changed (or only a top-level `threadId` changed).
- `parseHostEntityKey` ran a regular expression and allocated a match array on every bare or host-keyed ID.
- `projectClientAgentState` and its `samePlainData` helper allocated `Object.keys` arrays per compared object, and
  `projectThreads` built its fallback position map via `before.map((item, index) => [item.id, index])` (allocating
  `N + 1` temporary arrays when a thread shifted position).
- `hostClientBridge` allocated a new argument array with `args.map(...)` on every bridged call, even when no argument
  changed.

## What changed

- **Copy-on-write `mapHostReferences` (`src/shared/clientIdentity.ts`).** Primitives return immediately without
  property checks. Arrays and `[object Object]` records (fast-pathed on `Object.prototype` / `null` without
  `Symbol.toStringTag`, falling back to `Object.prototype.toString.call` for class instances, cross-realm objects, and
  custom `Symbol.toStringTag`) iterate in place with `for...in` / index loops and allocate a shallow copy only when a
  field or element changes (`!Object.is(mapped, child)`). Unchanged subtrees, opaque fields, `NaN`, sparse array holes,
  and non-plain values keep exact identity; copied null-prototype objects now preserve their `null` prototype.
- **Allocation-free `parseHostEntityKey` (`src/shared/clientIdentity.ts`).** Checks length (`>= 43`), case-insensitive
  `host:` prefix (including Unicode long-s `\u017f` under `/iu`), colon and dash offsets, and ASCII hex digits directly
  before slicing `{ hostId, id }`, matching the prior `/iu` regex across every Unicode code point without running the
  regex engine.
- **Zero-`Object.keys` projection (`src/shared/clientIdentity.ts`, `src/preload/hostClientBridge.ts`).** `samePlainData`
  and `projectClientAgentState` iterate own properties with `for...in` and `Object.hasOwn` instead of `Object.keys`
  (comparing own enumerable entries regardless of key order while keeping `===` primitive semantics), `projectThreads`
  populates its fallback position map in a plain loop, and `hostClientBridge` reuses `args` when no argument changed.
- **Work-count guards and paired benchmark (`tests/perf/clientIdentity.perf.test.ts`, `tests/unit/shared/clientIdentity.test.ts`).**
  CI always verifies copy-on-write reference identity, zero `Object.entries`/`Object.fromEntries` calls in
  `mapHostReferences`, zero `Object.keys` calls in `projectClientAgentState`, and regex parity for
  `parseHostEntityKey`; wall-clock timing runs only when `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`eb4ef6a81`) | After (`perf/client-identity-copy-on-write`) |
|---|---:|---:|
| `Object.entries` / `Object.fromEntries` calls per `mapHostReferences` (12-file × 30-line diff) | 385 each | 0 |
| Nested `files` array identity preserved on `gitChanges.review` through `hostClientBridge` | no (cloned whole) | yes (`===`) |
| `Object.keys` calls in `projectClientAgentState` (top/host fields + `samePlainData`) | 2 per compared object + 2 | 0 |

## Paired benchmarks (`tests/perf/clientIdentity.perf.test.ts`)

Measured on Windows (`win32`, `--maxWorkers=1`), medians (min–max) over 7 runs after 1 warm-up on `origin/main`
(`eb4ef6a81`) versus `perf/client-identity-copy-on-write`:

| Scenario | Before (`eb4ef6a81`) | After | After / before |
|---|---:|---:|---:|
| `mapHostReferences` on 40-file × 120-line git diff response (×20) | 30.42 ms (28.73–33.93) | 4.27 ms (4.11–5.31) | 0.14 |
| `mapHostReferences` on streaming `detail-delta` (×5,000) | 2.21 ms (2.04–2.40) | 0.56 ms (0.45–0.68) | 0.25 |
| `parseHostEntityKey` on 50% bare / 50% host-keyed IDs (×50,000) | 2.40 ms (2.28–2.93) | 1.72 ms (1.45–1.90) | 0.72 |
| `projectClientAgentState` on 1,070 shifted threads + rebuilt fields (×20) | 1.36 ms (1.31–1.87) | 1.23 ms (1.01–2.93) | 0.90 |

## Re-run

```powershell
npx vitest run tests/perf/clientIdentity.perf.test.ts tests/unit/shared/clientIdentity.test.ts tests/unit/preload/hostClientBridge.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/clientIdentity.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
