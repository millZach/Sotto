# Sotto Connect relay

The **Connect relay** of [ADR-0224](../../docs/adr/0224-sotto-connect-reaches-a-computer-through-a-relay-that-cannot-read-it.md), decisions 3 and 8, is a Cloudflare Worker. It joins one computer's WebSocket to its phones' WebSockets and forwards the sealed records between them. Sotto's relay also sends push grants and pushed alerts through Apple. To use your own Cloudflare account, follow [Run your own Connect relay](../../docs/guide.md#run-your-own-connect-relay).

It has its own `package.json`, outside the app's dependencies. Its tests run inside workerd, Cloudflare's runtime:

```sh
npm ci
npm run typecheck
npm test
```

## The wire

Two WebSocket paths, each for one relay ID written as the Connect link writes it (16 bytes, base64url without padding):

- `GET /v1/relay/<relay ID>/computer`: the computer that holds the relay ID.
- `GET /v1/relay/<relay ID>/phone`: a phone reaching that computer.

These paths need a WebSocket upgrade (`426` without one). Apart from the two push requests below, anything else is `404`.

**A phone's socket** carries records and nothing else: one binary message is one Noise transport message, at most 65,535 bytes, sent on as it is. Text, an empty message or a longer one closes the socket.

**The computer's socket** carries frames, one binary message each: a kind byte, then for every kind but `challenge`, `attached` and `proof` a connection number (4 bytes, big-endian) naming one phone connection, then the body.

| Kind | Way | Body |
|---|---|---|
| `0x00` challenge | relay → computer | 32 random bytes, sent as soon as the socket opens |
| `0x80` proof | computer → relay | The signing half's 32-byte Ed25519 public key, then its 64-byte signature over the attach message |
| `0x01` attached | relay → computer | None: this socket holds the relay ID |
| `0x02` phone opened | relay → computer | None |
| `0x03` phone record | relay → computer | One record from that phone |
| `0x83` record | computer → relay | One record for that phone |
| `0x85` admit | computer → relay | None: the computer opened that phone's first sealed record after the handshake, so it may stay |
| `0x86` close | computer → relay | None: close that phone, as the computer does for every failed handshake |
| `0x04` phone closed | relay → computer | None. It can arrive for a connection the computer already closed |

The attach message is the desktop's `attachMessage` in `src/main/connect/keys.ts`: `sotto-connect attach v1\n`, the relay's origin as UTF-8 after its length (2 bytes, big-endian), the relay ID and the challenge. The relay takes the origin from the address it was reached at, so a signature for one relay attaches nowhere else. The proof holds when the first 16 bytes of the key's SHA-256 are the relay ID and the signature verifies. A computer that proves the relay ID again, after a reconnect, replaces the one before, whose phones are closed.

## Pushes

Both requests go to Sotto's relay, even for a computer with its own relay. Send JSON in the POST body, at most 8 KiB. Write the Apple device `token` in lowercase hex (up to 256 bytes before encoding). All other binary fields use base64url without padding. Signed messages below are UTF-8, one LF between fields and none at the end.

- **Phone → `POST /v1/push/grant`** with `token`, `relayId` and `requestId` (16 fresh random bytes). The phone uses the request ID to match the background push to its pending request without naming the computer to Apple. Apple gets `aps` with only `content-available: 1`, plus `requestId` and `grant` outside it. The grant is `<expiry>.<MAC>`. Expiry is decimal Unix seconds 30 days ahead. The MAC is HMAC-SHA-256 over `sotto-connect grant v1\n<token>\n<relayId>\n<expiry>`. The relay keeps no copy and never returns it over HTTP.
- **Computer → `POST /v1/push`** with `token`, `relayId`, `grant`, `sealed` and `proof`. The proof is the 32-byte Ed25519 public signing key followed by its 64-byte signature over `sotto-connect push v1\n<token>\n<relayId>\n<grant>\n<sealed>`. The relay checks the key against the relay ID, the signature, the MAC and the expiry. Apple gets only `sealed` (nonce, ciphertext and tag) and `aps` with `mutable-content: 1` and the alert body “A thread on your computer needs a look.” The computer folds identical alerts for one thread within a minute before sealing them (slice 17). The relay never sees a thread ID.

In the last minute, the relay allows **30 pushed alerts per relay ID and 60 per IP address**. Anyone can ask for a grant, so grant requests count separately at **3 per relay ID and 12 per IP address**. Minute counts live in memory and can lapse on eviction.

Before each attempt through Apple, `RelayBudget` charges the request body and the Apple payload to the same UTC day's budget as the sockets. Requests the relay refuses cost no bytes. The only push events logged are `connect-push-sent`, `connect-push-failed` and `connect-limit`. No token, grant or alert goes to storage or a log.

Apple's acceptance gives an empty `204`. A refusal gives only its name. A `400` means `malformed`, `403` means `not-proven`, `410` means `token-gone` (stop using it), and `413` means `push-too-large` (Apple's payload exceeds 4,096 bytes). A `429` names `too-many-pushes` or `over-budget`, `502` says `push-failed` and `503` says `relay-off` or `push-off`.

### Secrets for pushed alerts and push grants

Only the operator of Sotto's relay sets these with `wrangler secret put` from this folder. Supply the values privately at the prompts. Leave them unset on an own relay. Its sockets work with pushes off.

| Secret | What to supply |
|---|---|
| `APNS_AUTH_KEY` | The full Apple APNs signing key in PEM format from the `.p8` file |
| `APNS_KEY_ID` | Its Apple Key ID |
| `APNS_TEAM_ID` | The Apple Developer Team ID |
| `PUSH_GRANT_KEY` | 32 random bytes encoded as base64url without padding |

