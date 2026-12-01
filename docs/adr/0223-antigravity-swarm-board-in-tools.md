# Antigravity swarm board in Tools

## Status

Proposed November 30, 2026. Gated as an Owl feature (`antigravity-swarm-board`, `sentToStable: false` in `src/shared/owlFeatures.ts`, per [ADR-0072](0072-sotto-owl-is-a-windows-preview-release-track.md)). Extends [ADR-0212](0212-antigravity-is-a-thread-provider-run-as-t3-code-runs-it.md) (Antigravity as a thread provider) and [ADR-0025](0025-host-protocol-v1.md) (host protocol v1 optional desktop features).

## Context

Google Antigravity's native `/swarm` runs a coordinator conversation alongside multiple detached worker conversations collaborating over a shared message board. While a swarm runs inside a Sotto Antigravity thread (either locally or on a paired host such as `forge`), `agy` writes structured swarm state under Sotto's own Antigravity app-data folder (`brain/<conversationId>/.system_generated/swarm/`):

- `swarm.json` — swarm metadata (`version`, `backend`, `swarm_id`, `created_at`).
- `members.json` — swarm title, member roster (`conversation_id`, `role`, `phase`, `desired_state`, `wake_mode`, `killed`, `model`, `applied_model`, `workspace_mode`, `last_read_seq`, `wait_since`, optional `channels`).
- `plan.json` — coordinator's Overview plan (`goal: { title, line }`, `tasks: Record<member, summary>`, `threads: [{ id, title, goal, tasks }]`), per Antigravity's `swarm_pane` skill.
- `board.jsonl` — chronological append-only message board (`seq`, `agent`, `text`, `time`, optional `kind`, `channel`), including worker-flagged `Screenshot: <absolute path> | <caption>` timeline entries pointing to raster images saved under a member's own `brain/<memberConversationId>/` folder.

Without a dedicated Swarm Board surface in Sotto, users running `/swarm` can only see raw coordinator tool calls in the transcript and cannot inspect worker states, work groups, board messages, or visual verification screenshots—especially when the swarm runs on a paired host.

## Decision

**1. Dedicated `Tools › Swarm` surface and quiet thread header badge (Phase 1: read-only visibility).**
- **Tools rail:** An Antigravity thread shows a **Swarm** tab in the right-side Tools panel while `antigravity-swarm-board` is enabled. Non-Antigravity threads never show it, keeping their Tools rail unchanged. A live indicator dot marks the tab while any swarm member is `working`.
- **Thread header badge:** An Antigravity thread with an active or recorded swarm shows a quiet header button (`Swarm · N working` or `Swarm · N members`) beside Tools, modeled on `PeerCoordinationHeaderBadge` (ADR-0216). Pressing it opens `Tools › Swarm` for that thread.
- **Surface content:** Three focused views inside `Tools › Swarm`:
  - **Overview:** Swarm goal and progress strip, structured work groups from `plan.json` with derived group statuses, live member roster (active workers + collapsible killed workers with model, workspace mode, state, task, and latest activity), and a screenshot preview strip when screenshots are present.
  - **Board:** Chronological shared message board feed with `@mention` highlighting, `[done]` and `brief` tags, member and channel filtering, and collapsible long posts.
  - **Timeline:** Lazy-loaded screenshot thumbnails and an accessible full-size lightbox preview when workers flag `Screenshot:` lines.
- **Phase 1 boundary:** The Swarm Board is strictly **read-only**. Interactive board controls (posting directly to the board, killing workers, or switching worker models outside the coordinator chat) are intentionally deferred so all swarm authority remains with the user's conversation and [ADR-0004](0004-authority-in-policy-records.md) stays intact.

**2. Disk-first reader with live ACP fallback (`src/main/agents/antigravitySwarm.ts`).**
- Reads `.system_generated/swarm/` files directly from Sotto's own Antigravity app-data folder (`antigravityFolders(directory).appData`) using the thread's recorded `antigravitySessionId`.
- Merges or falls back to live ACP `swarm` and `post_message` tool call activities on the thread when `plan.json` or `members.json` have not been written yet.
- Runs on-demand when the Swarm Board or header badge reads it—never adding per-token work or cloning to main's streaming update path.

**3. Security and containment.**
- Every disk read enforces non-symlink plain-file checks, strict `realpath` containment inside `<appData>/brain/`, and hard byte caps (`swarm.json` 64 KiB, `plan.json` 256 KiB, `members.json` 512 KiB, `board.jsonl` tail 4 MiB, newest 200 messages).
- Raw host filesystem paths are never exposed in the board payload. Flagged `Screenshot:` entries receive an opaque SHA-256-derived `screenshotId`; loading an image (`antigravity-swarm-image`) resolves the entry server-side from the thread's own swarm records, verifies `realpath` containment strictly inside `<appData>/brain/<memberOrCoordinatorConversationId>/`, verifies non-symlink plain file + size `<= AGENT_MAX_IMAGE_BYTES` + raster magic bytes (PNG, JPEG, GIF, WebP only; no SVG), and returns a bounded data URL.
- Never reads or logs `acp_token.json`, credentials, or files outside the swarm's own conversation folders.

**4. Paired-host support (`antigravity-swarm-board` host protocol feature).**
- Extends host protocol v1 cleanly with two desktop-only read-only requests: `antigravity-swarm-read` and `antigravity-swarm-image` (guarded by the per-peer `oneAtATime` large-read guard).
- A headless host advertises `antigravity-swarm-board` only when its own `antigravity-swarm-board` Owl answer is enabled and only to recorded desktop clients.
- Older hosts or disconnected hosts degrade gracefully with plain-English notices in `Tools › Swarm` and never receive unsupported protocol operations.

## Consequences

- Users can monitor local and paired-host Antigravity `/swarm` sessions live beside the coordinator transcript without cluttering the chat stream.
- Stable builds show and run none of the Swarm Board until Zach sets `sentToStable: true` in `src/shared/owlFeatures.ts`.
- Terminology remains distinct from Sotto's delegated **worker swarms** (ADR-0162): the Glossary names this surface **Swarm board**.
