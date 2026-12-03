# Sotto Connect reaches a computer from anywhere through a relay that cannot read it

## Status

Proposed on December 2, 2026, for Zach's review. **Number provisional until merge** (`0224` is free after ADR-0223; recheck before merging per `docs/agents/domain.md`). Zach asked for this record after the research in [`docs/research/2026-12-02-sotto-connect.md`](../research/2026-12-02-sotto-connect.md), and made four picks on December 2, 2026:

1. It is an Owl feature (`sotto-connect`, `sentToStable: false` in `src/shared/owlFeatures.ts`, per [ADR-0072](0072-sotto-owl-is-a-windows-preview-release-track.md)).
2. Sotto runs the relay, and a user may name a relay of their own instead.
3. Its first release lets phones reach both desktops and headless hosts.
4. It includes **pushed alerts**, with their words encrypted to the phone.

Everything else is the agent's pick, and each says so where it matters.

This record supersedes one line of [ADR-0088](0088-sotto-leans-on-tailscale.md), decision 1: "No relay server, and no other private network. Sotto runs no server of its own." Tailscale Funnel stays never used. It answers the relay that [ADR-0033](0033-the-desktop-lets-paired-phones-reach-its-threads.md) option 3 rejected, by removing the reason given there (a host "every thread's content would pass through"). It amends [ADR-0051](0051-the-iphone-takes-the-glow-look.md), where iPhone alerts arrive only while Sotto is open and nothing goes through a push service. It keeps [ADR-0002](0002-sotto-owned-thread-identity.md) and [ADR-0004](0004-authority-in-policy-records.md) whole and adds no exception to "the user answers every permission". Host links ([ADR-0105](0105-hosts-reach-each-other-over-host-links-the-desktop-sets-up.md)) and team links ([ADR-0186](0186-a-team-link-joins-two-owners-computers-over-a-closed-list.md)) stay on the tailnet.

No HTML mock-up has been made. The switch, the Connect link dialog and the phone's **Scan code** get one, with variants for Zach to pick, before part 1 is built.

## Context

A phone reaches a computer only over the owner's tailnet (ADR-0033, ADR-0050). It needs Tailscale signed in on the phone and on the computer, MagicDNS, and the machine's name typed in. A headless host is reached over SSH, then its tailnet address (ADR-0053). Off the tailnet, nothing answers. T3 Code's answer is T3 Connect: one command or one switch on the host, then "sign in on your phone and pick the machine". It is built from an account (Clerk), a control plane (a Cloudflare Worker) and one Cloudflare Tunnel per host. TLS for every byte ends at Cloudflare's edge, and push sends thread titles to T3's relay.

Sotto rejected a relay four times (ADR-0033, ADR-0088, ADR-0105, ADR-0186), always for the same four reasons:

- a host every thread's content would pass through
- an account to run it
- a party the README would have to name
- a service to keep running

This record removes the first two by design:

- The relay forwards only ciphertext, sealed between keys the two ends exchanged when the user scanned a code on their own screen.
- There is no account. A device is known by its key, and the relay stores nothing.

The last two are accepted. The README names the relay, and Zach runs it.

What Sotto has to build on: pairing by a single-use code into a bearer token and 12-hour signed sessions (`src/main/agents/pairing.ts`, `crates/sotto-core/src/pairing.rs`), host protocol version 1 with its closed command list (`docs/host-protocol.md`, `src/host/remoteCommands.ts`), and per-listener admission (the **tailnet listener**). It has no device keys, no key agreement and no push.

## Decisions

1. **Sotto Connect is a second route, never a replacement.** A paired phone reaches a computer through its **tailnet address** first, and through Sotto Connect when the tailnet does not answer. SSH stays the way into a host that always works, and the desktop's own connection to a host is unchanged. Turning Sotto Connect off loses nothing: the computer's pairings, threads and tailnet path stay as they were.

2. **Off by default, per computer, behind its Owl answer.** Where the Owl answer `sotto-connect` is off, nothing of it exists: no switch, no relay connection, no key made. Saved Connect keys and routes are kept whole for a build that has it. Where the answer is on, each computer has one switch, **Reach this computer from anywhere** (`connectEnabled`), off until the user turns it on.
   - **Desktop:** the switch is in Settings › Hosts & phones beside phone access, and goes on the settings patch allow-list in `src/main/ipc/registerIpc.ts`.
   - **Headless host:** the switch is in its Phones dialog on the desktop that reaches it (over the **admin connection**, as phone access is), or `sotto-host connect` in the host's own terminal.
   - **Switching on** makes the computer's **Connect key** if it has none and opens its relay connection.
   - **Switching off** closes the relay connection and drops the route. The key is kept, so switching on again does not unpair every phone.