The Worker signs an ES256 provider token with WebCrypto and reuses it for up to 50 minutes. It sends only to `api.push.apple.com` for `com.millzach.sotto.ios`. Tests generate their own keys and intercept the request with a fake Apple endpoint. The live check waits for slice 18.

## WebSocket refusals

Every socket refusal is a WebSocket close with a code and its name as the reason, which the apps word themselves. An attach refused before it reaches the relay ID's object is accepted and closed at once, so the apps read every refusal the same way.

| Code | Reason | When |
|---|---|---|
| 4000 | `relay-off` | The kill switch, `RELAY_OFF`, is `"true"` |
| 4001 | `too-many-attaches` | Its address made 30 attaches in the last minute |
| 4002 | `too-many-relays` | Its address holds 4 relay IDs already |
| 4003 | `over-budget` | The whole relay is past today's `DAILY_BYTE_BUDGET` (UTC). Open phones close at their relay's next report |
| 4004 | `relay-full` | The relay ID has 8 phones |
| 4005 | `no-computer` | No computer holds the relay ID |
| 4006 | `not-admitted` | The computer did not admit the phone within 10 seconds. A record or admit after them closes it at once |
| 4007 | `closed-by-computer` | The computer closed it |
| 4008 | `idle` | The phone carried nothing for 5 minutes. A record after them closes it rather than reviving it |
| 4009 | `too-much-data` | Its relay ID moved 64 MiB this minute, or its address 128 MiB |
| 4010 | `not-proven` | The computer's proof failed, or it did not come within 10 seconds |
| 4011 | `replaced` | The relay ID's key holder attached again |
| 4012 | `malformed` | Text, or a frame the relay does not take |
| 4013 | `record-too-large` | A record over 65,535 bytes. From the computer it closes the computer, and so its phones |
| 4014 | `computer-gone` | The phone's computer went away |

## Socket limits and what is kept

The socket limits in `src/wire.ts` follow ADR-0224. We'll tune them once we have measurements from the live relay. A relay ID costs nothing to make, so sockets have limits per relay ID in its own object, per address in one `AddressLimits` object for each address, and for the whole relay in one `RelayBudget` object.

- A relay ID's 64 MiB a minute is checked before each record is passed on. The address and whole-relay limits are counted in batches: a relay reports its bytes to its addresses every MiB and to the budget every 16 MiB, and once a minute while phones are connected, and closes what is over when the answer comes. So an address can pass its limit by up to a MiB from each relay ID it is on, and the relay its budget by up to 16 MiB from each busy relay ID, before the close. Checking those on every record would cost a call to another object for each one.
- At each minute's report a relay with phones asks the budget even when it has nothing to add, so a quiet phone closes too once other relays have spent the day.
- A relay's counts, its minute and the bytes it still owes its addresses and the budget, ride on its computer's socket, which keeps them through hibernation. A computer that attaches again takes them over, and one that comes back after leaving gets the minute it left with while the relay's object lives. One that leaves reports what it owed. A report that fails is owed again while a computer is attached. A relay that owes more than 16 addresses reports at once, so the socket's attachment stays small. An address's own minute lives in memory in its `AddressLimits` object, so an eviction there can only loosen that limit for a moment.
- These limits are counted, not ledgered. A report that fails after its computer has gone is lost, and one whose answer is lost after it counted may count twice. An `AddressLimits` evicted with its holds forgotten lets an address attach up to 4 more relay IDs before the renewals come back, and those stay attached until they end: the renewals restore the count but close nothing. A renewal racing an attach, or a lost answer to a handoff, can free one place early until the next renewal. And a relay drops what it owes past 64 addresses after failed reports, so its socket's attachment stays small.
- An address's hold on a relay ID lapses after an hour without a word from that relay, so a release lost to a failed call cannot lock an address out for longer. A relay with a computer attached wakes every 30 minutes to renew its holds with the number of connections it has from each address, without touching its hibernating socket. That puts back a hold an evicted `AddressLimits` forgot, so a waiting computer counts toward its address's 4 relay IDs for as long as it is attached. An attach whose handoff to its relay fails gives its hold back. Those two wake-ups an hour are all a waiting computer costs: nothing is sent on its socket. ADR-0224 records them under "Idle costs almost nothing" in decision 3.
- Only the day's byte count and the UTC day it counts are stored, in `RelayBudget`, so that an eviction cannot hand the day's budget back. The count is an aggregate of everyone's bytes; nothing keeps a relay ID, an address, a record or when anyone connected.
- Every attach checks the same `RelayBudget` object first so a new relay ID or address cannot start a fresh daily budget.
- Logs carry event names only (`logEvent`), and none is stored: observability is off in `wrangler.jsonc`, since Cloudflare keeps each line with its request's URL, which names the relay ID. They are read live with `npx wrangler tail`.

## Deploy and stop the relay

[Deploy Connect relay](../../docs/ci.md#when-each-job-runs) tests and deploys from `main` to the custom domain `connect.saysotto.com` on the `saysotto.com` zone. The first deploy waits for both Cloudflare secrets in GitHub. The [secrets for pushed alerts and push grants](#secrets-for-pushed-alerts-and-push-grants) live separately in the Worker. Without them, connections work and pushes are off.

`DAILY_BYTE_BUDGET` in `wrangler.jsonc` is **20,000,000,000 bytes (20 GB) per UTC day** across the whole relay. It counts both directions, including push requests and Apple payloads. Socket reports arrive in batches as described above.

To stop new connections and pushes, change `RELAY_OFF` in `wrangler.jsonc` to `"true"` and merge the change to `main`. Once deployed, the Worker refuses new attaches and pushes with `relay-off`. The switch does not close existing sockets. To resume, change it back to `"false"` and deploy the same way.
