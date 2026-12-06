# Sotto Connect: how T3 Connect works and how Sotto could do the same

_Research note, December 2, 2026. It led to [ADR-0224](../adr/0224-sotto-connect-reaches-a-computer-through-a-relay-that-cannot-read-it.md). Sotto facts are from `origin/main` at `6cb332fab`. T3 Code facts are from `pingdotgg/t3code` `main` at `6b94e8663` (cloned December 2, 2026), MIT-licensed._

## Summary

**What T3 Connect is.** T3 Connect is an account-based **control plane plus one Cloudflare Tunnel per host**. A Cloudflare Worker (`relay.t3.codes`) handles Clerk sign-in, links each host to the account, creates a Cloudflare named tunnel for it, and mints short-lived connect credentials bound to a key held by each device. After that, every byte flows phone → Cloudflare edge → `cloudflared` on the host → the host's loopback server. The relay is not in the data path, but **Cloudflare is, and Cloudflare reads the traffic in plaintext**: TLS ends at its edge. The relay also receives thread titles and headlines for push. The setup is one command (`npx t3 connect`) or one toggle, plus "sign in on your phone and pick the machine".

**Where Sotto stands.** Sotto has none of this, and has decided against it four times. ADR-0033, ADR-0088, ADR-0105 and ADR-0186 reject a Sotto relay. Between them the reasons come to four: a host that thread content passes through, an account, a party the README must name, and a service to run. ADR-0033 gives the first three, ADR-0088 adds the fourth, ADR-0105 points back to ADR-0088, and ADR-0186 names the host and the account. Today a phone reaches a computer only over Tailscale Serve (`https://<machine>.<tailnet>.ts.net:8443`), and a desktop reaches a headless host over SSH, then its tailnet. Identity is a pairing code that yields a 256-bit bearer token and 12-hour HMAC sessions. Content has no end-to-end encryption; Tailscale's WireGuard is what keeps it private.

**What I recommend.** Build Sotto Connect as a **blind relay with no account**: a Cloudflare Worker and Durable Object that pairs a host's outbound WebSocket with a client's and forwards **only ciphertext**. Sotto's own end-to-end channel, a Noise handshake pinned to keys exchanged when the user scans a QR code, carries the unchanged host protocol v1 inside. This answers three of the four reasons the ADRs gave:

- Content never passes through readably: the relay sees ciphertext.
- There is no account: identity is device keys from pairing.
- A tiny relay that stores nothing is cheap to run: personal use plausibly fits Cloudflare's free tier, and roughly cents per active user a month on Workers Paid.

The fourth reason, a new named host, cannot be designed away. It is an ADR that supersedes ADR-0088's "no relay" line and a README change, which is Zach's call. Connect is an **added route**: the tailnet stays first and SSH stays the way in that always works. It should ship as an Owl feature, phone → desktop first, then headless hosts, then Android, with encrypted push as a separate later decision.

**After Zach's picks (December 2, 2026).** [ADR-0224](../adr/0224-sotto-connect-reaches-a-computer-through-a-relay-that-cannot-read-it.md) is the record and wins where this note differs. Its first release covers phones reaching **desktops and headless hosts**, includes **sealed pushed alerts**, and ships the **Relay address** field for an own relay. Desktop pairing over Connect (**Paste a Connect link**, below) stays a later decision. Reviews of the ADR corrected technical points made below. Reconnects use Noise `IK`, not `KK`. Rekeying is by record count only. Limits are held per address and for the whole relay as well. Pushes need a grant from the phone. Alert keys are one per computer and carry a nonce and a counter. Two more: X25519 cannot sign, so a computer's Connect key has an Ed25519 half for the relay, and a Noise message is at most 65,535 bytes, so records are cut to that size.

**What I don't recommend.** Copying T3's design (Cloudflare Tunnel plus Clerk) would hand Cloudflare plaintext and add an account. Both break Sotto's brief outright. iroh (end-to-end QUIC with hole punching) is the strongest alternative and fits the Rust host, but it is a heavier bet across Node, Swift and Kotlin clients. Treat it as a later "direct path" upgrade, not the first build.

## Part 1. How T3 Connect works

### What the user sees