3. **The Connect relay.** The **Connect relay** joins one computer's outbound WebSocket to its phones' WebSockets and forwards opaque binary records between them.
   - **Where it runs.** Sotto's runs at `connect.saysotto.com`, on a Cloudflare Worker with one Durable Object per route, on Zach's Cloudflare account. Its source is in this repository (`workers/connect/`), and it is deployed from CI.
   - **It stores nothing.** A route's ID is the first 16 bytes of SHA-256 over the computer's Connect public key. The computer attaches by signing the relay's fresh challenge with that key, so only the holder of the key can take a route, and there is no registration to keep. Phones attach to a route by its ID.
   - **Idle costs nothing.** The computer's connection uses the Durable Object hibernation API and sends nothing while no phone is attached.
   - **Limits** (the agent's numbers, to be tuned in part 0's spike): 8 phones per route, 64 MiB a minute per route, records of at most 256 KiB, 5 minutes idle with no phone, and 30 attaches a minute from one address. A route over a limit is refused by name, never queued.
   - **Logs** carry stable event names and counts only. **Kill switch:** a deploy setting refuses every attach with a reason the apps show in Sotto's words.
   - **Own relay.** Settings › Hosts & phones, and the host's Phones dialog, have **Relay address**: Sotto's by default, or the `https://` address of the same Worker deployed to the user's own Cloudflare account. `docs/guide.md` gets the steps. A computer's **Connect link** carries its relay address, so a phone needs no setting of its own.

