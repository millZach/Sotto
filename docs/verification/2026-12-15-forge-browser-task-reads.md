# Browser task reads on a paired host

On December 15, 2026, the Windows desktop and forge both ran `0.1.44-owl.20261215.1`. From 12:13 through 14:18 Pacific, forge recorded 36 desktop connections over the tailnet that it closed at request 101. The host process stayed up. Two earlier `send-over-cap` closes had a different cause and are outside this fix.

At 13:56:04, 100 requests for `browser.tasks` arrived in 606 ms. The next request exceeded the shared socket's limit. Forge recorded `rate-limit` at a connection age of 237,944 ms with no queued bytes or work in flight. Windows recorded `stream-end` at 237,940 ms with one request pending. In another burst at 14:06:07, all 99 matched replies for 99 threads said `workspace-unavailable`. Only counts and operation and error names were retained.

The player listed tasks for every remote thread. A missing folder made the read fail quickly, so the next change to the thread list could request it again. The fix limits these reads to visible panes and the Tools pin. The host still pushes changes for all accessible threads. A new connection refreshes visible threads for changes missed while disconnected. The socket limit stays at 100 messages per second.

## Reproduction and checks

Built Electron and the headless host on Windows and on forge with Node 24.22.1. Both used isolated profiles with all `SOTTO_E2E*` variables unset. The source manifest was 0.1.43. Of the 200 idle threads on the test host, three shared a working folder and 197 had missing folders. No provider was signed in. Windows reached it over SSH to forge. Linux ran under Xvfb and used a separate loopback SSH listener on forge.

- Before the fix, [Windows showed Reconnecting](../../artifacts/remote-thread-tools/forge-reconnecting-windows.png). Both ends recorded a 1,960 ms connection. The host closed it at request 101.
- With the fix, the Windows and Linux desktops each switched threads, got the expected missing-folder refusal and completed eight successful task reads. Neither reconnected. At intentional quit the desktops recorded `client-close` with zero pending requests after 68,362 ms on Windows and 67,783 ms on Linux. Each crossed two 25-second heartbeat intervals.
- In separate checks, Hosts & phones showed [Windows connected](../../artifacts/remote-thread-tools/forge-connected-windows.png) and [Linux connected](../../artifacts/remote-thread-tools/forge-connected-linux.png). On Windows, This computer and forge were connected together. Reads succeeded on both. A separate Windows headless host paired over loopback and returned 200 threads and a successful task read.
- The regression test counted 130 reads before and one after. Doubling the list from 131 to 262 added no host lookups on refresh. Tests also cover background events, the pin, split panes, late replies and keeping Files open when an existing remote page is first listed.
