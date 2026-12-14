# Sotto Connect reaches a computer from anywhere through a relay that cannot read it

## Status

**Amended December 8, 2026 (keys and link):** decision 3 records what the computer signs to attach, and decision 5 the Connect link's written form and its link ID, as `src/main/connect/keys.ts` and `link.ts` built them.

**Amended December 8, 2026:** decision 4 records the record format that `src/main/connect/records.ts` built: the header, full records, which records are never deflated and who refuses a deflated stream 0 call, and the message caps.

**Amended December 5, 2026:** [ADR-0214](0214-rust-sotto-host-for-remote-machines.md) was superseded and the Rust host workspace was removed. Sotto Connect targets only the Node host; Part 2 (Rust host parity), its cutover gate requirement, `crates/sotto-core/src/pairing.rs`, and the Rust `snow` dependency are dropped.

Accepted on December 2, 2026 by Zach. **Number provisional until merge** (`0224` is free after ADR-0223; recheck before merging per `docs/agents/domain.md`). Zach asked for this record after the research in [`docs/research/2026-12-02-sotto-connect.md`](../research/2026-12-02-sotto-connect.md), and made four picks on December 2, 2026:

1. It is an Owl feature (`sotto-connect`, `sentToStable: false` in `src/shared/owlFeatures.ts`, per [ADR-0072](0072-sotto-owl-is-a-windows-preview-release-track.md)).
2. Sotto runs the relay, and a user may name a relay of their own instead.
3. Its first release lets phones reach both desktops and headless hosts.
4. It includes **pushed alerts**, with their words encrypted to the phone.

Everything else is the agent's pick, and each says so where it matters.

This record supersedes one line of [ADR-0088](0088-sotto-leans-on-tailscale.md), decision 1: "No relay server, and no other private network. Sotto runs no server of its own." Tailscale Funnel stays never used. It answers the relay that [ADR-0033](0033-the-desktop-lets-paired-phones-reach-its-threads.md) option 3 rejected, by removing the reason given there (a host "every thread's content would pass through"). It amends [ADR-0051](0051-the-iphone-takes-the-glow-look.md), where iPhone alerts arrive only while Sotto is open and nothing goes through a push service. It keeps [ADR-0002](0002-sotto-owned-thread-identity.md) and [ADR-0004](0004-authority-in-policy-records.md) whole and adds no exception to "the user answers every permission". Host links ([ADR-0105](0105-hosts-reach-each-other-over-host-links-the-desktop-sets-up.md)) and team links ([ADR-0186](0186-a-team-link-joins-two-owners-computers-over-a-closed-list.md)) stay on the tailnet.

**Layout picked December 6, 2026.** Zach chose from [`docs/prototypes/sotto-connect-prototype.html`](../prototypes/sotto-connect-prototype.html):

- **Desktop, layout B, "two ways in".** Settings › Hosts & phones and a host's Phones dialog show the tailnet and Sotto Connect as two cards, each with its own switch. **Pair a phone** opens a dialog with the Connect link.
- **iPhone, variant 2, "choose first".** **Add computer** offers **Scan code**, then **Type a machine name**. Scan code opens the camera.
- **Copy link stays** in the Connect link dialog, as the prototype shows it. The copied secret is good for five minutes and one try, like the QR code's.
- **Changing the Relay address.** Phones paired before the change need a new Connect link. Until they get one, they reach the computer on the tailnet. The computer does not send them the new address.

The plan is [`docs/plans/2026-12-05-sotto-connect.md`](../plans/2026-12-05-sotto-connect.md).

## Context

A phone reaches a computer only over the owner's tailnet (ADR-0033, ADR-0050). It needs Tailscale signed in on the phone and on the computer, MagicDNS, and the machine's name typed in. A headless host is reached over SSH, then its tailnet address (ADR-0053). Off the tailnet, nothing answers. T3 Code's answer is T3 Connect: one command or one switch on the host, then "sign in on your phone and pick the machine". It is built from an account (Clerk), a control plane (a Cloudflare Worker) and one Cloudflare Tunnel per host. TLS for every byte ends at Cloudflare's edge, and push sends thread titles to T3's relay.