4. **Keys and the sealed channel.**
   - **Keys.** Each computer has a static X25519 **Connect key**: in the operating system's credential store on a desktop, in the host's encrypted `credentials.json` on a headless host. Each phone makes its own X25519 Connect key and keeps it in the Keychain (Android: wrapped by the Android Keystore).
   - **Handshakes.** Pairing uses Noise `IKpsk2`: the phone knows the computer's public key from the Connect link, and the link's one-time secret is the pre-shared key. Every later connection uses Noise `KK`, so both ends prove their key every time and each connection has its own forward-secret keys. The suite is `Noise_*_25519_ChaChaPoly_SHA256`, with rekeying every 2^20 records or hour, whichever comes first.
   - **Libraries.** `snow` in the Rust host. `node:crypto` in Node, so there is no new runtime dependency. CryptoKit on the iPhone, and the JDK's X25519 on Android. Every implementation passes the same Noise test vectors and one shared transcript suite under `tests/fixtures/connect/`.
   - **Inside the channel, protocol version 1 is unchanged.** Records are length-prefixed and carry a stream number. Stream 0 carries the HTTP-shaped calls (`health`, `pair`, `session`, `revoke`) as JSON requests and answers. Each socket is its own stream, carrying today's messages one for one: same `hello`, same commands, same features, same replay rules.
   - **Compression moves inside**, since the relay would otherwise compress ciphertext. A record is deflated on its own, with no context shared between records, before it is sealed. Records carrying a pairing token or a session are never compressed (the agent's pick, against compression-length attacks).

5. **Pairing over Sotto Connect.**
   - **The Connect link** is a QR code and a `sotto://connect#…` link carrying the relay address, the route, the computer's Connect public key and a one-time secret. The secret sits after `#` so it never reaches a server. It is shown where a pairing code is shown today:
     - in the Pair a phone dialog on the desktop
     - in a headless host's Phones dialog, minted over the admin connection
     - printed by `sotto-host connect` on the host itself, where a shell on that machine is the owner's consent, as it is for a printed pairing code
   - **The secret** is 32 random bytes, good for five minutes and spent by one try, right or wrong, like a pairing code.
   - **After the handshake** the phone runs today's `pair` inside the channel and gets its token. The computer records the phone's Connect public key with its paired client. A phone paired this way gets the `remote-answer` record a phone paired by code gets (ADR-0033, October 30 amendment), since the user showed the link on their own screen. **Remove** forgets the phone's key and token together.
   - **Guessing is closed by the handshake.** A wrong secret fails before any pairing call is read, and the secret is too long to guess offline. A pairing budget keyed on `X-Forwarded-For` does not apply on this listener.
   - **Desktops do not pair over Sotto Connect.** A desktop is still recognised only through `desktop-clients.json`, written by the launch script over SSH. A desktop reaching a host over Sotto Connect is a later decision.

6. **A Connect listener.** A computer with Sotto Connect on serves the relay's streams through a third kind of listener beside loopback and the **tailnet listener**, with the tailnet listener's rules: no administrative routes, phones admitted only while phone access or Sotto Connect is on, a per-client hello, and the same limits (32 clients, 100 requests a second). It needs no `Origin` check, because no browser reaches it. It is owned by the process that owns phone access: the desktop engine on a desktop (ADR-0210), and the host on a headless host. The first release covers the Node host. The Rust host (ADR-0214) carries it before its cutover gate, and the cutover readiness plan gets a line for it (the agent's pick, so the cutover does not wait on Sotto Connect, nor Sotto Connect on the cutover).

7. **The phone's routes.** A **computer (iPhone client)** keeps its tailnet address and its Connect route.
   - **Order.** The phone tries the tailnet first. When that does not answer within the time the phone already allows it, the phone goes through Sotto Connect. It moves back to the tailnet when the app returns to the foreground or the network changes, and the tailnet answers.
   - **The key is the identity, and a route is a hint.** The phone sends a token only after the handshake has proved the computer's pinned key. A computer that answers a route with another key gets nothing, and the phone says the computer's key has changed and asks the user to pair again.
   - **Words.** The computer's row says "on your tailnet" or "through Sotto Connect".
   - **Adding a computer.** **Add computer** offers **Scan code** first, and typing a machine name for Tailscale second.
   - **Android** follows in a later part under this record.

8. **Pushed alerts.** A **pushed alert** is an alert that arrives while Sotto is closed on the phone, its words sealed so only that phone can read them.
   - **On the iPhone:**
     - **Switch.** One switch in the phone's Notifications settings, **Also when Sotto is closed**, off until the user turns it on. It needs at least one alert kind on. It sends the kinds the user already chose (needs you, finished, stopped with an error, per ADR-0051), for each computer that has Sotto Connect on.
     - **Registration.** Turning it on, the phone sends each computer, inside the sealed channel, its Apple push token and a **push key** (32 random bytes kept in a Keychain group the app and its notification extension share).
     - **When the computer pushes.** When it would alert a phone that is not connected, the computer seals the alert (computer name, thread ID, title and the alert's one line) with that phone's push key (ChaCha20-Poly1305), and asks its relay connection to push it to that token.
     - **What Apple carries.** The relay sends the push through Apple (`api.push.apple.com`) with `mutable-content`, the sealed alert, and a fixed line that names nothing: "A thread on your computer needs a look." The app's notification service extension opens the sealed alert and shows its real words. When it cannot, the fixed line is what shows.
   - **The relay keeps no push tokens.** Each computer keeps its phones' tokens with their paired clients and deletes them on **Remove** or when the switch goes off. Apple's push key is a secret of Sotto's relay alone.
   - **An own relay** cannot hold Sotto's Apple key. A computer on its own relay sends pushed alerts through Sotto's relay's push route only, and Settings says so beside **Relay address** (the agent's pick).
   - **Limits.** At most 30 pushes a minute per route, and identical alerts for one thread within a minute are folded into one.
   - **A pushed alert answers nothing and grants nothing.** Pressing it opens the thread, and answering still needs a connection.
   - **Android** gets the same through Firebase Cloud Messaging data messages in its later part. That adds Google's push service as a named host and a Firebase library to the Android app.

9. **What each party sees.** This goes in the README's "Privacy and cost" section in the pull request that first ships a build able to connect.
   - **Sotto's Connect relay (and so Cloudflare)** sees the IP addresses of the phone and the computer, when each connects and leaves, the route ID, the size and timing of each record, and, for a pushed alert, the phone's Apple push token and the sealed alert's size. It never sees a prompt, a reply, a file, a thread's title, a pairing token or a session.
   - **Apple** sees the push token, when an alert was sent, its size and the fixed line.
   - **Logs.** Nothing on any side logs more than stable event names (`connect-attached`, `connect-handshake-failed`, `connect-limit`, `connect-push-sent`, `connect-push-failed`).
   - **No account** is made anywhere. With an own relay, only that relay sees the connection side, and Sotto's relay sees pushes alone.

10. **Grants nothing.** Sotto Connect is a route. A relay's word, a route's answer, a Connect key or a pushed alert is evidence of reachability, never authority. Every answer still needs the `remote-answer` record it needs today (ADR-0004), and every command is still on the closed list.

## Parts

| Part | What | Done when |
|---|---|---|
| 0 | Mock-up of the switch, Connect link dialog, Scan code and Relay address. Spike: the relay on a personal stage, Noise in Node and Swift against shared vectors, forge to an iPhone on cellular. | Zach picks a layout. Connect time within about 1.5× the tailnet's. No plaintext in any relay log. Measured cost per active hour |
| 1 | Connect relay (connection and push routes). Desktop engine Connect listener and switch. Node host Connect listener, Phones dialog and `sotto-host connect`. iPhone routes, Scan code and pushed alerts with the notification extension. README, guide and CONTEXT. | Owl build. TestFlight hand test with Tailscale off on the phone, for the desktop and forge, and an alert with the app closed |
| 2 | Rust host parity (before its cutover gate). | Host service contract passes over a Connect listener on both hosts |
| 3 | Android: routes, Scan code, pushed alerts through FCM. | `./gradlew :app:testDebugUnitTest :app:assembleDebug` and a device hand test |
| Later, each its own decision | A desktop reaching a host over Sotto Connect. Team links over Sotto Connect. A direct path that skips the relay when both ends can reach each other (iroh or hole punching). | — |

## Considered options

- **T3 Connect's design: a Cloudflare Tunnel per computer and an account.** Rejected. TLS ends at Cloudflare's edge, so every prompt and reply would be readable there. It needs an account and an identity provider. It ships a `cloudflared` binary to every computer. And it meets Cloudflare's 1,000-tunnel account limit, then $4.50 a tunnel a month. It is simpler to build only because it gives up what Sotto promises.
- **iroh (QUIC with hole punching, relays as fallback).** End-to-end and often direct. It fits the Rust host but not the Node host, the desktop engine, Swift or Kotlin without native bindings in each. n0's public relays are rate-limited and meant for development, so production would still mean running relays, on a VM with UDP rather than a Worker. Kept as a later direct path.
- **Tailscale only, with easier setup.** No new host, but still an account and an app on every phone, and no way in from a phone that is off the tailnet. Kept as the first route.
- **Tailscale Funnel.** A public address into the computer. Rejected again (ADR-0088, ADR-0124).
- **Pushed alerts in plain words.** Simpler (no notification extension), but the relay and Apple would read thread titles. Rejected.
- **An account for "sign in once, see every computer".** Rejected: AGENTS.md says no account. Pairing each computer by its Connect link is the price. A later convenience may let a paired desktop hand the phone its hosts' links over the sealed channel.

## Consequences

- **A server to keep running.** Zach owns `connect.saysotto.com`, its uptime and its abuse limits. The deploy needs a Cloudflare API token in GitHub's secrets, and the relay needs Apple's push key (`.p8`) as a Worker secret. Both are Zach's to provide. _Unverified when this was written:_ whether `saysotto.com`'s DNS is still on Cloudflare (ADR-0179 moved it there; that record was reversed and its Worker removed).
- **Cost** (estimated in the research note, measured in part 0): one owner fits Cloudflare's free Durable Objects allowance. On Workers Paid it is about $5 a month, plus roughly $0.08 per user who keeps a phone open half an hour a day. Idle computers cost about nothing.
- **iPhone signing.** The iPhone app gains a notification service extension, the push entitlement and a shared Keychain group. The TestFlight workflow ([ADR-0032](0032-the-iphone-app-reaches-testflight-from-github-actions.md)) signs a second target with its own provisioning profile.
- **No new npm production dependency** (`node:crypto` covers it). The Rust host adds `snow`. Android later adds Firebase.
- **Two listeners to keep alike.** The tailnet and Connect listeners must admit, limit and describe clients the same way, and the host service contract runs over both.
- **Tests.**
  - Shared Noise vectors in every language.
  - A test that a wrong key or secret never reaches `pair`.
  - A relay test that the Worker sees no JSON.
  - The adapter and host service contracts over a Connect listener.
  - A test that `connectEnabled` stays on the settings allow-list (`settingsHistoryIpc.test.ts`).
  - The Owl gate's tests with `sotto-connect` off.
- **Docs.** The README's "Privacy and cost" section names Sotto's Connect relay and Apple's push service with what each sees (decision 9). `docs/guide.md` covers turning it on, pairing by Connect link and running an own relay. `CONTEXT.md` gains **Sotto Connect**, **Connect relay**, **Connect key**, **Connect link** and **Pushed alert**, and **Alert** no longer says nothing goes through a push service. `AGENTS.md`'s "Private" bullet keeps "no account", and ADR-0088's status gains a line pointing here once this record is accepted.
- **Still true.** Dictation, prompts, transcripts and keys never reach a log. Authority lives only in policy records. A computer with Sotto Connect off contacts no new host.
