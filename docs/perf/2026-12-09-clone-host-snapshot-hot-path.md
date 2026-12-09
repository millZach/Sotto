# Host snapshot cloning, sharing, and freezing hot path - December 9, 2026

`cloneHostSnapshot`, `clonePlainData`, `copyUnshared`, `copyOver`, and `freezePlainData`
(`src/main/agents/cloneHostSnapshot.ts`) sit on main and the headless host's publish, snapshot, detail, and
persistence paths (`activitySnapshots.ts`, `detailSends.ts`, `providerSwitch.ts`, `control.ts`, `savedAgentsText.ts`).
Before this change, every call repeated avoidable allocations:

- `cloneValue`, `copyValue`, and `freezePlainData` ran `Object.keys(value)` on every array (converting every numeric
  index of 1,000+ activity/thread arrays into string key arrays) and every object, and recursed into primitive fields.
- `copyOver` (`updateValue`) allocated an `Object.keys(fields)` array on every object (including brand-new objects with
  no prior shared hint and unchanged objects that reused their previous sealed copy), and recursed into primitives and
  already-shared subtrees.

## What changed

- **Separate array index loops and `for...in` object loops (`src/main/agents/cloneHostSnapshot.ts`).** `cloneValue`,
  `copyValue`, and `freezePlainData` now iterate plain JSON-shaped arrays by integer index and plain objects by
  `for...in` + `Object.hasOwn`, checking primitives and already-shared / already-frozen subtrees once before recursing
  into internal `*Object` helpers while preserving shared-reference aliasing, sparse array holes, key order, and own
  `__proto__` data properties. (`freezePlainData` assumes plain JSON-shaped arrays with indexed elements only, matching
  `cloneValue`, `copyValue`, and `updateValue`.)
- **Zero-`Object.keys` `copyOver` (`src/main/agents/cloneHostSnapshot.ts`).** `updateValue` fast-paths primitives and
  already-shared items inline without re-checking inside `updateObject`, copies new or reordered objects directly via
  `{ ...fields }` + `for...in`, and verifies exact own-key order against a prior shared object via a non-reentrant
  module scratch array (`sameOwnKeyOrder`, cleared in `finally` and capped to `MAX_SCRATCH_KEYS = 64` slots) without
  allocating `Object.keys` arrays.
- **Work-count guards and paired benchmark (`tests/perf/cloneHostSnapshot.perf.test.ts`, `tests/unit/main/cloneHostSnapshot.test.ts`).**
  CI always verifies zero `Object.keys` calls across `cloneHostSnapshot`, `clonePlainData`, `copyUnshared`, `copyOver`,
  and `freezePlainData` (with a positive control proving the spy fires), plus parity for own `__proto__`, integer-like
  keys, sparse arrays (including `copyOver`), and >64-key objects; wall-clock timing runs only under
  `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`307f46e5b`) | After (`perf/clone-host-snapshot-hot-path`) |
|---|---:|---:|
| `Object.keys` calls across all five functions (20 threads × 20 activities) | 3,434 | 0 |

## Paired benchmarks (`tests/perf/cloneHostSnapshot.perf.test.ts`)

Measured on Windows (`win32`, Node `v24.14.1` locally; CI pins `.node-version` `24.22.1`, `--maxWorkers=1`), medians
(min–max) over 7 runs after 1 warm-up on `origin/main` (`307f46e5b`) versus `perf/clone-host-snapshot-hot-path`:

| Scenario | Before (`307f46e5b`) | After | After / before |
|---|---:|---:|---:|
| `cloneHostSnapshot` on 50 threads × 40 activities (×5) | 4.78 ms (4.50–8.33) | 2.46 ms (2.07–5.13) | 0.51 |
| `clonePlainData` on 2,000 activity records (×5) | 3.99 ms (3.52–4.47) | 2.05 ms (1.95–3.12) | 0.51 |
| `copyOver` on 200 threads with 1 changed against sealed prior (×10) | 5.22 ms (5.06–5.65) | 3.05 ms (2.96–3.17) | 0.58 |
| `copyUnshared` on 2,000 activity records (×5) | 5.04 ms (4.88–6.59) | 3.28 ms (3.21–5.90) | 0.65 |
| `freezePlainData` on 2,000 activity records (×5) | 7.68 ms (2.18–39.74) | 5.17 ms (3.89–33.25) | 0.67 |

## Re-run

```powershell
npx vitest run tests/perf/cloneHostSnapshot.perf.test.ts tests/unit/main/cloneHostSnapshot.test.ts tests/unit/main/activitySnapshots.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/cloneHostSnapshot.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