Sotto has rejected a relay four times. ADR-0033 gave the reasons, ADR-0088 added the last one, ADR-0105 points back to ADR-0088, and ADR-0186 names the host and the account. Together they come to four reasons:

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

1. **Sotto Connect is a second way in, never a replacement.** A paired phone reaches a computer through its **tailnet address** first, and through Sotto Connect when the tailnet does not answer. SSH stays the way into a host that always works, and the desktop's own connection to a host is unchanged. Turning Sotto Connect off loses nothing: the computer's pairings, threads and tailnet path stay as they were.

2. **Off by default, per computer, behind its Owl answer.** Where the Owl answer `sotto-connect` is off, nothing of it exists: no switch, no relay connection, no key made. Saved Connect keys and relay IDs are kept whole for a build that has it. Where the answer is on, each computer has one switch, **Reach this computer from anywhere** (`connectEnabled`), off until the user turns it on.
   - **Desktop:** the switch is in Settings › Hosts & phones beside phone access, and goes on the settings patch allow-list in `src/main/ipc/registerIpc.ts`.
   - **Headless host:** the switch is in its Phones dialog on the desktop that reaches it (over the **admin connection**, as phone access is), or `sotto-host connect` in the host's own terminal.
   - **Switching on** makes the computer's **Connect key** if it has none and opens its relay connection.
   - **Switching off** closes the relay connection, and phones stop trying it. The key is kept, so switching on again does not unpair every phone.

3. **The Connect relay.** The **Connect relay** joins one computer's outbound WebSocket to its phones' WebSockets and forwards opaque binary records between them.
   - **Where it runs.** Sotto's runs at `connect.saysotto.com`, on a Cloudflare Worker with one Durable Object per **relay ID**, on Zach's Cloudflare account. Its source is in this repository (`workers/connect/`), and it is deployed from CI.
   - **It stores nothing.** A computer's **relay ID** is the first 16 bytes of SHA-256 over the signing half of the computer's Connect key. The computer attaches by signing the relay's fresh challenge with that half, so only the holder of the key can take that relay ID, and there is no registration to keep. Phones attach by the relay ID. The one thing it keeps is the whole relay's day: the UTC day and the bytes carried so far, which name nobody, so an eviction cannot hand the day's budget back (amended December 8, 2026, slice 5).
   - **What the computer signs to attach** (December 8, 2026): the bytes `sotto-connect attach v1` and a newline, the relay's https origin (its UTF-8 length as two big-endian bytes, then the UTF-8), the 16-byte relay ID and the relay's 32-byte challenge, signed with Ed25519. Naming the relay means a signature one relay collected cannot attach the computer at another, so the relay checks it against its own origin. A relay address is an https origin of at most 300 characters. `tests/fixtures/connect/link-vectors.json` holds the vectors.
   - **Idle costs almost nothing.** The computer's connection uses the Durable Object hibernation API and sends nothing while no phone is attached. Its relay wakes twice an hour, without touching that connection, to keep the computer counted among its address's 4 relay IDs (amended December 6, 2026, slice 5).
   - **Limits** (the agent's numbers, to be tuned in part 0's spike). A relay ID costs nothing to make, so limits per relay ID alone would multiply with every new key. Every limit is therefore held three times: per relay ID, per IP address and for the whole relay.
     - **Per relay ID:** 8 phone connections and 64 MiB a minute.
     - **Per address:** 30 attaches a minute, 4 relay IDs attached at once and 128 MiB a minute.
     - **Whole relay:** a daily byte budget that Zach sets. Past it, new attaches are refused and open phone connections are closed.
     - **Records** are at most 65,535 bytes (one Noise message, decision 4).
     - **Idle:** a phone connection that has carried nothing for 5 minutes is closed. The computer's own attachment hibernates and has no idle limit.
     - Anything over a limit is refused by name, never queued. A relay ID's limit is checked before each record; the address and whole-relay counts arrive in batches, so a busy relay ID can carry up to a MiB past its address's limit and 16 MiB past the budget before the close (`workers/connect/README.md`; amended December 8, 2026, slice 5).
   - **No squatting.** A relay ID is no secret once a Connect link has been shown, so a phone connection must be admitted within 10 seconds or the relay closes it. The relay cannot see a handshake finish, so the computer tells it, over its own attachment, which connection it admitted once it has opened that phone's first sealed record after the handshake (its `pair` or `session` call), which proves the phone holds the keys. In `IKpsk2` the computer sends the last handshake message, so the handshake alone proves nothing about the phone. The computer can also tell the relay to close any phone connection on its relay ID, and does so for every failed handshake.
   - **Logs** carry stable event names and counts only. **Kill switch:** a deploy setting refuses every attach with a reason the apps show in Sotto's words.
   - **Own relay.** Settings › Hosts & phones, and the host's Phones dialog, have **Relay address**: Sotto's by default, or the `https://` address of the same Worker deployed to the user's own Cloudflare account. `docs/guide.md` gets the steps. A computer's **Connect link** carries its relay address, so a phone needs no setting of its own.

