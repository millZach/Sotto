# One provider process per thread

Amended October 6, 2026: standalone Chats was retired under ADR-0010. References below to personal chats and their always-watched processes describe historical behavior; Sotto no longer starts those processes. Project-bound threads keep the process and client-update behavior described here.

## Status

Accepted September 28, 2026. Follows T3 Code (`pingdotgg/t3code`, `apps/server/src/provider/`). Amends ADR-0042, whose client update no longer disconnects the provider, and extends to Codex and Grok Build what Claude Code already did: a process per thread or chat.

## Context

Pressing Update on a provider client disconnected the provider, ran the installer and connected again, so every working thread on that provider was cut off for as long as npm ran. ADR-0042 gave the reason as "Windows refuses to overwrite a running executable". Measured on Windows 11 ([evidence](../verification/2026-09-28-client-update-over-running-executable.md)), that is only half true: a running executable cannot be overwritten in place, but its folder can be renamed while it runs, and a real `npm install -g` of a package whose executable was running exited 0, installed the new version and let the old process finish. Grok Build's own installer moves its running `grok.exe` aside to `grok.exe.old`, and Claude Code's updater replaces `~/.local/bin/claude.exe` while sessions run.

So the installer can run while threads work. What stopped Sotto doing that was its own process model. Claude Code already ran one CLI per thread. Codex ran one `codex app-server` for every thread on the provider, and Grok Build ran one ACP process that reached every session through Grok's shared leader. With one process, a thread either stays on the old client until every thread is idle at once, or the process is restarted and the working threads lose their turns. Grok's leader makes it worse: its source (`xai-org/grok-build`, `leader/mod.rs`) shows that a client newer than the running leader asks it to relaunch on the new binary, and the leader gives running turns five seconds before it exits. One thread started on the new client would end every other thread's turn.

T3 Code had already solved this. Its maintenance runner installs the update without stopping, disconnecting or restarting any session, then reads the provider's version from the binary on disk. Its Codex and Grok adapters keep a session per thread, and each session starts its own `codex app-server` or `grok agent stdio`. A working thread keeps its old process, and the next process a thread starts is the new version.

## Decision

**Every provider runs one process per thread session.** Claude Code runs a CLI per thread, as before. Codex runs a `codex app-server` per thread, launched on first need. Grok Build runs `grok agent --no-leader stdio` per thread, so no Grok process is shared and none can be told to relaunch by a newer one. A thread's live work, its history reads and its requests go to its own process, and an answer goes back to the process that asked. Devin is unchanged: it runs inside the Devin app and updates with it.

**A process that ends on its own affects only its thread.** The provider stays connected, a reply the process was writing is marked failed with a line saying it may be cut short, its unanswerable requests are dropped, and the next action on the thread starts a new process. This was Claude Code's rule; it is now every provider's.

**A client update moves each thread to the new client as it goes idle.** After a good install the coordinator tells the provider's adapter, which finds the client again the way connect does (the path may have moved into a new npm package folder), reads the version from the binary on disk, and then:

- stops every process that is not busy at once, the way the idle reaper stops one, so nothing is shown and the thread's next action starts the new client;
- marks every busy process to stop the moment it is no longer busy, so a working thread finishes its turn, and a thread waiting on a request keeps waiting for the user, on the old client;
- starts a watched thread again on the new client straight away, because a watched thread always has a process. (November 1, 2026: for Claude Code, a thread in the live-session set; see the amendment below.)

It never disconnects the provider, cancels a turn or answers a request. A version reported later by a process started from the old client does not replace the newer one. Personal chats are told the same way and stay connected.

A new client the adapter cannot find, that does not answer, or that Sotto would refuse on connect is not moved to. Every adapter handles that the same way: nothing is stopped, the provider's version stays the one its threads run, and the adapter says what happened, that nothing was lost and what to do next. The update reports that sentence rather than calling the client updated.

A process being created, or a send between its first read of the thread and the prompt leaving, counts as busy, as does an answer the process still owes Sotto after its deadline, since a late answer is still applied. An idle process is let go by closing its input, and forced only if it has not exited within the request deadline.

**The provider-level process is for what no thread owns.** Codex keeps one app-server that never holds a thread: `initialize`, the model list, the account, skills for a folder and `config/read`, which every create and resume needs and which a process per call would pay a start for each time. One that stopped is started again for the next read; one that cannot start fails that read alone and disconnects nothing. A client update starts a new one, reads the version and models from it and lets the old one finish the replies it owes. Grok Build keeps none between connects: connect and a client update check the client and sign-in on a short-lived process and close it. Claude Code needs none.

## Consequences

**A process per open thread.** Before, Codex and Grok ran one process per connection. Now each runs one per live thread session: the threads on screen, the threads used in the last 30 minutes, and every saved personal chat, since personal chats are always watched. The session reaper bounds the rest: it sweeps every five minutes and stops a session idle for 30, and a thread with a running turn, a request waiting or background work is never stopped. The first action on a thread whose process was stopped pays a process start and a handshake before it resumes, and connect starts the watched threads' processes together. (October 6, 2026: Claude Code's connect started them one after another and now starts them four at a time, and typing in a thread's composer starts its process before the action that needs it; see [ADR-0057](0057-typing-starts-a-threads-provider-session.md).) Whether personal chats should stay outside the reaper is left open.