- **Host on a desktop:** Settings → Sharing & access → sign in → turn on **T3 Connect**. Closing the desktop's last window stops its server, so unattended use needs T3's background service. ([remote-access.md][t3-remote])
- **Host with no screen:** `npx t3 connect` or `t3 up`. The CLI prints a sign-in link, the user finishes it on any device, and `t3 status` reports the result. Theo's launch post: "You can now set up remote control for T3 Code on any internet-connected box with literally one command. All for free." ([remote-access.md][t3-remote], [Theo on X][t3-x])
- **Phone, browser (`app.t3.codes`) or another desktop:** sign in to the same account and pick the environment. There is no pairing code. ([remote-access.md][t3-remote])
- **Optional device approval:** **Require approval for new devices** makes a new device show a short code (good for 10 minutes) that an existing device or `t3 auth connect-device approve <code>` must approve. ([remote-access.md][t3-remote])
- **Limits:** a free account links 3 host machines (phones and browsers don't count). A paid T3 Chat plan raises it to 10 (Pro) or 100 (Premier). ([remote-access.md][t3-remote])
- **One host, several routes:** LAN, Tailscale, VPN, public URL, SSH and T3 Connect are all routes to one environment. The client tries the fastest working route and goes back to a better one when it answers (on Android it follows the saved order). Connect is the route that works from anywhere. ([remote-access.md][t3-remote])
- **Troubleshooting** splits a connection into four stages: this device reaches T3 Connect, Connect checks sign-in and link, the host's `cloudflared` tunnel forwards, T3 on the host answers. The usual faults are a sleeping host, outbound port 7844 blocked by a VPN or a Tailscale exit node, and a wrong clock. ([t3-connect-troubleshooting.md][t3-trouble])

### Architecture

```
   phone / browser / desktop                Cloudflare                       host machine
 ┌──────────────────────────┐   HTTPS   ┌──────────────────────┐         ┌──────────────────────────┐
 │ Clerk sign-in (JWT)      │──────────▶│ relay Worker         │         │ T3 server (environment)  │
 │ DPoP key per device      │ list envs │  relay.t3.codes      │ signed  │  Ed25519 cloud-link key  │
 │                          │ /connect  │  PlanetScale via     │ mint    │  issues its own sessions │
 │                          │◀──────────│  Hyperdrive, Axiom   │────────▶│                          │
 │                          │ bootstrap │  APNs/FCM push       │(through │                          │
 │                          │  cred     │  Cloudflare API      │ tunnel) │                          │
 │                          │           └──────────────────────┘         │                          │
 │                          │   HTTPS + WebSocket (all real traffic)     │  cloudflared run         │
 │                          │──────────▶ prod-<digest>.<tunnel zone> ───▶│  (TUNNEL_TOKEN, outbound │
 └──────────────────────────┘   Cloudflare edge terminates TLS          │   TCP/UDP 7844)          │
                                                                       └──────────────────────────┘
```

**The relay is a control plane, not a data path.** It is a Cloudflare Worker (deployed with Alchemy) backed by PlanetScale Postgres through Hyperdrive, with Axiom for traces and APNs/FCM for push. It links environments to accounts, provisions and tracks one Cloudflare named tunnel per host, mints short-lived connect credentials, lists environments and devices, and delivers push and Live Activities. "Regular HTTP and WebSocket traffic goes directly from clients to the environment's tunnel hostname—the relay Worker is not in the data path." The one forwarded exception is automation webhooks. ([06_t3-connect.md][t3-connect], [infra/relay/README.md][t3-relay])

**The tunnel is a stock Cloudflare Tunnel.** The relay creates a remotely managed tunnel through the Cloudflare API, routes `prod-<digest>.<RELAY_TUNNEL_ZONE_NAME>` to it, and hands the host a connector token. The host downloads a pinned `cloudflared` (2026.10.4, checked by SHA-256, from Cloudflare's GitHub releases) and runs `cloudflared … run` with `TUNNEL_TOKEN` set. The tunnel only ever exposes the server's own loopback origin. ([relayClient.ts][t3-relayclient], [ManagedEndpointRuntime.ts][t3-runtime], [06_t3-connect.md][t3-connect])

**Tunnel lifetimes are managed carefully because tunnels are scarce.** A normal shutdown releases the tunnel but keeps the hostname reservation. Idle tunnels are reclaimed 5–10 minutes after a host goes offline and recreated on reconnect. Every allocation change bumps a `generation`, so a late cleanup cannot delete a tunnel a restart reused. Account deletion is a Clerk webhook plus a five-minute cron that tears down tunnels. ([06_t3-connect.md][t3-connect], [remote-access.md][t3-remote], [02_connect-setup.md][t3-setup]) The reason shows in Cloudflare's limits: an account gets 1,000 tunnels free, and each tunnel beyond that costs $4.50 a month under Tunnels for Platforms. ([CF account limits][cf-limits], [CF Tunnels for Platforms][cf-tfp])

### Identity, keys and trust

- **Cloud identity is Clerk.** Interactive clients use Clerk session-template JWTs (audience `t3-code-relay`). The CLI is a public PKCE OAuth client with a loopback redirect, and SSH or headless logins use the OAuth device authorization grant. ([06_t3-connect.md][t3-connect], [02_connect-setup.md][t3-setup])
- **The environment keeps its own authority.** "A relay token is never an environment login." The environment issues scoped sessions (`orchestration:operate`, `terminal:operate`, `filesystem:read`, …). A full-scope session is a shell as the server's OS user. ([04_environment-auth.md][t3-auth], [SECURITY.md][t3-security])
- **Connecting is a DPoP-bound bootstrap.** The client sends `/v1/environments/:id/connect` its proof-key thumbprint. The relay sends the environment a signed mint request through the tunnel. The environment returns a one-time bootstrap credential bound to that key, signed by its own Ed25519 cloud-link key. The client redeems it directly with the environment for a session. "The relay never sees session tokens, and a bootstrap credential is useless without the client's proof key." ([06_t3-connect.md][t3-connect], [relay.ts contracts][t3-contracts], [environmentKeys.ts][t3-keys])
- **Mutual authentication.** The environment accepts only replay-guarded relay proofs for its own ID. The relay checks the environment's signed response against the request nonce and the client's key, "so nothing behind the tunnel can impersonate the environment". ([06_t3-connect.md][t3-connect])
- **The stated trust assumption:** "A compromised relay signing key can mint for linked environments." Device approval is the mitigation. It moves trust from the relay to approved DPoP key thumbprints, and revoking a key cuts every session it holds. ([SECURITY.md][t3-security], [06_t3-connect.md][t3-connect])
- **Sockets:** long-lived tokens never go in socket URLs. Clients mint short-lived WebSocket tickets over authenticated HTTP, and every RPC checks its own scope. ([04_environment-auth.md][t3-auth])
- **Routes are untrusted hints.** A client checks that a route answers as the expected environment before sending credentials, and never downgrades a token paired over HTTPS to HTTP. ([05_remote.md][t3-remote-int])

### What is *not* end-to-end encrypted

T3 Connect's privacy rests on access control, not on content secrecy from the infrastructure:

- **Cloudflare sees every byte in plaintext.** A tunnel's public hostname is served by Cloudflare: "Traffic flows through Cloudflare's network to your origin, with full CDN and security applied" ([CF Tunnel][cf-tunnel]). The visitor's TLS session ends on Cloudflare's certificate ("the SSL/TLS certificates that Cloudflare presents to visitors connecting to your domain", [CF edge certificates][cf-edge]), and Cloudflare "manages two connections: one between your visitors and Cloudflare, and the other between Cloudflare and your origin server" ([CF SSL modes][cf-modes]). So the WebSocket's content, including prompts, replies, diffs and terminal bytes, is readable at Cloudflare's edge. T3's docs never claim end-to-end encryption. Its bearer and DPoP layer protects who may connect, not what passes through.
- **The relay sees push content.** "Publish agent activity" sends the relay each thread's project title, thread title, phase, headline, optional detail and model name, signed by the environment, so it can drive APNs, FCM and Live Activities. ([relay.ts contracts][t3-contracts], [mobile-notifications.md][t3-push])
- **The relay sees metadata:** which account owns which environments and devices, when hosts are online, and connect times. It also receives mobile crash and telemetry data (`/v1/mobile/observe` → Axiom). ([05_relay-observability.md][t3-obs])

### Hosted, and what self-hosting it takes

T3 Connect is a hosted service of T3's. "T3 Connect is disabled in a fresh clone". A build only uses Connect when it is configured with a Clerk publishable key, a JWT template, a CLI OAuth client ID and a relay URL, and "client and bundled-server builds embed these values at build time" ([02_connect-setup.md][t3-setup]). So running your own means more than deploying the relay. It also means your own Clerk instance (with the device grant enabled), your own Cloudflare API and tunnel zones, PlanetScale and Axiom, and building every client against them. There is no switch in a stock T3 build to point at another relay. The host side alone (LAN, Tailscale, SSH) needs none of this.

### What it costs T3 to run

Clerk (with the device grant enabled on request), a Cloudflare Worker with Queues and Durable Objects (webhook inbox), two Cloudflare DNS zones (API and tunnels), PlanetScale Postgres, Axiom, an APNs key, an FCM service account, Cloudflare Email Sending for deletion notices, and per-stage preview deploys from CI. The relay is versioned apart from the app and redeploys on every push to `main`. ([infra/relay/README.md][t3-relay]) This is a real service with on-call alerts, not a side project.

### Adjacent T3 features Connect enables

- **Hosted web as a pure client:** a hosted pairing URL puts the secret in the URL fragment so it never reaches `app.t3.codes`. ([05_remote.md][t3-remote-int])
- **Guest links:** HMAC tokens to read one thread. They require that Connect still serves the link's hostname. ([04_environment-auth.md][t3-auth])
- **Peer links** (one environment's agents driving another) go over the same routes. ([05_remote.md][t3-remote-int])
- **Background push** works only through Connect. "Direct/Tailscale connections alone do not deliver background push notifications." ([mobile-notifications.md][t3-push])

## Part 2. What Sotto has today

### Topologies

| From → to | Route | Who listens | How it's found | Reconnect |
|---|---|---|---|---|
| Desktop → headless host | SSH launch, then a WebSocket over `ssh -L 127.0.0.1:…` forward | Host on `127.0.0.1` only (`src/host/socketServer.ts`) | SSH config plus the `tailscale status --json` device list (ADR-0034, `src/main/hosts/tailscale.ts`) | Tailnet first (ADR-0053): 60 s of tailnet-only retries, then SSH. A host held on SSH retries the tailnet every 5 min (`src/main/hosts/hostConnectionPlan.ts`) |
| Desktop → host over tailnet | `https://<machine>.<tailnet>.ts.net:8443` (or `:10000`), Tailscale Serve → loopback | Host's tailnet listener | Learned at launch or from hello, kept in `remote-host-tailnet.json` | As above. Pairing and the `remote-answer` grant stay on SSH |
| Phone → desktop | Tailscale Serve `--https=8443 http://127.0.0.1:<port>` (Funnel never) | Desktop engine's phone access (`src/main/phones/phoneAccess.ts`, ADR-0033) | The user types a machine name. The app resolves it through MagicDNS and tries 8443, 10000, then 443 (`apps/ios/Sources/SottoCore/HostFinder.swift`). Only `https://*.ts.net` is accepted (`Wire.swift`, `HostEndpoint`) | Jittered backoff from 1 s to a 30 s cap. Backgrounding cancels it (`docs/host-protocol.md`) |
| Phone → headless host | Same, through the host's tailnet listener (`src/host/phones.ts`, ADR-0050) | Host | Same | Same |
| Desktop → desktop (team link, Owl) | Serve on 8445–8447, one route `/teams/v1`, 16 KB bodies (ADR-0186, `src/main/teams/teamListener.ts`) | Each desktop | A code (30 min, five wrong tries) creates a 30-day link. Both owners must share machines in Tailscale | — |
| Host → host | The desktop relays work between hosts over connections it already holds. Direct host links (ADR-0105) are decided but not built | — | — | — |

Nothing binds `0.0.0.0` or uses LAN multicast, and Sotto has no outbound tunnel client. **A phone that is off the owner's tailnet cannot reach anything.** Android looked at embedding a Tailscale node (tsnet) and did not adopt it (`docs/research/2026-10-04-android-sign-in-with-tailscale.md`).

### Pairing, identity and keys

- **Pairing code:** 8 characters from a 30-character alphabet (about 39 bits), valid 5 minutes, single use, held in memory (`src/main/agents/pairing.ts`). A headless host mints one over SSH (ADR-0025, ADR-0050).
- **Client token:** 32 random bytes, shown once, stored as HMAC-SHA256 under a per-install secret in `paired-clients.json` (mode 0600). It has no expiry. The cap is 1,000 clients.
- **Session:** `POST /v1/session` with the token returns an HMAC-signed `clientId.expiry` that lasts 12 hours (`SESSION_LIFETIME_MS`). A WebSocket upgrade needs a live session.
- **Authority is separate** (ADR-0004): a `remote-answer` policy record decides whether a client may answer. Pairing a phone by code writes one (ADR-0033, October 30 amendment). Desktops are recognised only through `desktop-clients.json`, which only the launch script writes, over SSH.
- **Secrets at rest:** the desktop uses the OS credential store (`remote-host:<id>`). A headless host keeps `credentials.json` under AES-256-GCM with a scrypt key (`src/host/credentials.ts`, and `crates/sotto-core/src/credentials.rs` for Rust). The iPhone uses the Keychain (`Sotto.host-client`) and Android the Android Keystore.
- **Crypto inventory:** HMAC-SHA256, AES-256-GCM and scrypt. There is **no key agreement, no device keypair, no certificate pinning and no end-to-end encryption**. Transport security is Tailscale's (WireGuard), plus Serve's Let's Encrypt certificate for `*.ts.net`.
- **Two code facts a relay would hit.** `originAllowed()` refuses any browser `Origin` that is not loopback or explicitly configured (`pairing.ts`). The pairing brute-force budget (10 a minute) keys on `X-Forwarded-For` or the socket address (`socketServer.ts`), so every relayed caller would share one bucket.

### Host protocol v1 (`docs/host-protocol.md`)

- JSON over HTTP/1.1 for `health`, `pair`, `session`, `revoke` and admin. A WebSocket at `/v1/socket` carries one UTF-8 JSON text frame per message, up to 16 MiB, with `permessage-deflate` for desktops and phones.
- `v: 1` is frozen. Changes arrive as optional fields and named **host features** listed in health or hello, and a client uses only what is listed. A tailnet listener's hello can list a different set per client.
- Handshake: token → session → upgrade with `Authorization: Bearer <session>` → `hello {afterSeq?, accepts?}`, which returns the shell, `capabilities.mayAnswer`, `features`, `latestSeq` and `hasMore`.
- Requests are `{v:1, id, session, op, …}` against a **closed allow-list**, `REMOTE_COMMANDS` in `src/host/remoteCommands.ts`. A command `id` replays its result for 5 minutes instead of running twice, and `afterSeq` pages retained events.
- Limits: 32 clients, 100 requests a second, 32 unanswered requests per client, 25 s desktop pings and 10 s phone liveness rounds.
- **Volume matters.** A phone's connect once took 10–30 s on a slow network (`docs/perf/2026-11-01-phone-connect-size.md`), and a thread-list push is about 209 KB on forge. Anything Connect adds must not undo the compression and trimming work.

### Rust host status (superseded December 5, 2026)

*Historical note (2026-12-05): ADR-0214 and ADR-0215 were superseded and both the Rust workspace and opt-in Owl wiring were removed; Sotto stays on the Node/TypeScript runtime.*

`crates/sotto-host` with `crates/sotto-core` already mirrors pairing, signed sessions, the credential format, the tailnet listener and phone access through the system Tailscale CLI (`phones.rs`), on protocol v1 unchanged (ADR-0214). It is opt-in per host behind the Owl feature `rust-remote-host`, and Node is still the default. On the desktop, phone access lives in the Node engine (ADR-0210), and ADR-0215's Rust desktop engine does not take it on. **So the process that would own a Connect client is the one that owns the loopback listener: the desktop engine (Node), or the host (Node or Rust).** Until the Rust cutover finishes, host-side Connect means two implementations or a deliberate choice of one.

### Privacy commitments Connect collides with

- `AGENTS.md`, "Private": "Zero telemetry: no analytics, no product events, no crash upload, no account … A feature that would add a host … is an ADR and a README change before it is a patch."
- `README.md`, "Privacy and cost": "Sotto has no account of its own and collects nothing about you." The section names about three dozen third-party hosts and **no Sotto-operated one**.
- **ADR-0033**, option 3: "A relay. A Sotto service both sides connect out to. Rejected: it adds a host every thread's content would pass through, an account to run it, and a party the README would have to name; Tailscale already gives a private, authenticated route between the owner's own devices."
- **ADR-0088**, decision 1: "No relay server, and no other private network. Sotto runs no server of its own, and Tailscale Funnel is never used." Why: "A relay would be a new host, a new party to trust and a service to keep running."
- ADR-0105 (option 4), ADR-0186 and `docs/plans/teams-watchers.md` repeat the rejection. ADR-0124 and ADR-0206 rule out Funnel and relays. ADR-0218 rejects a public tunnel for webhooks.
- **ADR-0179** (product events through a Cloudflare Worker at `events.saysotto.com`) was **reversed on November 24, 2026**, and #2861 removed the Worker code. Sotto has no `workers/` folder and no Sotto-run endpoint in the tree. _Unverified:_ whether that Worker or the `saysotto.com` zone on Cloudflare is still deployed. Check the Cloudflare account before assuming either way.

### Gaps against a T3-Connect-style feature

1. No route that works off the tailnet: phones need Tailscale on both ends, and hosts need SSH or Tailscale.
2. No outbound connector and no Sotto-run rendezvous point.
3. No device keys and no end-to-end channel, which a relay carrying thread content would need.
4. A headless host's pairing, revocation and `remote-answer` grant need SSH. A host reachable only through a relay needs another trusted way to start pairing.
5. No background push. iPhone notifications are local and stop with the connection (ADR-0051, `apps/ios/Sotto/Alerts.swift`). There is no APNs or FCM code.
6. No directory of "my machines" beyond saved hosts and the tailnet device list.
7. Relay-unfriendly assumptions in code: the `Origin` check that admits only loopback or configured origins, the `X-Forwarded-For` budget, `HostEndpoint` accepting only `*.ts.net`, and `permessage-deflate` living at the WebSocket layer.

## Part 3. Designing Sotto Connect

### What "equivalent" should mean for Sotto

T3 Connect gives three things: **reach from anywhere without network setup**, **sign-in-once discovery**, and **push**. Sotto should match the first fully. It should match the second without an account, by pairing devices with keys. Push should be a separate, later decision. Sotto should *not* match T3's trust model: in T3's, the infrastructure can read the traffic.

Design rules taken from Sotto's own documents:

- **Blind:** the relay never sees prompts, replies, file contents, thread titles or tokens. It sees ciphertext, sizes, timing and IP addresses, and the README says exactly that.
- **No account.** Identity is keys exchanged at pairing. Connect stores no user, email or list of machines.
- **Grants nothing** (ADR-0004). Pairing over Connect writes the same records as pairing by code. Connect is a route, never a permission.
- **Added, not replacing.** Tailnet first, Connect second, SSH as the way in that always works. Turning Connect off loses nothing.
- **Protocol v1 unchanged inside.** Connect is a new kind of listener, like the tailnet listener, with the same admission rules, allow-list and features.
- **No new npm production dependency.** `node:crypto` already has X25519, ChaCha20-Poly1305, HKDF and SHA-256.

### Options considered

| | A. T3-style: Cloudflare Tunnel per host plus an account | **B. Blind end-to-end relay (Worker and Durable Object)** | C. iroh: peer-to-peer QUIC with a relay fallback | D. Tailscale only, with easier setup |
|---|---|---|---|---|
| Reach off the tailnet | Yes | Yes | Yes, direct when hole punching works | No (still needs Tailscale) |
| Who can read content | **Cloudflare (TLS ends at its edge)** | Nobody but the endpoints | Nobody but the endpoints | Nobody but the endpoints |
| Account | Yes (Clerk or similar) | No | No | Tailscale's |
| New hosts in the README | Sotto relay, Cloudflare edge, identity provider | Sotto relay (on Cloudflare) | n0 relays, or Sotto's own relay on a VM | None |
| Per-host binary | `cloudflared` (about 40 MB, pinned download) | None | iroh compiled into each client and the host | Tailscale |
| Client work | Small (HTTPS to a hostname) | Moderate: Noise and framing in Node, Swift, Kotlin and Rust | Large: iroh in Rust, plus FFI or ports for Node, Swift and Kotlin | Small |
| Ops and cost | Tunnel lifecycle, 1,000-tunnel cap then $4.50 per tunnel a month, an identity provider, a database | One Worker and one DO class, no database, cents per user | A relay VM with UDP 443/3478 (n0's public relays are rate-limited, "suitable for development and testing") | None |
| Fit with the ADRs | Breaks Private on two counts | Supersedes "no relay" only | Supersedes "no relay" only | Fits ADR-0088 as is |

Sources: [CF account limits][cf-limits], [CF Tunnels for Platforms][cf-tfp], [iroh relays][iroh-relays].

**Recommendation: B, with D kept as the default route** and C noted as a possible later direct path. Option A is listed only for comparison. If Zach decides content secrecy from the infrastructure doesn't matter, A becomes viable, but it would contradict `AGENTS.md`, not just an ADR.

### Recommended architecture (option B)

```
 iPhone / Android / desktop-as-client                Cloudflare                       desktop or headless host
┌───────────────────────────────┐        ┌──────────────────────────────┐        ┌───────────────────────────────┐
│ pinned host key (from QR)     │  wss   │ Worker: connect.saysotto.com │  wss   │ Connect agent (outbound only) │
│ own device key (Keychain)     │───────▶│  /v1/route/<routeId>         │◀───────│  proves routeId = H(hostKey)  │
│ Noise IK / IKpsk2 handshake   │        │ Durable Object per routeId:  │        │  idle WebSocket, hibernates   │
│ host protocol v1 frames,      │◀══════▶│  forwards opaque binary      │◀══════▶│  decrypts and feeds the same  │
│ deflated, then encrypted      │ cipher │  frames, stores nothing      │ cipher │  socket server as a 3rd       │
└───────────────────────────────┘  text  └──────────────────────────────┘  text  │  listener kind ("connect")    │
                                                                                └───────────────────────────────┘
```

**Relay (about 300 lines of Worker code).**

- The Worker validates the path and upgrades to the Durable Object named `routeId`.
- **The host attaches** by signing a relay challenge with the Ed25519 half of its Connect key (X25519 can't sign), where `routeId = SHA-256(hostSigningPublicKey)` truncated. Nobody else can sit on a host's route, and the relay needs no stored registration, so nothing is persisted.
- **Clients attach** with `routeId` and a client connection ID. The DO gives each a channel to the host and forwards binary frames both ways.
- **Hibernation API:** an idle host socket costs no duration. The host sends nothing until a client arrives.
- **Limits:** clients per route (for example 8), bytes per minute per route, frame size, idle timeout, and attach attempts per IP. These keep the relay from becoming a free general-purpose tunnel and cap Zach's bill.
- **No logging** of anything but stable event names and counts. Cloudflare's own request logs see IP addresses, and the README must say so, as ADR-0179's draft did.

**End-to-end channel (the part that matters).**

- **Keys.** Each Connect host gets an Ed25519 key for the relay and a static X25519 key for handshakes (the OS credential store on a desktop; on a headless host a mode-0600 file in its data folder, as the pairing secret is kept, since a host without a key file cannot write `credentials.json`). Each client device gets a static X25519 key (iPhone Keychain, Android Keystore-wrapped, desktop credential store).
- **Pairing** uses Noise `IKpsk2`. The QR or link carries `sotto://connect#<relay>/<routeId>/<hostPublicKey>/<pairingSecret>`, with the secret in the fragment as T3 does. The client knows the host's key (IK), and the one-time pairing secret is the PSK. So a relay or eavesdropper can neither impersonate the host nor brute-force the code: a wrong secret fails the handshake, and offline guessing needs a recorded handshake *and* breaks against 128+ random bits. Inside the channel, the existing `pair` exchange runs as today and gives the client its bearer token. The host also records the client's static key next to its `paired-clients.json` entry.
- **Reconnects** use Noise `KK` (or IK with the client's key checked against the record). This gives forward secrecy per connection, and the bearer token and session exchange run unchanged inside. **Revocation** is the existing Remove, plus forgetting the client's static key; the relay plays no part.
- **Framing.** Length-prefixed records. A logical channel per stream: an `http`-style request and response channel for `health`, `session` and `revoke`, and one `socket` channel carrying today's JSON messages one-to-one. Each record is one Noise transport message, at most 65,535 bytes, so a longer message is cut across records, and periodic rekeying follows Noise's guidance.
- **Compression moves inside.** Deflate each message before encrypting, since `permessage-deflate` between client and relay would compress only ciphertext. _Risk:_ compress-then-encrypt leaks sizes. The relay sees lengths, and an attacker who can inject text into a thread could in principle probe a secret in the same compressed frame, as in CRIME and BREACH. Mitigate by never compressing frames that carry tokens or sessions, and by using a fresh compression context per message (no shared dictionary across frames).
- **Libraries.** Rust: `snow`, a mature Noise library. Node: `node:crypto` primitives with a small hand-written Noise state machine, held to the official Noise test vectors. Swift: CryptoKit primitives (X25519, ChaChaPoly, HKDF) with the same vectors. Kotlin: Tink or the JDK's X25519 (API 33+). Hand-rolled Noise in three languages is the main implementation risk, so share one test-vector suite across all four.

**Host side.**

- A **"connect" listener kind** next to loopback and tailnet. Admission and hello's feature set follow the tailnet listener's per-client rules. Desktops are still recognised only through `desktop-clients.json`. The Origin and `X-Forwarded-For` checks get Connect-specific equivalents: the client's static key and the Noise session, not an IP address.
- The desktop owns it in the engine where `PhoneAccess` lives. A headless host owns it in the Node host now and the Rust host at cutover. Alternatively it ships in the Rust host only and waits for the cutover; that is a decision for Zach.

**Client side.**

- `HostEndpoint` gains a Connect form alongside `https://*.ts.net`. A computer saves an ordered route list (tailnet, then Connect), like T3's "reach one machine several ways". **A route is a hint, and the pinned host key is the identity**, so a client never sends a token to a route that hasn't completed the Noise handshake with that host's key.
- The desktop, acting as a client to its hosts, can use Connect to reach a host that is on neither the tailnet nor SSH. Pairing a desktop still needs the launch script or the host's own terminal (see onboarding).

### UX and onboarding

All copy below is draft, in Sotto's plain-words style. A real UI change needs a prototype first (per Zach's `CLAUDE.md` and `AGENTS.md`'s mock-up rule).

1. **Desktop, Settings › Phones (or Hosts and phones).** A new switch: **Reach this computer from anywhere (Sotto Connect)**. The line under it: "Your phone connects through Sotto's relay when it can't reach this computer on your tailnet. The relay passes along encrypted data it cannot read. It sees when you connect and your IP address." Turning it on generates the host key and opens the relay connection.
2. **Pair a phone.** The **Pair a phone** dialog that exists today shows a **QR code** next to the 8-character code. Scanning it in the iPhone app (or with the Camera, through a `sotto://connect` link) pairs over Connect at once. No Tailscale and no typing. The 8-character code keeps working for the tailnet path.
3. **Headless host.** If the host is already added over SSH, **Hosts › forge › Phones…** gains the same QR, minted over SSH as today. A host without SSH from any desktop (a VPS) runs `sotto-host connect` in a terminal, which prints a QR and a `sotto://connect#…` link. The phone scans the QR. A desktop pasting the link into **Add host › Paste a Connect link** is a later decision (ADR-0224 keeps desktop pairing on SSH). A shell on the host is the owner's consent, the same trust as SSH. This is the nearest equivalent of `npx t3 connect` with no account.
4. **Phone.** **Add computer** offers **Scan code** first, then **Type a machine name (Tailscale)**. Each computer shows its route as a small line: "on your tailnet" or "through Sotto Connect".
5. **Many machines (later, optional).** **Add my other computers** on the phone: an already-paired desktop sends the phone a Connect link for each of its hosts over the end-to-end channel. Each host then pairs the phone through the desktop's existing admin path. This gives T3's "sign in and pick the environment" without an account.
6. **Off.** Turning Connect off closes the relay connection and drops the route. Paired devices keep their pairing for the tailnet. **Forget this phone** removes its key and token as today.

### What it would cost to run (estimates)

Figures are from [Cloudflare's Durable Objects pricing][cf-do] as of December 2026, and the usage numbers are assumptions.

- **Free plan.** Durable Objects run on Workers Free (SQLite-backed only): 100,000 requests a day and 13,000 GB-s a day. One owner's phones and computers fit inside it.
- **Workers Paid ($5 a month minimum).** 1M DO requests are included, then $0.15 per million. Incoming WebSocket messages bill at 20:1, and **outgoing messages are free**. 400,000 GB-s of duration is included, then $12.50 per million GB-s. Hibernated sockets accrue no duration.
- **Per active user:** half an hour a day of a phone in the foreground, at 128 MB × 1,800 s × 30, comes to about 6,750 GB-s a month. About 60 such users fit in the included duration, and after that it's about **$0.08 per user a month**. Requests are negligible: about 20,000 host→relay messages a day comes to 30,000 billed requests a month. Idle hosts with no client attached cost close to nothing.
- **Compared with option A:** 1,000 tunnels are free, then $4.50 per tunnel a month ([CF Tunnels for Platforms][cf-tfp]), plus an identity provider, a database and lifecycle code. T3 runs Clerk, PlanetScale, Axiom, APNs, FCM and preview stages ([infra/relay/README.md][t3-relay]).
- **Ops footprint.** One Worker, one DO class and a DNS name (for example `connect.saysotto.com`), deployed by `wrangler` from CI. No database, no secrets beyond the deploy token (ADR-0224 adds Apple's push signing key and a push grant key once push is in), no user data to delete, and nothing to restore. The one real ops duty is the abuse limits.
- **Latency.** A DO lives in one place (near where it was first created). A phone abroad talking to a host at home pays the trip to the DO's location. That is acceptable for a chat-like protocol; a later direct path (option C) would remove it.
- **Self-hosting.** Because the relay is blind and stateless, the same Worker can be deployed to the user's own Cloudflare account. A Settings field, **Relay address**, would let privacy-maximalists run their own. A tiny Rust relay binary for a VPS speaking the same protocol is a cheap add-on.

### Phased plan

| Phase | What | Gate |
|---|---|---|
| 0. Decide | ADR "Sotto Connect: a blind relay as a second route". It supersedes ADR-0088 decision 1's "no relay" line and amends ADR-0033's option 3 and ADR-0105. It adds the host to the README's "Privacy and cost", states exactly what the relay sees, and adds the terms *Sotto Connect*, *Connect route*, *Connect key* and *Relay* to `CONTEXT.md`. Ask Zach Owl or stable (recommend **Owl**, `src/shared/owlFeatures.ts`). HTML prototype of the switch, the QR dialog and the phone's Scan code. | Zach approves the ADR and picks from the prototype |
| 1. Spike | Worker and DO relay on a personal stage. Noise IK/KK in Node plus Swift against shared test vectors. forge host ↔ iPhone over cellular. Measure connect time and a thread-list push against Serve, and DO GB-s per hour. | Connect time within about 1.5× the tailnet's. No plaintext in relay or Worker logs. Cost per hour as estimated |
| 2. Phone → desktop | Desktop engine "connect" listener. iPhone `HostEndpoint` Connect form, route list and QR pairing. Abuse limits. Tests: the adapter and host-service contracts over a Connect listener; a negative test that a wrong key or PSK never yields a token; a test that the relay sees no JSON. | Owl release, iPhone TestFlight hand test off Wi-Fi |
| 3. Headless hosts | Node host listener, `sotto-host connect` QR or link (desktop **Paste a Connect link** later). The Rust host at cutover parity, mirroring `phones.rs`. | Forge reachable from a phone with Tailscale off |
| 4. Android | The same channel in Kotlin. Android is not in CI yet (ADR-0059), so verification is `./gradlew` on forge plus a device. | Hand test |
| 5. Optional | (a) Encrypted push: APNs or FCM with the payload encrypted to the device, decrypted by a Notification Service Extension. The relay holds an APNs key and Apple or Google become named hosts. **Separate ADR** (Zach brought it into ADR-0224 instead). (b) Team links over Connect (removes "share machines in Tailscale"). (c) A direct path through iroh or hole punching. (d) Self-hosted relay setting. | Each its own decision |

### Risks

- **Cryptography written by hand** in three languages. Mitigate with Noise test vectors shared by all four, `snow` as the reference, and a focused security review of the handshake and framing before Owl.
- **A new trust surface:** the relay can deny service, link connection times to IP addresses, and see traffic sizes. These are stated, not hidden. A malicious relay still cannot read content or impersonate the host, because the host key is pinned from the QR.
- **Abuse and cost exposure** from an open relay. Limits per route and per IP, an attach challenge, and a kill switch in the Worker.
- **Compression oracle** (above), if compression is not kept per message and off for secrets.
- **Two host implementations** during the Rust cutover.
- **Cloudflare dependency.** An outage takes Connect down; the tailnet and SSH still work. Workers frame and size limits change over time, so chunking must not assume a fixed number.
- **Backgrounding:** Connect does not fix iOS suspending the socket. Background alerts still need push (phase 5).
- **Scope creep:** Connect should not become an account system. "Add my other computers" uses existing pairings, not a directory.

### Open decisions for Zach

Zach's picks on December 2, 2026, recorded in ADR-0224: draft the ADR; an **Owl** feature; **Sotto's relay plus an own-relay field**; phones reach **desktops and headless hosts** in the first release; **pushed alerts included, sealed to the phone**. Items 4, 7, 8 and 9 below are settled there as the agent's picks (tailnet first; Worker and Durable Object; pairing per computer; Node host first with the Rust host before its cutover gate).

1. **Should Sotto run a relay at all?** It reverses ADR-0088's "Sotto runs no server of its own" and adds a host to the README. Everything else depends on this.
2. **Who runs it:** Sotto-hosted on Zach's Cloudflare account by default, with an optional own-relay field (recommended), or bring-your-own only.
3. **Owl or straight to stable?** Recommend Owl.
4. **Route order:** tailnet first with Connect as fallback (recommended), or Connect whenever it is on.
5. **First surface:** phone → desktop only (recommended), or headless hosts in the same release.
6. **Push notifications:** in scope later (a new ADR plus Apple and Google push hosts), or never.
7. **Relay technology:** Worker and Durable Object blind relay (recommended), or start with iroh for direct connections.
8. **Pairing per computer by QR** in place of T3's sign-in-once account: acceptable as the price of having no account?
9. **Which process gets host-side Connect first:** the Node host now, or the Rust host only.

## Sources

T3 Code (`pingdotgg/t3code`, MIT, commit `6b94e86`):

- [docs/user/remote-access.md][t3-remote] · [docs/user/t3-connect-troubleshooting.md][t3-trouble] · [docs/user/mobile-notifications.md][t3-push]
- [docs/internals/06_t3-connect.md][t3-connect] · [docs/internals/05_remote.md][t3-remote-int] · [docs/internals/04_environment-auth.md][t3-auth] · [SECURITY.md][t3-security]
- [infra/relay/README.md][t3-relay] · [docs/operations/02_connect-setup.md][t3-setup] · [docs/operations/05_relay-observability.md][t3-obs]
- [packages/contracts/src/relay.ts][t3-contracts] · [packages/shared/src/relayClient.ts][t3-relayclient] · [apps/server/src/cloud/ManagedEndpointRuntime.ts][t3-runtime] · [apps/server/src/cloud/environmentKeys.ts][t3-keys]
- [Theo's launch post on X][t3-x]. I saw its text only through a search result and did not fetch the page.

Cloudflare and iroh: [Tunnel][cf-tunnel] · [account limits][cf-limits] · [Tunnels for Platforms][cf-tfp] · [edge certificates][cf-edge] · [SSL modes][cf-modes] · [Durable Objects pricing][cf-do] · [iroh relays][iroh-relays]

Sotto (in this repository): `docs/host-protocol.md`; ADR-0004, ADR-0025, ADR-0033, ADR-0034, ADR-0050, ADR-0051, ADR-0053, ADR-0088, ADR-0105, ADR-0124, ADR-0179, ADR-0186, ADR-0206, ADR-0210, ADR-0214, ADR-0215 and ADR-0218; `src/main/agents/pairing.ts`; `src/host/socketServer.ts`; `src/host/remoteCommands.ts`; `src/main/phones/`; `src/main/hosts/`; `src/main/teams/`; `crates/sotto-host/`; `crates/sotto-core/`; `apps/ios/Sources/SottoCore/`; `apps/android/…/core/Computers.kt`; `README.md` ("Privacy and cost"); `AGENTS.md` ("What Sotto is").

[t3-remote]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/user/remote-access.md
[t3-trouble]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/user/t3-connect-troubleshooting.md
[t3-push]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/user/mobile-notifications.md
[t3-connect]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/internals/06_t3-connect.md
[t3-remote-int]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/internals/05_remote.md
[t3-auth]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/internals/04_environment-auth.md
[t3-security]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/SECURITY.md
[t3-relay]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/infra/relay/README.md
[t3-setup]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/operations/02_connect-setup.md
[t3-obs]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/docs/operations/05_relay-observability.md
[t3-contracts]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/packages/contracts/src/relay.ts
[t3-relayclient]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/packages/shared/src/relayClient.ts
[t3-runtime]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/apps/server/src/cloud/ManagedEndpointRuntime.ts
[t3-keys]: https://github.com/pingdotgg/t3code/blob/6b94e86631389575dec8f5115849fc6641a67fe6/apps/server/src/cloud/environmentKeys.ts
[t3-x]: https://x.com/theo/status/2082277789395501263
[cf-tunnel]: https://developers.cloudflare.com/tunnel/
[cf-limits]: https://developers.cloudflare.com/cloudflare-one/account-limits/
[cf-tfp]: https://developers.cloudflare.com/tunnel/features/tunnels-for-platforms/
[cf-edge]: https://developers.cloudflare.com/ssl/edge-certificates/
[cf-modes]: https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/
[cf-do]: https://developers.cloudflare.com/durable-objects/platform/pricing/
[iroh-relays]: https://docs.iroh.computer/concepts/relays