4. **Keys and the sealed channel.**
   - **Keys.** Each computer has a **Connect key** in two halves, since X25519 can agree keys but cannot sign: an Ed25519 half it proves its relay ID with, and a static X25519 half for handshakes. The key is kept in the operating system's credential store on a desktop. On a headless host it is kept in `connect-key.json` in the host's data folder, readable only by its user as `paired-clients.json` is, and sealed under the host key file when the host has one. A host without a key file cannot write `credentials.json`, so the key cannot live there. Each phone makes its own X25519 Connect key and keeps it in the Keychain (Android: wrapped by the Android Keystore).
   - **Handshakes.** Pairing uses Noise `IKpsk2`: the phone knows the computer's public key from the Connect link, and the link's one-time secret is the pre-shared key. Every later connection uses Noise `IK`. The phone's key travels sealed in the first message, and the computer looks it up among its paired clients, so neither a trial of every phone's key nor a phone ID in the clear is needed. Both ends still prove their key every time, and each connection has its own forward-secret keys. The suite is `Noise_*_25519_ChaChaPoly_SHA256`. Each direction rekeys after every 2^20 records it sends, counted the same on both ends, never by the clock: Noise's `Rekey()` sends no signal, so a time-based rekey would fire at different records on each end and break the channel.
   - **Libraries.** `snow` in the Rust host. `node:crypto` in Node, so there is no new runtime dependency. CryptoKit on the iPhone, and the JDK's X25519 on Android. Every implementation passes the same Noise test vectors and one shared transcript suite under `tests/fixtures/connect/`.
   - **Inside the channel, protocol version 1 is unchanged.** Each record is one Noise transport message, at most 65,535 bytes as Noise allows, and carries a stream number. A message longer than one record is cut across several records of its stream and joined on arrival. Stream 0 carries the HTTP-shaped calls (`health`, `pair`, `session`, `revoke`) as JSON requests and answers. Each socket is its own stream, carrying today's messages one for one: same `hello`, same commands, same features, same replay rules.
   - **Compression moves inside**, since the relay would otherwise compress ciphertext. A record is deflated on its own, with no context shared between records, before it is sealed. Records carrying a pairing token or a session are never compressed (the agent's pick, against compression-length attacks).
   - **The record format** (December 8, 2026, built in `src/main/connect/records.ts` and replayed from `tests/fixtures/connect/records-transcript.json`). Inside the seal a record is a flags byte (0x01 ends its message, 0x02 its body is raw deflate), a 4-byte big-endian stream number, then the body. A message is cut into pieces that fill a record's body (65,514 bytes) before anything is deflated; every record but a message's last carries a whole piece, and a piece is deflated only when that makes it smaller. Never deflated: `pair`, `session` and `revoke` on stream 0, since `revoke` carries the bearer token too, and every phone record on a socket stream, since each request there names its session. A reader can tell a stream 0 call only once it parses the call, so whatever reads stream 0 refuses a deflated `pair`, `session` or `revoke`. A message is at most a host protocol frame (16 MiB), and at most twice that is held half read across a connection's streams; stream 0's calls are capped tighter by whatever reads them.
   - **Amended December 13, 2026.** A reader refuses a deflated body with bytes after its deflate stream. A message carrying a secret beside text a peer chose is sent undeflated. The reader's `finish()` reports a message cut off midway, while a cut between whole messages reads as a close by design.

5. **Pairing over Sotto Connect.**
   - **The Connect link** is a QR code and a `sotto://connect#…` link carrying the relay address, the relay ID, the X25519 half of the computer's Connect key, a link ID, a one-time secret, and a pairing code minted with it. Both secrets sit after `#`, so they never reach a server. It is shown where a pairing code is shown today:
     - in the Pair a phone dialog on the desktop
     - in a headless host's Phones dialog, minted over the admin connection
     - printed by `sotto-host connect` on the host itself, where a shell on that machine is the owner's consent, as it is for a printed pairing code
   - **Its written form** (December 8, 2026): `sotto://connect#v=1&relay=…&id=…&key=…&link=…&secret=…&code=…`, in that order. `relay` is the origin percent-encoded as `encodeURIComponent` does; `id` (16 bytes), `key` (32), `link` (16) and `secret` (32) are base64url without padding; `code` is the pairing code. Each link has one spelling. A reader refuses any part missing, repeated, unknown, out of order or written another way, and names the part it refuses. It also refuses a key that is not canonical (a little-endian number at or past 2^255 − 19) or that no handshake can use, since Noise hashes the key as written and a phone pinned to another spelling would fail against the real one.
   - **The secret** is 32 random bytes, and the pairing code is today's 8-character code. Both are good for five minutes. A computer has at most one Connect link outstanding, and showing a new one replaces it. The link also carries a random **link ID**, which the phone's first pairing message names in the clear, so the computer knows which secret to try. The secret and the code are spent together by one try that names the link, right or wrong.
   - **Amended December 14, 2026.** The phone prefixes Noise message 1 with one byte, `0x01` for IK or `0x02` for IKpsk2, followed only for IKpsk2 by the 16 clear bytes of the link ID. Both ends use the entire prefix as the Noise prologue. The first connection to name the live link reserves it for that attempt alone, which spends it whether it succeeds or fails. A relay that replays message 1 first can at worst force the user to make a new link, an accepted cost since the relay can already drop traffic. The relay admits the phone only after the computer confirms that its first `pair` or `session` call succeeded. Stream 0 calls are limited to 8 KiB before compression. All socket streams live until the phone's relay connection ends, and closing any one peer ends that connection for all of them. A phone that drops a host socket opens a new relay connection. The iPhone asks “Pair with this computer?” because the Connect link carries no computer name and the computer gives its name only after pairing.
   - **After the handshake** the phone redeems the link's pairing code with today's `pair` inside the channel and gets its token. Pairing works as it does now; the handshake only decides who may reach `pair`. The computer records the phone's Connect public key with its paired client. A phone paired from a link shown in the desktop's Pair a phone dialog or a host's Phones dialog gets the `remote-answer` record a phone paired by that dialog's code gets (ADR-0033 and ADR-0050, October 30 amendments). A phone paired from a link `sotto-host connect` printed in the host's terminal gets what a phone paired from the host's own `--pairing-code` gets: no answer record unless `--allow-answers` gives one (ADR-0050). **Remove** forgets the phone's key and token together.
   - **Guessing is closed by the handshake.** A wrong secret fails before any pairing call is read, and the secret is too long to guess offline. A handshake that names the live link and fails spends it, so a guess cannot leave a live link behind. One naming no live link is closed without touching it, so someone who knows only the relay ID cannot cancel a link the user is about to scan. A pairing budget keyed on `X-Forwarded-For` does not apply on this listener.
   - **Desktops do not pair over Sotto Connect.** A desktop is still recognised only through `desktop-clients.json`, written by the launch script over SSH. A desktop reaching a host over Sotto Connect is a later decision.

6. **A Connect listener.** A computer with Sotto Connect on serves the relay's streams through a third kind of listener beside loopback and the **tailnet listener**, with the tailnet listener's rules: no administrative routes, phones admitted only while phone access or Sotto Connect is on (so with Sotto Connect on, turning phone access off does not stop paired phones, and Settings says so under both switches), a per-client hello, and the same limits (32 clients, 100 requests a second). It needs no `Origin` check, because no browser reaches it. It is owned by the process that owns phone access: the desktop engine on a desktop (ADR-0210), and the host on a headless host. The first release covers the Node host. The Rust host (ADR-0214) carries it before its cutover gate, and the cutover readiness plan gets a line for it (the agent's pick, so the cutover does not wait on Sotto Connect, nor Sotto Connect on the cutover).

7. **How the phone reaches a computer.** A **computer (iPhone client)** keeps its tailnet address and its Connect link's relay address and relay ID.
   - **Order.** The phone tries the tailnet first. When that does not answer within the time the phone already allows it, the phone goes through Sotto Connect. It moves back to the tailnet when the app returns to the foreground or the network changes, and the tailnet answers.
   - **Over Sotto Connect, the key is the identity and the relay address is a hint.** The phone sends a token through the relay only after the handshake has proved the computer's pinned key. A computer that answers there with another key gets nothing, and the phone says the computer's key has changed and asks the user to pair again. The tailnet path stays as it is, identified by Tailscale and Serve's certificate (ADR-0033).
   - **Words.** The computer's row says "on your tailnet" or "through Sotto Connect".
   - **Adding a computer.** **Add computer** offers **Scan code** first, and typing a machine name for Tailscale second.
   - **Android** follows in a later part under this record.

8. **Pushed alerts.** A **pushed alert** is an alert that arrives while Sotto is closed on the phone, its words sealed so only that phone can read them.
   - **On the iPhone:**
     - **Switch.** One switch in the phone's Notifications settings, **Also when Sotto is closed**, off until the user turns it on. It needs at least one alert kind on. It sends the kinds the user already chose (needs you, finished, stopped with an error, per ADR-0051), for each computer that has Sotto Connect on.
     - **Push grant.** Turning it on, the phone asks Sotto's relay for a **push grant** for each computer: a stamp the relay signs (an HMAC under a key only the relay holds) over the phone's Apple push token, that computer's relay ID and an expiry 30 days out. The relay does not hand the grant back on the request: it sends it to that push token as a background push, so only the phone that owns the token can receive it. A computer that knows the token can ask, but the grant never reaches it. iOS may hold a background push back, so the phone asks again on its next open until one arrives. It asks for a new grant only when the one it holds has less than a week left, or when Apple gives it a new push token, in which case it sends each computer it can reach the new token and grant at once, and each other computer the next time it connects there. Until then that computer's pushes fail at Apple, and it sends no more of them to the old token. The relay keeps no copy, and checks a grant when one is used.
     - **Registration.** Inside the sealed channel, the phone sends each computer its push token, that grant and an **alert key** of 32 random bytes made for that computer alone. Alert keys are kept in a Keychain group the app and its notification extension share, one per computer.
     - **When the computer pushes.** When it would alert a phone that is not connected, the computer seals the alert with that phone's alert key using ChaCha20-Poly1305. The alert carries computer name, thread ID, title, the alert's one line, the time it was sent and a counter. Each alert gets a fresh random 96-bit nonce. The sealing also covers the computer's handshake key and the push token, so an alert opens only as its own computer's and only on that phone. The computer then sends Sotto's relay the push, signed with its Connect key's signing half and carrying the grant. The relay pushes only when the signature matches the grant's relay ID and the grant matches the token and is unexpired, so the relay cannot be used to push to a phone that never asked that computer for alerts.
     - **No replay.** The extension refuses an alert more than a day old, or one whose counter is not above the last it showed for that computer.
     - **What Apple carries.** The relay sends the push through Apple (`api.push.apple.com`) with `mutable-content`, the sealed alert, and a fixed line that names nothing: "A thread on your computer needs a look." The app's notification service extension opens the sealed alert and shows its real words. When it cannot, the fixed line is what shows.
   - **The relay keeps no push tokens.** Each computer keeps its phones' tokens with their paired clients and deletes them on **Remove** or when the switch goes off. Apple's push signing key (`.p8`), which lets the relay send through Apple, is a secret of Sotto's relay alone.
   - **An own relay** cannot hold Sotto's Apple key. A computer on its own relay sends pushed alerts through Sotto's relay only, signed the same way, and Settings says so beside **Relay address** (the agent's pick). Its phones also ask Sotto's relay for their push grants.
   - **Limits.** At most 30 pushed alerts a minute per relay ID and 60 per address, within the whole relay's daily budget. Identical alerts for one thread within a minute are folded into one.
   - **Amended December 14, 2026 (slice 16).** The grant is `<expiry>.<MAC>`, with expiry in Unix seconds and an unpadded base64url HMAC-SHA-256 over `sotto-connect grant v1\n<token>\n<relayId>\n<expiry>`. The computer signs `sotto-connect push v1\n<token>\n<relayId>\n<grant>\n<sealed>` with Ed25519. Both messages use UTF-8 and LF. The relay echoes the phone's fresh 16-byte random `requestId` in the background push so the phone can match the grant without giving Apple the relay ID.
     - Anyone can ask for a grant, so grants count separately at 3 per relay ID and 12 per address in the last minute. A request is at most 8 KiB, the token 256 bytes before hex encoding and the Apple payload 4,096 bytes. Each attempt through Apple counts both the request body and the Apple payload toward the daily budget.
   - **A pushed alert answers nothing and grants nothing.** Pressing it opens the thread, and answering still needs a connection.
   - **Android** gets the same through Firebase Cloud Messaging data messages in its later part. That adds Google's push service as a named host and a Firebase library to the Android app, and amends [ADR-0059](0059-the-phone-app-also-runs-on-android.md)'s "The app contacts only the computers the user pairs, over the tailnet."

9. **What each party sees.** This goes in the README's "Privacy and cost" section in the pull request that accepts this record, before any part's code (AGENTS.md: a new host is an ADR and a README change before it is a patch), marked as an Owl feature.
   - **Sotto's Connect relay (and so Cloudflare)** sees the IP addresses of the phone and the computer, when each connects and leaves, the relay ID, the size and timing of each record, and, for pushed alerts, the phone's Apple push token with the relay ID it is for, when the phone asks for a push grant (about every three weeks, also when the computer uses an own relay), and each sealed alert's size and time. When pairing, it also sees the random link ID the phone's first message names, once. It never sees a prompt, a reply, a file, a thread's title, a pairing token or a session.
   - **Apple** sees the push token, when an alert was sent, its size and the fixed line. It also carries each push grant to the phone as a background push with no words in it, about every three weeks.
   - **Logs.** Nothing on any side logs more than stable event names (`connect-attached`, `connect-handshake-failed`, `connect-limit`, `connect-push-sent`, `connect-push-failed`).
   - **No account** is made anywhere. With an own relay, only that relay sees the connection side, and Sotto's relay sees pushes alone.

10. **Grants nothing.** Sotto Connect is a way to reach a computer. A relay's word, an address's answer, a Connect key or a pushed alert is evidence of reachability, never authority. Every answer still needs the `remote-answer` record it needs today (ADR-0004), and every command is still on the closed list.

## Parts

| Part | What | Done when |
|---|---|---|
| 0 | Mock-up of the switch, Connect link dialog, Scan code and Relay address. Spike: the relay on a personal stage, Noise in Node and Swift against shared vectors, forge to an iPhone on cellular. | Zach picks a layout. Connect time within about 1.5× the tailnet's. No plaintext in any relay log. Measured cost per active hour |
| 1 | Connect relay (connections and pushes). Desktop engine Connect listener and switch. Node host Connect listener, Phones dialog and `sotto-host connect`. iPhone's second way in, Scan code and pushed alerts with the notification extension. README, guide and CONTEXT. | Owl build. TestFlight hand test with Tailscale off on the phone, for the desktop and forge, and an alert with the app closed |
| 2 | Rust host parity (before its cutover gate). | Host service contract passes over a Connect listener on both hosts |
| 3 | Android: the second way in, Scan code, pushed alerts through FCM. | `./gradlew :app:testDebugUnitTest :app:assembleDebug` and a device hand test |
| Later, each its own decision | A desktop reaching a host over Sotto Connect. Team links over Sotto Connect. A direct path that skips the relay when both ends can reach each other (iroh or hole punching). | — |

## Considered options

- **T3 Connect's design: a Cloudflare Tunnel per computer and an account.** Rejected. TLS ends at Cloudflare's edge, so every prompt and reply would be readable there. It needs an account and an identity provider. It ships a `cloudflared` binary to every computer. And it meets Cloudflare's 1,000-tunnel account limit, then $4.50 a tunnel a month. It is simpler to build only because it gives up what Sotto promises.
- **iroh (QUIC with hole punching, relays as fallback).** End-to-end and often direct. It fits the Rust host but not the Node host, the desktop engine, Swift or Kotlin without native bindings in each. n0's public relays are rate-limited and meant for development, so production would still mean running relays, on a VM with UDP rather than a Worker. Kept as a later direct path.
- **Tailscale only, with easier setup.** No new host, but still an account and an app on every phone, and no way in from a phone that is off the tailnet. Kept as the first route.
- **Tailscale Funnel.** A public address into the computer. Rejected again (ADR-0088, ADR-0124).
- **Pushed alerts in plain words.** Simpler (no notification extension), but the relay and Apple would read thread titles. Rejected.
- **An account for "sign in once, see every computer".** Rejected: AGENTS.md says no account. Pairing each computer by its Connect link is the price. A later convenience may let a paired desktop hand the phone its hosts' links over the sealed channel.

## Consequences

- **A server to keep running.** Zach owns `connect.saysotto.com`, its uptime and its abuse limits. The deploy needs a Cloudflare API token in GitHub's secrets. The relay needs Apple's push signing key (`.p8`) and its own push grant key as Worker secrets. Both are Zach's to provide. _Unverified when this was written:_ whether `saysotto.com`'s DNS is still on Cloudflare (ADR-0179 moved it there; that record was reversed and its Worker removed).
- **Cost** (estimated in the research note, measured in part 0): one owner fits Cloudflare's free Durable Objects allowance. On Workers Paid it is about $5 a month, plus roughly $0.08 per user who keeps a phone open half an hour a day. Idle computers cost about nothing.
- **iPhone signing.** The iPhone app gains a notification service extension, the push entitlement and a shared Keychain group. The TestFlight workflow ([ADR-0032](0032-the-iphone-app-reaches-testflight-from-github-actions.md)) signs a second target with its own provisioning profile.
- **No new npm production dependency** (`node:crypto` covers it). The Rust host adds `snow`. Android later adds Firebase.
- **Two listeners to keep alike.** The tailnet and Connect listeners must admit, limit and describe clients the same way, and the host service contract runs over both.
- **Tests.**
  - Shared Noise vectors in every language.
  - A test that a wrong key or secret never reaches `pair`.
  - Relay tests that a phone connection without a finished handshake is closed after 10 seconds, and that a push without a valid grant and signature is refused.
  - Extension tests that a replayed, stale or other computer's alert is refused.
  - A relay test that the Worker sees no JSON.
  - The adapter and host service contracts over a Connect listener.
  - A test that `connectEnabled` stays on the settings allow-list (`settingsHistoryIpc.test.ts`).
  - The Owl gate's tests with `sotto-connect` off.
- **Docs.** The README's "Privacy and cost" section names Sotto's Connect relay and Apple's push service with what each sees, in the pull request that accepts this record (decision 9). `docs/guide.md` covers turning it on, pairing by Connect link and running an own relay. `CONTEXT.md` gains **Sotto Connect**, **Connect relay**, **Connect key**, **Connect link** and **Pushed alert**, and **Alert** no longer says nothing goes through a push service. `AGENTS.md`'s "Private" bullet keeps "no account", and ADR-0088, ADR-0033, ADR-0051 and ADR-0059 each carry a line pointing here.
- **Still true.** Dictation, prompts, transcripts and keys never reach a log. Authority lives only in policy records. A computer with Sotto Connect off contacts no new host.