**A Grok turn no longer outlives Sotto.** The shared leader used to keep a turn running after Sotto quit. Now it ends with its process, as Codex and Claude Code turns already did. Grok's history would show such a turn running forever and refuse every later send, so the adapter records how it ended in the thread's alias (interrupted when Sotto closed the process, failed when it died on its own) and the thread reads as idle or as an error. A Grok session another process holds, such as one taken over in the Grok CLI, has not yet been checked against a live `--no-leader` process.

**The fakes are multi-process.** `fakeCodexAppServer.mjs` and `fakeGrokThreadAgent.mjs` share their state across processes under a file lock, and each records which process did what. Every adapter that takes client updates passes the client update case in `tests/integration/adapterContract.ts`: a working thread's turn completes across the update, the provider stays connected and the version is read again.

## Amendment: the reaper spares Claude Code's live-session set, not the watched set (November 1, 2026, #992)

ADR-0016's amendment of the same date stops a Claude thread on screen from starting its CLI. This ADR's reaper rule had
the matching half: it never stopped a session in the watched set, so a CLI behind a pane that the user had typed or sent
in stayed until the pane closed, however long it sat idle. With ten such panes that was ten CLIs of 104 to 308 MB each on
forge (`docs/perf/2026-11-01-claude-start-on-demand.md`).

For Claude Code the reaper now spares the **live-session set** (`CONTEXT.md`) instead: Watcher's watched threads, the
threads a delegation follows, threads with a queued follow-up of the user's, threads with an outbox entry and a send's
own thread. An idle CLI behind a pane alone is stopped after thirty minutes like any other idle session, and the
thread's next action, or typing in it, starts it again. A busy CLI is still never stopped: a turn, a request waiting, a
live watch, background work, a compaction or a command mid-dispatch keeps it, on screen or not. After a client update,
a thread in the live-session set starts again on the new client straight away, and one only on screen starts on the new
client when the user next types in it or acts on it. Connect starts the live-session set's CLIs four at a time, as it
started the watched set's (ADR-0057).

Codex, Grok Build, Devin and the other providers keep the rule above: their reaper spares the watched set, and their
watched threads keep a process. A Claude adapter that has not been told a live-session set keeps it too.

## Amendment: the host says which rule holds each session (November 10, 2026, #2398)

The November 10 audit found Claude Code CLIs idle for two to five and a half hours under forge's host, and nothing could
say which of the rules above kept each, or whether a bug did. The reaper now answers a read of the sessions it tracks:
for each, how long since its own last activity, its process where the adapter knows it, and the name of every rule
keeping it now (`busy`, `request`, `background`, `compaction`, `reading`, `watched` or `live-session`), or `recent` while its thirty
minutes run and `none` once the next sweep will stop it. Each adapter names the parts of its busy rule, and a name is
asked only while the rule says yes, so the read cannot call a session free that the sweep would keep. The headless host
answers the read on an administrative route (`docs/host-protocol.md`) for the host machine's own measuring script; the
desktop shows none of it. The rules themselves do not change.

## Amendment: a Codex thread that cannot be opened while connecting fails alone (December 15, 2026)

The rule that a thread's process affects only its thread did not hold while Codex connected. Connect opens each thread in
view, and an open that failed with anything but a refused start, an earlier Watcher conversation or a saved session
Codex no longer has was thrown, which disconnected all of Codex. On December 15 one thread in view on the development
machine held a 2.76 GB rollout from before Codex's paginated history. Codex 0.177 moves such a rollout into paginated
history on its first resume, which ran past the 15-second request deadline. Each connect, at start and on every
Reconnect, ended at that deadline, and every Codex thread showed as disconnected. Codex's own log showed that thread's
app-server still reading the rollout while every other thread's had answered.

Now any open that fails while connecting makes that thread an error, as a refused start already did. Codex stays
connected, its other threads open as usual, and the failed thread's next action opens it again. Only a connection ended
or replaced while the thread opened still fails the connect. Devin made the same change in ADR-0017.

## Amendment on December 16, 2026 · Observing an idle thread at startup

This amends ADR-0016's November 1 rule and ADR-0081's November 3 recovery check. Opening the desktop on Windows
started enough provider clients and their tools together to exhaust the computer's available virtual memory.
The window stayed open after its engine died. Restarting repeated the same work.

- A watch alone can follow an idle Claude Code thread through its log. Watcher itself keeps its session.
  An existing session, a running turn, a question, monitoring or background work also keeps it live.
  Queued user work, outbox entries, a send and delegation still ask for their own sessions.
- A delegation whose outcome is unknown after a restart still gets its exact turn checked on connect.
  When both threads are settled or archived and quiet, Sotto checks the snapshot without opening a provider
  client for that check alone. Reading the delegation can still recover its outcome. On the next connection,
  a restored thread gets the usual history check. No brief is sent again. A working subagent or an open
  session still needs a client. Historical subagents whose endings are unknown do not start one on their
  own. They still count in the outcome and in the news that work has settled.
- Antigravity already launches the local servers in its own profile. Handing the same named entry to that
  session again starts a second process. Sotto leaves out only an identical local entry when forwarding the
  user's configuration. A different command, argument or environment still goes to the session.
