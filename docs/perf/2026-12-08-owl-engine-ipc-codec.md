# Owl out-of-process engine IPC codec and framing - December 8, 2026

Every streaming agent-state push (`shell:sendToMain`), thread-detail read, git-changes diff, and browser tool call on
Sotto Owl crosses the local OS pipe in `src/main/engine/transport.ts` (ADR-0210). At the owner's thread count (1,070
threads, ~501 KB per push), that path repeated avoidable copies, buffer scans, and tree walks:

- `encodeEngineFrame` allocated one UTF-8 `Buffer` via `Buffer.from(JSON.stringify(message), 'utf8')`, allocated a
  second buffer 4 bytes larger, and copied the full payload with `body.copy(frame, 4)`.
- `EngineFrameDecoder` removed consumed chunks with `Array.prototype.shift()`, allocated a `4 + length` buffer just to
  strip the 4-byte header with `.subarray(4)`, allocated a 4-byte scratch buffer on split headers, and scanned every
  received payload with `payload.includes(BINARY_BOX_MARKER)` — even on `push`, `res-chunk`, `hello`, error responses,
  and JSON-only RPC responses that never decode binary boxes.
- `JSON_ONLY_RPC_METHODS` omitted several strictly-JSON engine and shell RPC methods (`engine:gitChangesCall`,
  `engine:hostedGitChangesCall`, `engine:hostedBrowserCall`, `shell:browserCall`, and friends), causing `encodeRpcValue`
  to walk every object before `JSON.stringify` walked it again, and `PendingRequest` did not record `jsonOnly` to skip
  response scanning.
- `encodeRpcValue` and `decodeRpcValue` ran `instanceof Uint8Array`, `Array.isArray`, and prototype checks on every
  primitive leaf, and `decodeRpcValue` (plus `remoteEngine.ts`'s `threadMediaPart`) copied decoded `Buffer`s into a
  second `Uint8Array`.

## What changed

- **Single-buffer frame encoding (`src/main/engine/transport.ts`).** `encodeEngineFrame` computes `Buffer.byteLength`
  from the serialized JSON string, allocates one `4 + byteLength` buffer, writes the 4-byte big-endian length header,
  and writes the UTF-8 payload directly at offset 4 with zero `Buffer.copy`.
- **Cursor-based frame decoding and selective binary scanning (`src/main/engine/transport.ts`).** `EngineFrameDecoder`
  tracks `(headIndex, headOffset)` with threshold compaction instead of `chunks.shift()`, reads split 4-byte headers
  without allocating, skips the 4-byte header without copying it, and runs `payload.includes(BINARY_BOX_MARKER)` only
  when `shouldScanBinary(parsed)` returns true. `EngineRpcConnection` tracks `jsonOnly` per pending request and skips
  scanning on `push`, `res-chunk`, `hello`, error responses, and JSON-only requests and responses.
- **Expanded JSON-only RPC list and faster binary codec (`src/main/engine/transport.ts`, `remoteEngine.ts`).** Added
  the verified strictly-JSON `engine:*` and `shell:*` RPC methods (leaving binary-carrying `shell:redrawPhoto` and
  binary IPC channels on the codec path). `encodeRpcValue` and `decodeRpcValue` short-circuit primitives before type
  checks, use copy-on-write for argument arrays, and wrap unpooled `Buffer`s (> 4 KiB) zero-copy into plain
  `Uint8Array`s via `bufferToOwnedUint8Array` (also reused by `threadMediaPart` in `remoteEngine.ts`).
- **Work-count guards and paired benchmark (`tests/perf/engineTransport.perf.test.ts`, `engineTransport.test.ts`).** CI
  always asserts zero `Buffer.copy` in `encodeEngineFrame`, zero binary-box scans on pushes/chunks/JSON-only RPCs, and
  single-pass property reads on JSON-only responses; wall-clock timing runs only when `SOTTO_PERF_BENCH=1`.

## Work counts

| Count | Before (`addf096e1`) | After (`perf/owl-engine-ipc-codec`) |
|---|---:|---:|
| `Buffer.prototype.copy` calls per `encodeEngineFrame` | 1 | 0 |
| `Buffer.prototype.includes` binary-box scans on `push`, `res-chunk`, `hello`, error `res`, and JSON-only RPCs | 1 per frame | 0 |
| Property reads per leaf on `engine:gitChangesCall`, `engine:hostedGitChangesCall`, `engine:hostedBrowserCall` responses | 2 | 1 |

## Paired benchmarks (`tests/perf/engineTransport.perf.test.ts`)

Measured on Windows (`win32`, Node 24.22.1, `--maxWorkers=1`), medians (min–max) over 7 runs after 1 warm-up on
`origin/main` (`addf096e1`) versus `perf/owl-engine-ipc-codec`:

| Scenario | Before (`addf096e1`) | After | After / before |
|---|---:|---:|---:|
| `encodeEngineFrame` (40 × 501 KB owner-scale pushes) | 72.98 ms (66.11–81.38) | 65.45 ms (58.45–72.85) | 0.90 |
| `EngineFrameDecoder` (40 × 501 KB pushes in 64 KiB pipe chunks) | 67.52 ms (59.74–80.11) | 57.38 ms (48.51–64.76) | 0.85 |
| `EngineRpcConnection` round-trips (20 × `engine:gitChangesCall` diffs over OS pipe) | 54.72 ms (45.13–64.05) | 41.18 ms (37.09–51.52) | 0.75 |
| `encodeRpcValue` + `decodeRpcValue` (10 × 12,000-row mixed payload + 256 KiB binary) | 14.87 ms (13.65–15.62) | 9.20 ms (8.75–10.41) | 0.62 |

## Re-run

```powershell
npx vitest run tests/perf/engineTransport.perf.test.ts tests/unit/main/engine/engineTransport.test.ts --maxWorkers=2
$env:SOTTO_PERF_BENCH = '1'
npx vitest run tests/perf/engineTransport.perf.test.ts --maxWorkers=1 --disable-console-intercept
```
