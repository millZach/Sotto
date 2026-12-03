# 5. Codex App Server provider adapter

October 8, 2026 amendment: [ADR-0068](0068-remove-voice-control-and-thread-management.md) ends supervision's automatic acceptance of URL elicitations and app-tool confirmations. Native decoding and the user's Continue/Decline answers remain; historical supervision attribution remains readable.

November 4, 2026 amendment (issue #2149): an MCP elicitation in a form mode whose requested schema has no fields, or one of OpenAI's two form spellings that sends no schema, is a **confirmation**. Codex sends its own MCP tool approvals and Computer Use's app access this way (Codex 0.166.0 `build_mcp_tool_approval_elicitation_request`), and its own client answers them with Allow or Deny. Sotto makes it a permission with **Allow once**, which sends `{ action: 'accept', content: {} }`, and **Deny**, which sends `{ action: 'decline', content: null }`, answered only by the user's explicit choice: words and `{}` are refused with "Choose Allow once or Deny." Its first line says what Codex is about to use where the server name says it (`node_repl` is Computer Use, `codex_apps` an app, any other server by its name), and Codex's own question follows. It pops up from the top of the composer the way a question does, and keeps Allow once and Deny: Zach's pick, November 4, 2026. A sign-in Codex takes through its own browser broker (`_meta.codex_approval_kind: 'browser_auth'`) is not a confirmation, since Allow from Sotto would send it no credentials: it stays a question answered in Codex, or skipped to decline. Codex sends no `request` body with an elicitation; the tool an approval is about is read from `_meta.tool_name` and `_meta.tool_params` when the asker names it, which Codex's own tool-call approvals do not, so a confirmation about Sotto's browser names the browser alone then.

Second November 4, 2026 amendment (issue #2154): a Codex form's fields are no longer limited to text. Sotto reads each field against the primitives Codex 0.166.0 forwards in a `form` (`McpElicitationPrimitiveSchema`, each closed to other keys, so a form with any other field is cancelled by Codex before it reaches Sotto): text, with its `minLength`, `maxLength` and `format`; a choice from `enum`, `enum` with `enumNames`, or titled `oneOf`; a `number` or `integer` with its `minimum` and `maximum`; a `boolean`; and an `array` of several choices from `items.enum` or titled `items.anyOf` (or `oneOf`) with its `minItems` and `maxItems`. OpenAI's two spellings go through the same reading. A boolean is asked as **Yes** and **No** and answered `true` or `false`; a number is typed in the ordinary text box, its range said under the question, and answered as a JSON number, refused in words such as "Answer with a whole number from 1 to 5."; several choices are answered as a JSON array. A default is said under the question ("Default: Yes.") and never chosen for the user, so an unanswered optional field is left out and the server applies its own. These are Zach's picks, November 4, 2026. A field outside these, such as an image picker, a `pattern` or an object, says "Sotto can't show this kind of field. Decline it, or answer it in Codex if your Codex app can.": Codex's own terminal client cannot answer numbers or several choices either. Codex does not check `content` against the schema, so Sotto's checks are the only ones before the server.

Amended October 6, 2026: standalone Chats was retired under ADR-0010. References below to personal chats, their provider connections and their voice or memory paths describe historical behavior; those paths are removed. Thread behavior and the remaining beta gates continue as described.

## Status

Accepted — 2026-09-10.

## Context

Ticket #20 implements section 10 and milestone M2 of the memory-first prototype spec v0.2. Threads belong to Sotto; the coordinator already reconciles uncertain commands by Sotto thread ID, message ID and request ID. Codex assigns its own thread ID, while `SottoThreadHost` reserves a separate provider session ID before dispatch. Changing the thread interface for one provider would spread a protocol detail into every adapter.

## Decision

**Use the native App Server protocol over stdio.** Codex CLI 0.154.0 provides thread creation, resume, streamed items, interruption and interactive requests directly. ACP would require an additional adapter for Codex; stream-json is the native route chosen for Claude, not the Codex thread service. A single child belongs to each connected `CodexAppServerHost`. JSON objects are framed by newline and validated with Zod. Native executable resolution and the filtered native environment are shared with `subscriptionCodex.ts`; no shell shim is launched. Endpoint and credential arguments are ignored by this provider. No prompt, protocol body, stderr text or secret is logged by the adapter.

**A project is a working directory.** Sotto records absolute project paths in `codex-projects.json` under Electron's user data folder and passes the selected path as `cwd`. Sotto's coordinator creates the directory before dispatch. The adapter does not discover Codex projects or attach unrelated provider sessions.

**Keep the existing thread interface and persist an adapter-owned alias.** `threads.json` retains the binding from Sotto thread ID to provider `codex` and the client-chosen provider session ID. `codex-threads.json` maps that client-chosen ID to `{ codexThreadId, projectId, cwd, title, modelId, createdAt, origins }`. Adapter snapshots and commands use only the client-chosen ID; the server-assigned Codex thread ID never crosses the adapter boundary. This is smaller than changing `SottoThreadHost`, `ThreadRegistry` or `AgentHost`, and keeps existing outbox reconciliation unchanged. The alias is saved before creation is reported, including a response received after the caller's timeout.

This adds an indirection to [ADR-0002](0002-sotto-owned-thread-identity.md): the thread registry holds the Sotto-chosen provider session ID, while the server-assigned Codex thread ID lives one hop further inside the adapter's `codex-threads.json`. A later feature that opens the underlying transcript asks the adapter rather than the registry. A rebind step on the thread interface was rejected because a late `thread/start` response would otherwise bind a second Sotto thread.

`origins` stores message/command IDs, a SHA-256 digest of each dispatched text, item/turn IDs when available, and a creation timestamp. It does not store prompt text. The origin is saved before dispatch; `clientUserMessageId`, returned `clientId`, and pending-dispatch digest matching preserve the coordinator's message ID through notifications and resume. A definitive rejection removes that pending origin. A timeout retains it for reconciliation. These metadata registries are local recovery data and are not a copy of the transcript.

**Coding threads keep tools and rollout persistence enabled.** Launch arguments are `codex app-server --stdio`, with `-c model_provider="openai"`, `-c approval_policy="on-request"`, `-c approvals_reviewer="user"`, and `-c sandbox_mode="workspace-write"`. One `threadPolicy` supplies the launch configuration and thread start/resume policy. Turn start uses only its approval policy and reviewer because its sandbox override is the distinct `sandboxPolicy` shape; creation specifies `ephemeral: false`, `historyMode: 'legacy'` and `allowProviderModelFallback: false`. We do not apply the reasoning client's disabled-feature list, empty execution environments or `history.persistence="none"`. Models come only from `model/list`. Discovery failure publishes no models and a plain snapshot error asking the user to check Codex and reconnect; creation rejects an unavailable model. Native Codex owns authentication and its existing configuration.

**Route requests into the attention queue and require explicit decisions.** Command and file approvals expose Allow/Deny and respond with `decision: 'accept'` only from an answer command with `approved: true`. Decline, skip, interruption and disconnect never approve; interruption and disconnect send decline/empty-answer responses to pending requests. Additional permission profiles are visible but can only be declined in this version; approving them produces guidance to answer in Codex. For `item/permissions/requestApproval`, the schema has no explicit decline form: an empty grant is the only refusal. The adapter sends `{ permissions: {}, scope: 'turn' }`. We never synthesize a broad permission grant or a persistent provider session grant.

User-input questions retain the JSON-RPC ID while pending. Before writing an answer, the adapter removes it from pending state and remembers the in-flight ID. Repeated answers are rejected, and interruption/disconnect cannot decline an answer already in flight, even after its write deadline. Reset clears in-flight IDs. Single answers become `{ answers: { questionId: { answers: [text] } } }`. An answer given on Sotto's question card sends each chosen option's label, then any typed words as `user_note: <text>`, the marker Codex's own clients use, so typed words never read as the option they spell; a question without choices takes typed words whatever its `isOther` says (November 4, 2026, #2155 and #2157). Multiple questions display numbered text and options, and accept numbered answer lines or a JSON object keyed by question ID. MCP form elicitations support every field Codex forwards, each answered in its own JSON type, and a form with no fields is a confirmation (November 4, 2026 amendments); explicit form answers use `action: 'accept'` and structured `content`. This is delivery of the user's answer, not a permission grant. URL elicitations expose Continue and Decline in Sotto. They remain questions, including app-tool confirmations: supervision on a managed thread may answer and accept them. This is the intended behaviour as of September 30, 2026, and is a specific exception to ADR-0004’s rule that supervision follow-ups approve nothing. The owner accepted that these confirmations may be accepted without the user seeing them first. Device-verification, unsupported structured fields and extension forms require an answer in Codex; disconnect sends `action: 'decline'`. `serverRequest/resolved` removes requests answered directly in the provider.

**Timeouts preserve uncertainty.** Every client request has a deadline (15 seconds by default); mutation timeouts return `{ accepted: false, uncertain: true }`. The response callback remains registered until its response or child exit so late creation aliases and message confirmations are still applied. The adapter does not retry mutations. A snapshot after uncertain prompt delivery reads the existing provider session with `thread/read`; a confirmed message carries the outbox message ID. A repeated pending creation or message dispatch is not sent again. Late `turn/start` responses cannot change a completed turn back to running. Response validation or pipe failure also retains uncertainty instead of asserting that the provider rejected a mutation.

**Resume a thread when it is opened, and read its turns once.** Amended for ticket #113. Load both registries at connect, but resume nothing there except the threads Sotto is already watching: the IDs a previous `observeThreads` named, plus personal chats, which have no other opening step and own their native request channel. Every `thread/resume` sends `excludeTurns: true`, so resuming carries the conversation and its status but no transcript, and costs the same for a long thread as a short one. Turns arrive from `thread/read` with `includeTurns: true` when a thread is opened and Sotto holds no history for it on this connection, and from the explicit reads that `refreshThread`, rewind and the guarded send path already make. A freshly created thread already holds its own empty history and is not read again. Observations open any known alias and ignore unknown IDs. A thread nobody opens costs nothing at connect, and connect no longer grows with the number or length of saved Codex threads.

The original decision resumed every known alias with its turns at connect, which shipped every turn of every thread on every start. A saved thread whose rollout is missing now reports that when it is opened rather than at connect, and input typed into an unopened thread stays buffered until Sotto opens it. The provider's reported runtime status is authoritative: resume restores conversation state, not processes killed with the previous App Server. Unexpected child exit publishes `connected: false` so AgentControl's existing reconnect path can recover. Stdout lines are bounded to 128 MiB and the queued frame backlog to 256 MiB, allowing legacy history to echo screenshots from multiple sends and steers; stderr is counted and discarded with a 1 MiB cap per one-second window (amended October 1, 2026, #532, across all four provider transports). Steady diagnostics do not exhaust a lifetime allowance. Disconnect ends stdin after denials and force-kills a child that does not exit; a shutdown barrier lets tests await process exit before removing temporary data.

**Detect takeover through the Codex session log.** `CodexSessionLogWatcher` searches `$CODEX_HOME/sessions/YYYY/MM/DD` for `rollout-*-<codexThreadId>.jsonl`, caches each path, and tails byte offsets on an unref'd interval. The default home is `process.env.CODEX_HOME` or `~/.codex`. Partial UTF-8 lines are retained; malformed or unrelated lines are ignored. Only `event_msg` user-authored entries count: `item_completed` with `item.type` equal to `UserMessage` or `user_message`, or `payload.type: 'user_message'`. `response_item` user messages may contain injected instructions and never cause takeover.

An authored receipt is suppressed only when its explicit client ID and text digest match a dispatched Sotto message. Legacy rows without a client ID stay unowned until complete turn history corroborates their identity; repeated text alone cannot hide native input. Foreign input becomes a user message with its rollout item ID (or a stable ordinal/text hash) and no command ID. This includes image-only input, whose text is empty. AgentControl sees fresh input outside `assignment.ownMessageIds` and changes the assignment to manual. Selecting or resuming a provider session without typing does not itself transfer authority. Polling avoids Windows `fs.watch` append reliability issues; snapshot and guarded send also call `pollSessionLogs()` before acting. The watcher and shared text extraction live in `codexSessionLog.ts`.

Rollout evidence from Codex 0.154.0 on this machine was inspected by entry types only: one user prompt produced exactly one `event_msg` with `payload.type: 'item_completed'` and `payload.item.type: 'UserMessage'`, no `event_msg` with `payload.type: 'user_message'`, and two `response_item` entries with `role: 'user'`. The latter remain ignored. No real rollout text was read or copied; alternate authored-entry spellings are covered by synthetic fixtures.

The adapter has not been run against a real `codex app-server` process. Every protocol claim rests on the generated JSON schema of Codex 0.154.0 plus the fake. The schemas generated by `codex app-server generate-json-schema --experimental --out <a temporary directory>` were rechecked locally, including `ServerRequest.json`, approval/input/elicitation responses, MCP form params and `TurnStartParams.json`. The generated `ClientRequest.json`, `ClientNotification.json`, `ServerRequest.json`, `ServerNotification.json`, the v1 initialize schemas, v2 request/response/item schemas, and root approval/input/elicitation schemas are authoritative for this adapter. The protocol reference is <https://learn.chatgpt.com/docs/app-server>.

The fake now validates replies to the server requests it raises using hand-written checks against the generated schema's required keys, decision/action values, answer maps and permission object/scope shapes. It records a malformed reply's method, ID and reason in `violations.jsonl`, then forwards resolution so tests do not hang. Fixture request inspection and cleanup throw with those reasons. The fake does not require generated files at test runtime.

Exact names used:

- Client requests: `initialize`, `model/list`, `thread/start`, `thread/resume`, `thread/read`, `turn/start`, `turn/interrupt`; client notification: `initialized`.
- Server notifications: `thread/started`, `turn/started`, `turn/completed`, `item/started`, `item/completed`, `item/agentMessage/delta`, `error`, `serverRequest/resolved`. There is no generic `item/updated` notification in this generated schema.
- Handled server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`. Other generated server requests (`account/chatgptAuthTokens/refresh`, `applyPatchApproval`, `attestation/generate`, `currentTime/read`, `execCommandApproval`, `item/tool/call`) receive an unsupported-request JSON-RPC error.

## Follow-up: clarification questions during work

September 23, 2026: enable `features.default_mode_request_user_input` on Sotto's thread start and resume configuration, preserving browser configuration and reasoning effort. The installed Codex CLI 0.156.1 exposes this feature but leaves it off by default. Its generated protocol includes `item/tool/requestUserInput` with `isBlocking`; Default mode can deliver a question without stopping the turn. The same question request and user-answer path already serve Sotto's question panel. Agent prose alone is not a structured request.

Sotto's developer instructions direct actionable clarification questions through `request_user_input`, including free-text questions and questions asked while independent work continues. This applies to project threads and personal conversations, including resumed ones. It does not change collaboration mode, approval policy, the user's global Codex configuration, or permission handling. Native questions still need an explicit user answer; a recommendation grants nothing. The feature is under development in the native client, so future compatibility changes require verification against that client's protocol.

For project threads, `developerInstructions` replaces the native configured value. Before starting or resuming, Sotto reads the effective `developer_instructions` with `config/read` scoped to the working directory and appends its question guidance. It retains only that field, without logging or persisting the config response. An unreadable or malformed response stops the operation before new work is sent and leaves creation retryable. Personal conversations retain their existing Sotto-owned instructions and untrusted memory context.

Evidence: the installed feature catalog and generated schemas, the [App Server reference](https://learn.chatgpt.com/docs/app-server), and OpenAI's `request_user_input_default_mode_forwards_non_blocking` protocol test. Scripted adapter tests establish Sotto's configuration and answer routing, not whether a live model always chooses the tool. See [verification](../verification/codex-questions-thread-agents.md).

## Follow-up: changing loaded thread settings

September 19, 2026: `thread/resume` is not a settings update for an already-loaded thread. Codex 0.155.1 can return the existing effort unchanged, and an unmaterialized thread has no saved rollout to resume. Change model, effort and permission settings with `thread/settings/update`. Its empty acknowledgement alone does not confirm effective settings; also require the matching `thread/settings/updated` notification, mapping `effort` and `sandboxPolicy` to the adapter's existing settings comparison. Both request and notification shapes were checked against the installed client's generated schemas. A live synthetic thread passed High → Ultra → High → Ultra with both approval-required and Auto permissions, without a model turn.

Register confirmation before dispatch and await it outside the serial frame callback. Retain unconfirmed intent across timeouts and reconnects; reconciliation only observes settings and never resends an update. A valid mismatch affects the thread, not the shared transport. An explicit replacement can resolve it, and a rejected replacement retains the previous intent. A native notification can only confirm the exact recorded choice; it cannot create permission authority.

## Follow-up: Codex screenshots

September 19, 2026: derive image support from each `model/list` entry's `inputModalities`, with the documented `text` and `image` default for older catalogs that omit it. Catalog discovery follows every page before publishing the models; repeated cursors fail the catalog read. Explicit text-only entries remain unsupported. Send and steer both pass validated screenshots as native `image` inputs with data URLs. The shapes and default were checked against Codex 0.155.1's generated `ModelListResponse`, `TurnStartParams` and `TurnSteerParams` schemas and the [App Server reference](https://learn.chatgpt.com/docs/app-server).

Durable origins retain attachment references only; preview bytes remain in Sotto's existing preview store under its history retention rules. Receipts use the explicit client message ID and existing turn identity reconciliation. Rollout observation also recognizes image-only authored input; a matching client ID and digest suppress an own receipt, while legacy rows without client identity stay unowned until complete history corroborates them. No image content or prompt text enters an adapter log.

The larger stdout history budget stays bounded and is accumulated in linear time. Legacy whole-history responses beyond 128 MiB remain a limitation pending paginated history. Authored rollout lines allow one complete 20 MiB image batch encoded as base64, plus 1 MiB for metadata. Tests cover maximum-size input, accumulated images across sends and steers, reconnect, uncertain delivery and native image-only takeover. See [verification](../verification/codex-screenshots.md).

## Follow-up: Claude and Grok adapters

Tickets #22 and #23 extend the same Sotto-owned identity and adapter contract to Claude Code stream-json and Grok Build ACP. Provider selection retains T3 as the legacy default. The shared contract decodes each provider's actual recorded protocol for prompt acknowledgement, resume and permission decisions; a process-owned turn restores as idle after that process exits. The original consequences below describe the Codex decision at the time it was made. Removing T3 remains separate work in #24.

## Follow-up: the newest-turn check before a send

September 26, 2026, ticket #324. A send used to read the whole transcript with `thread/read` and `includeTurns: true`, apply it and save it before `turn/start`, only so that input typed in another Codex process could not be answered by a stale reply. Against the fake app-server that read grew from about 30 ms at 50 turns to 2.7-5.3 s at 2,000, and most of it was Sotto applying the reply rather than Codex sending it (`docs/perf/2026-09-26-codex-send-read.md`).

Every read made immediately before a send now asks first for the newest turn alone: `thread/turns/list` with `limit: 1`, `sortDirection: 'desc'` and `itemsView: 'full'`. That covers the adapter's own read before `turn/start` and the personal-chat send's read before it resumes the chat's instructions. It also covers the coordinator's read before a manual send from the Threads page, a coordinator draft send, a supervision follow-up and a queued follow-up (the last added October 6, 2026, #764, when the checkpoint hook stopped reading the thread again). The coordinator asks for the check by passing `{ beforeSend: true }` to `AgentHost.refreshThread`. Every wrapping host hands it on. Since #765 the coordinator's read stands for the adapter's own, so a send makes the check once, and Claude and Grok honour the purpose too ("Amendment: one read before a send" below).

The check passes only when the newest turn is the one Sotto already holds, has ended, says it carries the full items, and reconciles onto exactly the messages Sotto already has. Then nothing was added to or taken from the transcript since Sotto last read or streamed it, and a whole read would change nothing the send checks. The send applies that one turn, saves, and goes on to the same `expectedLastUserMessageId`, status and request checks as before. The match is decided on copies of the turn's message identities and of the origins, with the same reconciliation applying the turn runs, and only a turn that matches is applied. A turn that does not match leaves the thread as it was for the whole read to find.

Anything else reads the whole transcript, as it always did. This is the full list, and the condition in `confirmNewestTurn` is the same list in code:

- a thread not yet read on this connection;
- work or a request in flight, or delivery that is uncertain;
- a settings change, rewind or compaction not yet confirmed;
- session-log input not yet shown;
- a newest turn Sotto does not hold, one still running, or one Sotto rewound;
- a reply that does not say it carries the full items, or a message Sotto cannot match;
- a reply that arrived after the thread moved on;
- any refusal, or no reply in time. A reply that comes later is dropped, as a late whole read is.

A paginated thread was on this list too until November 18, 2026 (the amendment of that date below).

A refusal that says Codex does not have the request, or does not know a value the request sends, stops Sotto asking on that connection: JSON-RPC's "method not found", or the invalid request naming an unknown variant that 0.157.1 sends for either. The check sends the same values every time, so such a Codex would refuse every send's check and each would cost a whole read on top. Any other refusal is asked again on the next send.

This is not a cache. Nothing is trusted because of when it was read, and the session log is still polled before the check and again before `turn/start`. Since #765 the coordinator's check stands for the adapter's, for the one send it was made for and only while the thread has not moved ("Amendment: one read before a send" below). The coordinator's reconciliation read after Codex accepts a send happens only when Codex's own echo has not already settled the send; since #765 it asks the workspace for what it holds before reading whole.

The evidence is the installed Codex CLI 0.157.1. Its generated schema has `thread/turns/list` without `--experimental`, newest first by default. Against a throwaway `CODEX_HOME` with a legacy thread and no model turn, the request works on a legacy thread; its newest turn has the same turn ID, item IDs and status as the last turn of `thread/read`, and both are stable across reads; and on a thread this app-server has resumed, both see a turn written to the session file from outside, which is what another Codex process does. The thread's `updatedAt` did not move when that turn was written, so it could not stand in for either request. Rewind, reconnect, opening a thread, a snapshot after uncertain delivery and a pending settings change still read the whole transcript.

## Consequences

- The shared adapter integration contract exercises create, prompt, streaming, status, cancel, questions, permission decisions, skipping, takeover with stale-reply rejection, uncertain delivery and restart. Every check runs against a real child process speaking the fake Codex protocol; the in-memory `FakeProviderHost` skips only transport uncertainty and durable restart because it has neither seam. AgentControl-level tests additionally cover the outbox, attention queue and manual takeover. These tests do not claim a live paid coding turn was run.
- Claude and Grok still need provider adapters, native request mappings, persistence, takeover handling and fixtures passing the same contract. The Threads page still needs provider selection, provider-specific presentation and access to underlying transcripts. Existing T3 labels remain for the integrator's UI work.
- Provider choice defaults to `t3` for existing saved configurations and is selected at connect time, after configuration restoration. Both adapters share the thread registry. The E2E host remains unwrapped. An omitted provider in a configuration patch cannot reset the selected provider. Changing the provider or its server is refused while assignments or outbox items exist; otherwise it disconnects the active provider and selects the new one on the next Connect. Only an endpoint change clears the T3 credential.
- Foreign Codex thread discovery is intentionally absent. If the process dies before Sotto receives a `thread/start` response, an orphaned provider thread and an unresolved Sotto binding can remain; an alias cannot be reconstructed from an unknown server ID. Never repeat creation blindly to repair this window.
- Takeover depends on rollout persistence and the documented event shapes. Missing/locked logs delay detection. Digest matching cannot distinguish an identical externally typed prompt from a pending Sotto dispatch or its consecutive duplicate entries. Suppression lasts until a different authored-text digest arrives. The watcher scans historical entries on restart and stable IDs prevent already-seen input from being fresh. No live session log content was printed or copied during implementation.
- A turn read is still whole: Codex 0.154's generated schema offers no turn range or page size for legacy history, so Sotto cannot ask for the last N turns of a long thread. Windowing that read waits for the paginated history mode below; until then the bound on one read is the adapter's 128 MiB frame cap. Background rollout polls still read 1 MiB at a time; a complete authored image row may span polls. Amended September 26, 2026: Codex 0.157.1 has `thread/turns/list`, which pages legacy history too, and a send now uses it for its newest turn alone (the follow-up above). Opening a thread and every other read are still whole.
- Recovery metadata grows with dispatched message identities. Paginated history, history compaction, foreign discovery, richer MCP forms, and safely presenting/granting additional permission profiles are later work. This adapter requests legacy history so resume/read can hydrate turns without a pagination implementation.


## Amendment: completed user receipts (September 29, 2026)

Codex 0.159 stores the client identity on `item.client_id` for completed user items. The watcher checks it as well as the envelope identity, suppressing an own receipt only when its digest agrees and the two identity fields do not conflict. Complete native identity reconciliation handles receipts without client IDs. Older duplicates already saved in the event store are repaired conservatively as described in ADR-0016. Distinct native IDs, ambiguous IDs and different content remain separate messages.

## Amendment: refresh changed MCP configuration before a turn (October 5, 2026)

Codex desktop can change its native computer-use pipe when it restarts, writing the new path in the global `config.toml`. An already loaded thread's app-server retains the earlier MCP configuration. Starting another turn on that process can then fail to reach the running desktop.

Before a new prompt is recorded or sent, Sotto compares the global config file's metadata with the metadata captured before that thread's app-server started. A change sends `config/mcpServer/reload` to that app-server and waits for its acknowledgement. This API has no params and returns an empty object in Codex 0.160.0's generated protocol. Sotto records the new metadata only after success. It reads no config body, logs no path or value, starts no watcher and changes no permission mode.

This check also precedes a steering prompt within an active turn. Codex 0.160.0 refreshes dirty MCP state before preparing subsequent tool calls; it need not end the turn first. Sotto keeps its existing steering validation after the awaited refresh, so a turn that ended or changed meanwhile cannot receive a stale steering prompt. A tool call already executing is not restarted or replayed.

Each thread's app-server owns its comparison and any pending refresh. Other threads keep their turns and request channels. A failed refresh leaves the prompt unsent and retryable, including a lost acknowledgement: uncertainty about a tool refresh is not uncertainty about prompt delivery. Sotto neither repeats a prompt nor retries a computer-use action. JSON-RPC method-not-found, or an invalid request naming this method as an unknown variant, disables automatic refresh for that process; older clients can still send ordinary prompts. A fresh app-server checks support again.

File metadata is a change signal, not a parser or a promise that every config edit changed MCP settings. An unrelated global config edit may cause one reload. Project config files are outside this check. See [the verification note](../verification/codex-computer-use-refresh.md) for the regression and live evidence.

The metadata probe is best effort. A missing file is a known state; another stat failure leaves the change signal unavailable and does not block runtime creation, a send or steering. The last successful metadata remains intact, so a later successful probe can still detect a change. This differs from a reload request that fails after a change was detected: that failure keeps the prompt unsent and retryable.

## Amendment: one read before a send (October 5, 2026, #765)

A send from the Threads page read its thread four or five times. The coordinator read it before the send, and so did the checkpoint hook. The adapter read it at the start of the send; Claude did that twice, building a whole snapshot each time and throwing it away. The adapter read it again just before the prompt went out. When the echo had not yet been published, the coordinator read it whole after the provider accepted. Grok also read every watched thread whenever the coordinator said which threads were on screen, which it does before every send, and the send waited behind that read. Every read through the workspace wrote `workspace.json` and published, whether or not it found anything.

**The read before a send stands for the adapter's first read.** The coordinator still reads the thread with `{ beforeSend: true }` immediately before it dispatches. The send is still written against what that read shows (`expectedLastUserMessageId`), so a turn another Codex process took back still lets the send go, as a whole read always did. The read now also names the message ID of the send it is for (`sendMessageId`). The adapter remembers that ID with how far the thread had moved (`readsBeforeSend.ts`):

- Codex, by its revision of the thread. Every notification that changes the thread's turns, items or requests moves it, and so does an entry in the session log. Settings and token-usage notifications do not.
- Claude, by the number of messages it holds for the thread.
- Grok, by how far it has read the thread's history.

Only the send with that message ID skips its first read, and only when the thread has not moved. The next command on the thread clears what was remembered, whatever the command is. So a send refused after the read leaves nothing for the next one. A queued follow-up is read the same way: since #764 the coordinator reads before dispatching one, naming its message, so it skips the adapter's read like any other send. A personal-chat send's own read before it resumes the chat's instructions names the send the same way. A Codex send therefore makes the newest-turn check once, in the coordinator's read, and again only when the thread moved after it.

**The recheck stays where the send can yield.** Between the read before the send and the prompt going out, the coordinator writes its outbox. The adapter saves the message's origin, starts or resumes the session and reads staged images. Someone can type into the session in that time. Claude and Grok still read what is new in the transcript or history once the origin is saved, just before the prompt goes out, the recheck (`CONTEXT.md`), and refuse a reply to an old last message there. Codex still polls its session log before `turn/start` and checks the same. On the success path Codex makes one read of the thread's history. Claude and Grok make two before the prompt, the read before the send and the recheck, and Grok reads its echo once after it.

What got weaker is the newest-turn check nearest `turn/start`. Since #764 that includes queued follow-ups, which the coordinator now reads for too. A turn another Codex process takes back is not seen if it happens after the coordinator's read and before `turn/start`. That was already true between the adapter's own check and `turn/start`. The window is now longer by everything between the coordinator's read and the adapter: the coordinator's outbox write, and in the desktop app the workspace's wait for the checkout, a reload of the skills catalog when skills are attached, the read of the thread's folder and branch, and the checkpoint hook. #762 measured Sotto's work before Codex hears a prompt at a median of 2.7 s and a p90 of 6.5 s, and this span is part of it, so the window can be seconds rather than milliseconds until #766 shortens it. #764 removed the checkpoint hook's read of the thread; its capture still runs in this window. Input typed in that window is still refused, by the session-log poll. This is accepted as the cost of one check per send; the issue asked for the check once "without weakening ADR-0005's follow-up", and this is the one way it does. It is the owner's to confirm.

A covered Codex send still waits for any read of the thread already in flight, as its own read would have queued behind it, so no read applies the thread across `turn/start`. When that read failed, or the thread moved while the send waited, the send reads for itself after all. So a thread Codex cannot read is refused with "Codex history could not be verified", as it was before.

**Claude and Grok honour the purpose.** Their read is split into bringing the thread up to date (`sync`: start the session when it has none, read what is new) and building the snapshot, which only `refreshThread` does. Codex's is split the same way. A Grok history read that found nothing new and moved no status publishes nothing. Grok reads a thread when it enters the watched set or has not been read on this connection, and leaves one that stays in the set to its poll.

**A read before a send that changed nothing writes and publishes nothing.** The provider switch publishes the read only when what the provider handed back differs from what it held. The workspace writes and publishes only when the read changed its state. Both compare structurally (`sameSnapshot.ts`). The frozen activity records an adapter hands back unchanged, and the message window the workspace keeps, make that a walk over small objects. Any other read writes and publishes as before.

**The read after an accepted send uses the echo already held.** A provider's echo of the sent message reaches the workspace as an event and can wait there for the end of its publish window. The coordinator now asks with `{ afterSend: true }`. The workspace answers that from what it holds without asking the provider, and the coordinator reads the thread whole only when the echo is not there. In a stack with no workspace, which tests compose, the Sotto thread host answers it from the adapter's snapshot instead. That read used to be the one that took Claude's transcript past a first send's echo. Claude records how far it has read its transcript only when a read reaches it, so a host stopped right after a first send had no record and read the transcript from its first byte when it started again, adding the prompt a second time. A Claude thread with no record now starts from what the history store holds, so the read from the first byte adds only what the store does not have.

The checkpoint hook's own read before a send was #764's, and #764 removed it. Devin's reads are #770's: a send to a Devin thread whose session Sotto holds reads no replay first unless a dispatch is still unconfirmed, and confirms a turn taken on its stream by one read of its own once the turn ends ([ADR-0017](0017-devin-native-provider-data-policies.md)'s October 6 amendment). A Devin read through the workspace benefits from the last two paragraphs like any other. [ADR-0007](0007-native-thread-retirement-and-refresh.md) points here, since its send validation and confirmation reads are the ones that changed. Measured in `docs/perf/2026-10-05-one-read-per-send.md`.

## Amendment: fewer writes before a send and between frames (October 6, 2026)

Issue #767. A send rewrote whole stores in series before the provider heard it, and Codex held every frame carrying a turn or a message behind a rewrite of `codex-threads.json`. What each guarantee needs is now written, and nothing else in front of the prompt. The coordinator's half, one write of `agents.json` per send, is [ADR-0058](0058-a-prompt-sent-at-once-is-saved-by-its-outbox-write.md).

- **An origin is still durable before the prompt is written.** Codex keeps writing its origin into `codex-threads.json` before `turn/start`, as above. Claude Code records a new origin as one synced line of `claude-origins.jsonl` beside `claude-threads.json` rather than rewriting every thread's record for it. Each time the adapter writes `claude-threads.json` whole it clears that journal, whose origins the write then holds, and it reads the journal back over the store when it connects and folds it in. The journal and the store are written in one order, so a clear never removes a line the store does not hold, and any journal is cleared on connect, so a line a crash cut short is always the last. Such a line belongs to a prompt that was never written, and is skipped. A clear is tidying, not what keeps a removed origin out. Every whole write moves a journal generation on and stamps it on each project thread's record in `claude-threads.json` (a retired personal record is kept exactly as it was read), each journal line carries the generation it was appended under, and connect folds only lines of the store's generation or later. An older line was written before the store was, so the store holds its origin or dropped it on purpose, as a rollback does for a prompt the adapter refused to send at the last moment. So a clear that fails leaves a harmless journal and the write it follows still counts as saved, and an append that fails after its line was written is followed by a whole write, which moves the generation past that line. Without this, either case could bring back the origin of a prompt that was never sent; on a thread's first send, before Claude Code has a session file, that left the thread refusing to start. The generation moves on before the write rather than after it, so lines appended after a write that failed are newer than the store whichever way it failed. A fold that cannot be written still connects with the folded origins and leaves the journal for the next whole write. A store from before the generation has none and folds every line once; its next whole write stamps it. The stamp is on each record rather than around them so that an older build reads the store and drops the field.
- **Codex shows a frame's effect before it saves it.** A frame's message, turn or identity reaches the thread first; the save of `codex-threads.json` behind it is not waited for, and saves made while one is running share the next write. The responses to `turn/start` and `turn/steer` start their save in the frame queue too, and the send waits for it outside the queue, so the reply's frames behind the acknowledgement are not held; a failed save leaves that send uncertain, as a response that could not be applied does. What a crash between them can lose is identities the next read derives again: a reply's from its native item ID, a prompt's from its origin, which was saved before `turn/start`. A save that fails no longer stops the app-server; the next one carries the same state, and the next send's origin write, which a send does wait for, fails the send if the disk is still refusing.
- **The stores rewritten whole around a send and while a reply streams are written without indentation.** `claude-threads.json`, `codex-threads.json` (1.3 MB indented on the development machine, about 0.86 MB compact) and each provider's usage ledger are compact JSON, as `agents.json` is (ADR-0058). Every reader parses either form, so a file an older version wrote reads as before. A person reading one needs a JSON formatter.
- **The usage ledger is written at most once a second while a reply streams**, and at once when a turn ends or a compaction is recorded. It is serialized as the write starts rather than copied whole first.

## Amendment: a rollout is read each second only while its thread is in use, from where it was left (October 30, 2026, #992)

The takeover watcher above tailed every saved thread's rollout from its first byte at every connect. It read a megabyte of
each a tick until it reached the end, and then opened every rollout every second. On the owner's machine that was 394 MB
over 46 threads: 23.1 s of wall time and 36.6 s of main's CPU after each start, with the connect itself waiting 2.5 to
3.9 s on its share (#992). Zach decided on October 29, 2026 to check every second only threads open in a pane, working, or
watched by Watcher. Every other thread catches up when it is opened or sent to, and a thread he comes back to must not
open slower.

**Each tick reads only the rollouts in use.** Those are the rollouts of the threads the coordinator observes, of the
threads that are working by the reaper's rule, and of the threads whose app-server did anything since the last tick. A
rollout that leaves those is read once more on the next tick, so the last lines of its turn land, and a read that failed
is tried again on the next tick. The adapter's own reads, at connect and for its snapshot, read the rollouts in use and
any whose read failed, and wait on no other: another thread's rollout could only fill the messages that wait for it to
be opened, and opening reads it. A thread coming into view reads its rollout to the end at once, even while its session
still runs from an earlier look and opening it reads nothing more.

**A thread's rollout is read on from where it was left.** Each tail saves a rollout position: the start of the first line
it has not read whole, the file's identity, and what reading up to there gave. That is the user messages it already
reported and each turn's identity rows, the turn under way included. A tail restored from it holds exactly what one that
read the rollout from its first byte to there holds, so identity corroboration and takeover are unchanged. What a tail
holds stands for one file at no shorter a length: another file found in its place, while Sotto runs or at a later start,
or one that shrank, is read from its first byte again. A file is known by its whole 64-bit file ID, or by its creation
time where it has none; a position saved before IDs were read whole (#2145) may hold its ID rounded, and stands for the
file only when that rounded ID and its creation time both match. A rollout
gone from where it was is looked for again, and keeps its position where it is the same file. Opening or sending to a
thread reads on from its position, as its whole read before resuming always did, so it reads only what was written
since. Taking up a position costs a fraction of the read it replaces: 5 ms for a 20 MB rollout's position of 1 MB,
against 67 to 69 ms to read the rollout, and opening a thread reads its turns from Codex besides.

Positions are kept in `codex-rollouts/` in the app's data folder, one compact file for each thread, named by its Codex
thread ID. They are saved at most twice a minute while a rollout grows, and when the adapter stops, and deleted with the
thread. A position saved late costs only a re-read of what came after it at the next start, and a line read after the
adapter stopped is left out of it, so input it never reported is read again. They hold digests and native
IDs, as `codex-threads.json` does, never message text. They take about 5% of the rollouts they stand for: 4.8 MB for
92 MB in the benchmark. A thread with no position yet, as every thread has on the first run with this change, is caught
up once by the timer when the user has not settled it, a megabyte a tick as every connect did before, and its position is
saved then; a settled thread is read when it is opened. Zach picked that on October 30, 2026, over catching up every
thread or none. The workspace names the settled threads to the providers before they connect (`useSettledThreads`), and
the connect waits on none of the catch-up.

Measured on forge with 46 and 92 saved threads of 2 MB rollouts, a restart connected in 35 to 39 ms against 454 to
1,221 ms, read no rollout bytes against 92 to 184 MB, and spent 9 to 11 ms of main's CPU against 0.65 to 1.5 s.
Opening a thread was unchanged at about 50 ms, and one with work done outside Sotto read only that
(`docs/perf/2026-10-30-codex-rollout-positions.md`).

## Amendment: what each permission mode says (November 4, 2026, #2161)

A Codex thread's permission menu named its four modes and said nothing about them, while Cursor's (ADR-0128) and
DeepSeek Harness's (ADR-0138) say what each lets the provider do. Codex's modes differ in more than their names suggest,
and Auto hands the user's permission requests to a model, so the menu now says it. The adapter maps them in `runtimePolicy`, sent
on `thread/start` and `thread/settings/update` and, for approval and reviewer, on every `turn/start`:

| Mode | `approvalPolicy` | `approvalsReviewer` | `sandbox` |
|---|---|---|---|
| Ask for approval | `untrusted` | `user` | `read-only` |
| Allow edits (the default when none is chosen) | `on-request` | `user` | `workspace-write` |
| Auto | `on-request` | `auto_review` | `workspace-write` |
| Full access | `never` | `user` | `danger-full-access` |

Read in Codex 0.166.0's source: under `untrusted` every shell command asks, even one that only reads, and so does every
patch. Under `on-request` with `workspace-write`, a command or patch inside the project runs without asking, and the
network, other folders and the project's `.git` need an escalation, which asks; so a commit asks. `auto_review` sends
those escalations to Codex's own reviewer, a model on the thread's provider (OpenAI, which Sotto sets), which can allow
as well as deny and falls back to asking the user when a review fails. `never` with no sandbox asks nothing.

Zach's pick, November 4, 2026: one line per mode, OpenAI named as Auto's reviewer, and Allow edits saying it asks
before a commit:

- **Ask for approval**: "Codex asks before every command, even one that only reads, and before every edit."
- **Allow edits**: "Codex edits files and runs commands in the project without asking. It asks before going online,
  outside the project or committing."
- **Auto**: "As Allow edits, but Codex’s own reviewer, a model run by OpenAI, answers what would come to you."
- **Full access**: "Codex runs any command and edits any file without asking, anywhere on this computer and online."

The lines are `codexModeLine` in `ThreadOptions.tsx`, in the interface language, with a comment pinning them to Codex
0.166.0 and the mapping above; read them again when either changes. While Auto is still in force after a press, the
caption beside the chips says "Codex’s reviewer still answers what would come to you until it confirms." rather than
that Codex decides what to ask. A Watcher on Codex gives the same four lines in place of Watcher's general ones, which
said Allow edits asks before commands and Auto lets Codex decide. The iPhone gives them too, for a Codex thread and a
Codex Watcher, with one change: its Full access line names the computer the thread runs on, since "this computer" on a
phone would be wrong. On the desktop, a thread on a paired host names that host the same way. No line says when a change applies; the chip already cannot change while a turn runs.

No Windows line. With Codex's Windows sandbox off, `workspace-write` could fall back to read-only, so a check ran the
same day on Zach's Windows 11 PC with Codex 0.166.0: under `workspace-write` Codex wrote in the project without asking
and printed no sandbox warning, and under `read-only` the write was denied. That PC sets `[windows] sandbox =
"elevated"` in Codex's own config; a PC without it was not checked, and the menu claims nothing about one.

## Amendment: `untrusted` only on requests (November 5, 2026, #2185)

Codex 0.165 and newer refuse `approval_policy = "untrusted"` in a config layer: `config.toml`, a profile or a `-c`
override stops Codex with "approval_policy = \"untrusted\" is no longer supported; remove this setting". A Windows check
for #2161 hit it through `codex exec -c`. The same value is still taken as a request override: read in Codex 0.167.0's
source (`core/src/config/mod.rs`), the refusal checks only the configured value, and `thread/start`,
`thread/settings/update` and `turn/start` carry an override, which Codex still enforces as before (every command it has
no rule for asks, and so does every patch). Ask for approval keeps the mapping above. Its line did not stay true as
written: Sotto runs Codex on the user's own Codex home, so a command the user's Codex rules allow runs without asking.
Zach's pick on November 6, 2026 rewords it (below).

Sotto sends `untrusted` nowhere else. The app-server's `-c` arguments, side calls and the Council judge use
`on-request` or `never`. The role files written for an Ask for approval thread's workers still carry
`approval_policy = "untrusted"`, but Codex 0.165 to 0.167 read only a role's model, effort, speed, instructions and
narrowing feature switches from that file, and a worker keeps its parent thread's policy; the line is harmless and
unread.

`tests/integration/codexApprovalPolicyLive.test.ts` (`SOTTO_CODEX_POLICY_LIVE=1`, no model turn, a throwaway
`CODEX_HOME`) checks that a Codex still takes each mode on `thread/start` and `thread/settings/update`. It passed on
0.167.0. If a later Codex refuses `untrusted` on requests too, there is no value that keeps this mode's meaning:
`on-request` with a read-only sandbox asks before every edit and escalation but runs a command that only reads without
asking, and the granular policy only switches kinds of asking off.

Zach's picks, November 6, 2026:

- **A Codex that refuses Ask for approval turns it off.** If a Codex refuses `untrusted` on a request
  (`thread/start`, `thread/resume`, `thread/settings/update` or `turn/start`), Ask for approval is turned off for that
  Codex with a plain line saying so, and Sotto never sends a weaker policy in its place. A saved choice of it is
  refused, never fitted to a weaker mode, and another version of Codex that takes it offers it again. This is the
  decided behaviour to build when a Codex actually refuses it; Codex 0.167.0 takes it on every request, so nothing is
  built yet. #2302 holds the build and the permission mistakes a first attempt in #2281 made, and the live check above
  is its trigger.
- **The line under Ask for approval says what Codex does.** "Codex asks before every edit, and before every command
  your Codex rules don’t already allow, even one that only reads." The same words go on the iPhone and in
  `docs/guide.md`.

## Amendment: a secret answer is masked and never saved (November 4, 2026, #2153)

Codex marks a `request_user_input` question `isSecret` when it wants the answer masked: its own client shows `*` while
it is typed and dots in its history. Sotto dropped the mark, so the answer was typed in a plain box, saved with every
keystroke to `request-drafts.json` like any answer draft, and shown and copied by the Saved answer card. Zach's pick,
November 4, 2026, variant A: mask it, never save it, the phone can answer too.

**The mark travels as `secret: true`.** The adapter reads `isSecret` and marks the normalized question; the shared
question schema keeps the mark, so it reaches the window, Needs you, Watcher's room, the popup, a paired desktop and the
iPhone. Host protocol v1 carries it as an optional field (`docs/host-protocol.md`). A desktop or phone from before it
drops the field and shows a plain box. The host does not hold the question back from them: telling them apart needs a
new feature in hello's `accepts` and the question changed for each such client in every shell, detail and delta, which
is a change of its own.

**The card masks it.** A secret question's own-answer box, alone or as **Write my own answer**, is one password field
with autocomplete and spelling off and no button to show it. Its accessible name is the question's. A line under it says
that the provider will see the words and keep them in its own session file, and that Sotto does not save them. On the
iPhone it is a `SecureField` with the same line.

**Its words are never saved.** The window sends the form's draft without a secret answer's words, and main blanks them
again before it writes, by its own request's marks as well as the draft's, so `request-drafts.json` holds only its
choices. The words live in the window only while the user may still send them: they are forgotten once the answer is
sent or held unconfirmed, and when the last card for the request closes, so leaving the thread, a restart or a reload
starts the box empty. A question about a prototype with a secret answer is never sent back for its page
([ADR-0108](0108-a-prototype-waiting-for-review-needs-you.md)), since an answer to Sotto's copy becomes the user's message. Binding a held answer to its delivery compares the answer the user sent with the saved form without the
secret words, rather than not binding secret answers at all, so a delivered answer is still retired by exact proof and an
unconfirmed one still waits for Check. A delayed older answer with different secret words and the same choices could bind
the newer held form; the held form never carries the words, so nothing is resent either way. Turning off **Keep local
history** is unrelated: it never touched unsent thread answers, and there is now nothing secret in them to remove.

**A saved form says Hidden answer.** The Saved answer and Unconfirmed answer cards show **Hidden answer** for a secret
question, after any choice made on it, and **Copy answer** leaves the question out. A form whose only content was a
secret answer is not offered back at all. A secret question never carries an answer's images
([ADR-0176](0176-images-dropped-on-a-question-card-go-with-the-answer.md)).

Codex itself still sees the words and records them in its rollout as the tool output the model reads, and the model can
repeat them in a reply, which Sotto then shows. Sotto's own logs never held answer text, and a test now says so for the
thread's messages, its files and its log lines. Dictation into the field is not turned off: dictation is a system-wide
paste, and with **Keep local history** on the Journal keeps the transcript of what was dictated.

## Amendment: a history line longer than the frame cap (November 5, 2026, #2268)

The 128 MiB frame cap ended the app-server, and that was more than a limit on one read. Codex 0.166.0 keeps each generated picture's base64 bytes in its `imageGeneration` item. A whole `thread/read` of a thread that had made 106 paintings was one 341 MB line, 340.5 MB of it pictures. Sotto killed the thread's app-server for it in the middle of its turn, and dropped the question that turn had open. Every later send, stop and Watcher read asked for the same read, so each started another app-server and killed it too. Codex 0.166.0 cannot page that history: `thread/items/list` is not supported yet, and the history is one turn.

A line past the cap is now read on by `OversizedLine`. Each string in it longer than 16 KiB that is only base64, or a base64 `data:` URL, is kept as an empty string, and everything else as it came. That thread's line keeps 353 KB. A generated picture is then read from its `savedPath`, and a record that holds a picture already keeps it (ADR-0170), so the read loses nothing Sotto shows. A line still past the cap without its pictures is skipped. The request it answered fails as unconfirmed, and the app-server goes on, since the lines around it are whole. Lines under the cap are read exactly as before. The cap still bounds what one read holds; it no longer ends a thread's session. Watcher's read of a thread whose provider cannot read it back, or has said it could not, now gives the stored history, marked unavailable, as a provider that is not connected already did. A Stop that the thread's app-server takes but does not answer within the request deadline now ends that app-server and marks the turn interrupted. Before, the hung process stayed the thread's runtime and every later action waited on it. The thread's next action starts it again, as after any lost app-server. A resume Codex does not answer in time lets its app-server go, as a refused one already did, so the next action starts a new one rather than waiting on the hung one again. One picture string longer than the whole cap still has its line skipped, since holding it to the end would pass the cap. See [verification](../verification/codex-oversized-history-line.md).

November 18, 2026: pictures nested in a tool result's text are left out too. Computer Use's `node_repl` tool returns each screenshot as JSON inside its text result, `{"content":[{"type":"image","data":"..."}]}`, so its base64 is part of a longer string. Codex also cuts a long result in its middle (`…169519 chars truncated…`), which splits those bytes in two. A Slaker thread that took 4,294 screenshots had a `thread/turns/list` answer of one 260 MiB line, and `OversizedLine` kept all of it. Every send's read before sending failed as too long, and so did the read after compacting, since a paged read still returns every turn. A run of more than 16 KiB of base64 letters inside a string is now left out when it opens or closes a nested string on an escaped quote, a `data:` URL's start allowed after the opening. That line keeps 29 MiB and reads in under 3 seconds. Sotto shows no picture from a text result, so no picture it shows is lost; a base64 literal that long quoted in a message or a command's output is left out with the pictures, and only from a line already past the cap. A run never starts on an escape's letter, so the line stays valid JSON. A long run of base64 letters that neither opens nor closes a nested string is still kept whole.

## Amendment: the newest-turn check on a paginated thread (November 18, 2026)

A paginated thread used to skip the newest-turn check, so every send paged its whole history first, at full detail and 100 turns a page. The exclusion came in with #324, before Sotto could page a history at all, and stayed when `readPaged` was added; it was a gap in that ticket's evidence, not a known hazard. Codex hands some threads back paginated even though Sotto starts them legacy: 39 of the owner's 402 Codex threads are. One is the Slaker thread, whose 4,294 Computer Use screenshots made its history 260 MiB (#2680).

The check now covers paginated threads too. It asks the same endpoint the paged read does, at the same detail, newest first and one turn. Against the installed Codex 0.170.0, read-only on the Slaker thread, `limit: 3`, `sortDirection: 'desc'`, `itemsView: 'full'` gave the three newest turns, each marked `itemsView: 'full'`, with the same IDs, statuses and count of each kind of item as the last three of the paged read. Every other condition on the list above still holds, so a paginated thread's first send on a connection still pages its whole history.

The check stays on `full` items. Codex's `summary` view holds only a turn's first prompt and final answer. On that thread, a second prompt typed into a running turn (`item-76`) appeared only in `full`, and catching such input is what the check is for.

## Amendment: Computer Use runs without the Codex app (November 19, 2026)

Codex's Computer Use in a Sotto thread needed the Codex desktop app open. The app writes `SKY_CUA_NATIVE_PIPE = "1"` and a pipe address into the env of the Computer Use servers each time it starts: `node_repl` in the user's `config.toml`, and `cua_repl` in the installed copy of its bundled `unified-computer-use` plugin (`plugins/cache/openai-bundled/unified-computer-use/<version>/.mcp.json`). That sends Computer Use through a named pipe only the running app serves, and with the app closed every call failed with "Computer Use native pipe is unavailable". In September Zach chose to keep that requirement. On November 19 he asked for Computer Use to work with the app closed, and chose to turn the switch off for every Codex thread, whether the app is open or not. Watcher's threads and Climb judges keep Codex's own definitions.

Before a thread starts or resumes, Sotto reads Codex's effective config (`config/read` without a folder). Everything goes into the thread's one `mcp_servers` table, since Codex applies a thread's config keys in no fixed order and a whole table set after a dotted `mcp_servers.…` key wipes the key out. A `config.toml` server whose env sets the switch to `"1"` gets only `env.SKY_CUA_NATIVE_PIPE = "0"`, which Codex merges into the user's definition. A plugin's server cannot take a partial definition, which Codex refuses ("invalid transport"). So for each enabled plugin, Sotto reads the version Codex loads (`local` if there is one, else the name Codex orders above every other, as releases or else by their bytes, as `active_plugin_version` chooses in Codex 0.170.0; a pre-release Sotto does not order leaves the plugin alone), and only when its `plugin.json` names `./.mcp.json` as its servers. Each server there that sets the switch, whose command is an absolute path that exists, and for which the user's config holds no policy of its own (`plugins."<id>".mcp_servers.<name>`), goes into the table whole, with the switch at `"0"`. Codex uses that definition in place of the plugin's own. With the switch off, Codex's Computer Use library starts its own helper (`codex-computer-use.exe`) as a child of the server. The helper exits with the server, which ends with the thread's app-server. Its question before each app ("Allow Codex to use <app>?") goes through Codex as the app's helper's does, as a confirmation with nothing to fill in. In Full access, the only mode Computer Use runs in, Codex 0.170.0 accepts such a confirmation itself (`can_auto_accept_elicitation`), with the app open or closed, so this change neither adds nor removes a question the user sees. Only on Windows: the switch is read by the library's Windows transport, and a Mac was never tried. Watcher's threads and Climb judges are left alone. A config Sotto cannot read, a version folder Codex would not order the same way, a plugin file it cannot parse, or a server that is not as described leaves Codex's own definition, and the pipe, in place, so nothing is worse than before.

`SKY_CUA_NATIVE_PIPE` is OpenAI's internal switch, not a documented setting, and it has already moved once: in September only `node_repl` used it, and now the model calls `cua_repl`. A Codex update may move it again. If Codex updates while a thread's app-server is running, the copied plugin definition can name the old install until that app-server restarts. Evidence: `docs/verification/2026-11-19-codex-computer-use-without-the-app.md`.

## Amendment: a Rust host loads the session again to change its mode (December 2, 2026, #2973)

Node changes a loaded thread's settings with `thread/settings/update`, saves them as `pendingSettings` before it asks, and
waits for the `thread/settings/updated` that confirms them. The Rust host (ADR-0214) did none of it, so it refused every
change of mode on a started Codex thread. It also sent the prompt after a start that came back wider, and after a resume that
came back wider or failed.

A Rust host does not port the update. When the settings a thread should run in are not the ones its session was loaded in,
the host lets the idle thread's app-server go, resumes the session on a new one with the whole policy, and reads Codex's
reply. The reply must name the approval policy, reviewer and sandbox asked for. An app-server whose reply does not, or whose
resume fails, is let go, and nothing is sent. So this host leaves no change unconfirmed, has no `pendingSettings` to save and
no notification to wait for, and the next send loads the session in the mode the thread still shows. Node does the same
restart where a narrower mode has to reach its role files (`releaseNarrowedRoles`).

- **What it costs.** A change takes as long as Codex takes to start, and a command the thread left running in the background
  may stop with its app-server. Claude Code's adapter on this host restarts for a change too.
- **When it is asked.** A change of mode is confirmed before Sotto says it is saved. A change of only a model or an effort is
  loaded by the next send, whose session then differs. A running turn takes no message in another mode.
- **A loaded session is not resumed again**, as Node's `live` has it. Codex takes no settings from that resume, and it fails
  for a session with no saved rollout.
- **Starts and forks** are checked as Node checks them: the mode, the model and any chosen effort. Node does not check the
  policy a plain resume answers with; this host does. A fork that comes back in other settings, or is not answered, is told as
  a copy Codex may have kept; only one Codex refused is told as nothing made.
- **A change Node left unconfirmed** holds the thread as Node's `settingsHold` does, until a permission mode is chosen and Codex
  confirms it. A change that names no mode is refused meanwhile, since a paired client that may not approve can send one and it
  would undo a narrowing. From Ask for approval it drops a widening, and choosing the mode shown sends nothing, so there it
  ends the hold too, once Codex confirms Ask. As on Node, a change taken here replaces all of `pendingSettings`, and only once
  Codex's reply names its mode, its model and any effort it names, as Node's settings check has it. So a model or an effort
  alone that replaces one goes at once rather than with the next send, and a session a send loaded, whose reply confirms only
  the mode, is loaded again first. It loads the session in the mode a send loaded, or Ask for approval where none did, never
  the record's: that can be wider than the thread shows while a change is pending, and a client that may not approve can
  send it. Where the thread shows a wider mode than that, it runs narrower until the mode is chosen again. Nothing else touches `pendingSettings`: Node compares it with what Codex reports after a
  rollback. A send may run narrower than its record, so the record's mode stays too while a change is pending, or Node would
  see a hold nobody made. A mode Codex confirmed is saved on the record even where the session already ran in it.
- **A session whose first message Codex refused** has no rollout to load again, so its record goes and the next send starts
  another.
- **Letting an app-server go closes its input too**, as Node's `end` does, since a kill ends only a launcher, as npm's `codex`
  is, and so does one that would not start. Its end is handled once, before a caller it owed an answer wakes or another
  app-server can take its place, and nothing it says after that is taken.

None of this was run against a real Codex: the shapes are Node's schemas, and the fake app-server's.
