# Moving Sotto to Rust and a native window

## Stopped on November 19, 2026

Zach stopped the whole conversion on November 19, 2026, and lifted the feature freeze with it. No Rust was written. Everything under "The plan as it stood" is kept as a record of what was decided and why; none of it is in force.

He stopped it when the bake-off's results were put to him for the toolkit pick. His reason was that there were too many workarounds to get features Sotto already has. He was then asked whether that covered the whole move or only the native window, and asked himself about a Rust backend under Tauri; he chose to stop all of it.

What the pick had in front of it:

- **GPUI** ran on the Windows laptop and on forge, and Zach passed its feel. It failed three must-pass rows: Arabic and Urdu on Windows came out reversed and unjoined, Orca could not read the transcript's text or typing, and the right-to-left caret in the composer was wrong on Linux. Narrator was not listened to and Japanese input on Windows was not checked. The editor, the Markdown view and selection would have had to be written again, because Zed keeps its own in GPL crates. An edit took 6 to 14 seconds to reach the screen.
- **Slint** ran on forge only and passed every must-pass row there. It was built on Windows but not measured there. Its built-in text cannot select across blocks in a transcript, its inline pill is a workaround, and its free licence asks for "Made with Slint" in an About screen or on the download page.
- **The web pane** would have needed Chromium as a component in a helper process, an accessibility bridge of Sotto's own, and H.264 and AAC given up.
- **Tauri with a Rust backend** keeps the React window, so none of that applies, but the two research notes linked below found its own costs: no change in feel on Windows, three engines instead of one, the browser tools lost on Mac and Linux without Chromium, and WebView2's data sent to Microsoft against the README. Nothing was built for it.

What stays from stage 0:

- **The referee harness** and the adapter contract across the socket (`docs/verification/2026-11-19-referee-harness.md`). Kept briefly after November 19 to hold the TypeScript host to its own recordings, then retired on December 6, 2026 after the Rust host workspace and opt-in wiring were removed (ADR-0214, #3003, #3006). `npm run test:referee` no longer runs in CI; the last revision on `main` carrying the harness is `69b932b35`.
- **The host faults it found, all fixed:** #2697, #2698, #2699, #2700 and #2720.
- **Stable.** The 47 Owl features sent to stable on November 18 stay there, and stable takes features again as ADR-0072 says.
- **The builds and their notes**, on `prototype/native-ui-gpui`, `prototype/native-ui-slint`, `prototype/web-pane-chromium` and `prototype/web-pane-electron-helper`. They never merge.

What ends: the feature freeze (`AGENTS.md` carries its rule from before November 18 again), the pick to give up H.264 and AAC in a web pane, and the direction ADR, which was never written.

## The plan as it stood

This plan takes Sotto off Electron, Node and TypeScript on Windows, Apple silicon macOS and Linux, and keeps every feature it has today. The backend becomes one Rust core. The window becomes a native Rust UI. A Chromium component stays for the panes that show web pages, and for nothing else. The iPhone and Android clients do not change and keep speaking host protocol version 1.

Zach picked this direction on November 14, 2026, on three question cards, after asking for a fresh reading and saying that time is not a limit on the conversion. On November 17 he added three more picks: one repository, a stable frozen at today's Owl, and no feature work until the port is done. The freeze began on November 18: stable 0.1.43 carries every Owl feature, and Owl 0.1.44-owl.20261118.2 is the newest Owl it names. No Rust is written yet.

Two earlier notes studied the same question: [native app options](../research/2026-10-26-native-app-options.md) and [the Rust backend and leaving Electron](../research/2026-11-05-rust-backend-and-leaving-electron.md). Both advised against starting, on the measured gain. This plan does not reopen that; it is about how. It was read from the code first and compared with the notes afterwards. Figures marked *(November note)* are theirs and were not measured again.

## What Zach picked

| Question | Pick | What it rules out |
| --- | --- | --- |
| Front end | A native Rust UI, chosen by a bake-off of GPUI and Slint on one hard screen | The React renderer in a webview, bundled or the system's |
| Web panes | Chromium stays as a component for Sotto's browser, the test iPhone and sealed pages, loaded only while such a pane shows. It is the component's published build, so H.264 and AAC video stop playing in a web pane (picked November 19; VP9, AV1, Opus and MP3 still play). | Rebuilding the browser tools on WKWebView and WebKitGTK; compiling Chromium ourselves for every update; Electron as the pane's helper |
| Feature work | Paused. Once the newest Owl is released, the only work is the port, and fixes. This replaces the November 14 pick, which kept features landing in TypeScript. | A port that chases a moving target |
| Stable | All 47 Owl features held on November 17 are sent to stable, so stable is what Owl is today. After that it takes no new features. It still takes fixes, and each hidden stage (1 to 3) once Owl has proved it. | A stable with no releases, which breaks when a provider's CLI changes; and a stable that takes all five stages in one update |
| Repository | One: a Cargo workspace in this repository | A second repository pinned to this one |

## Why this shape

- **The feel lives in the window, not the backend.** Main spends about 0.3 ms on a streamed chunk and the renderer 8 to 25 ms *(November note)*. WebView2 is the engine Electron already uses, so a Rust backend under a webview would feel the same on Windows. Only a UI drawn natively changes it.
- **The browser decides whether Chromium ships.** `src/main/tools/pageAutomation.ts` drives pages with Chromium's DevTools protocol: the accessibility tree, hit testing, trusted input, touch emulation for the test iPhone. Only WebView2 offers that protocol among the system webviews. Keeping every feature on Mac and Linux means Chromium stays for those panes.
- **Electron is already at arm's length.** Nine source files import it. `src/host` runs the same agent code headless under plain Node.
- **Every provider speaks a neutral protocol.** All ten adapters drive a spawned CLI over stdio, except OpenCode, which is loopback HTTP and server-sent events. Sotto's own tool servers are hand-written JSON-RPC over loopback HTTP, and the host socket is a hand-written WebSocket. None of it needs JavaScript.
- **OS integration is mostly helper programs today.** Windows compiles C# through PowerShell for the key listener and the paste. macOS uses a Swift key listener and `osascript`. Linux uses `hyprctl`, `wtype` and `wl-copy`. Rust calls the Windows and macOS APIs directly.

## The shape at the end

Crate names are suggestions.

| Part | What it is |
| --- | --- |
| `sotto-core` | A library: the coordinator, the ten adapters, the stores, host protocol version 1, the tool servers, plugins, Watcher, Council, delegation, hosts and updates |
| `sotto-host` | The headless host: the core and the socket server in one static binary for each system. A remote machine needs no Node. |
| `sotto` | The desktop app: the core in process, the native UI, the tray, the hotkey, the widget and the popup |
| Speech helper | Parakeet through the `sherpa-onnx` crate on Windows and Linux. The Swift Core ML helper stays on macOS. |
| Web pane component | Chromium Embedded Framework's published build, in a helper process of its own that is started when a web pane shows and ended when the last one closes. Each page is drawn off screen and reaches the window as a shared texture; input goes the other way. |

What stays as it is: the files on disk (`threads.sqlite`, `subagents.sqlite`, `usage.sqlite`, `memory.sqlite` and the JSON records), the provider CLIs, protocol version 1, and every rule in `AGENTS.md` under "What Sotto is".

## Rules for the whole port

- **The TypeScript host is the referee.** It stays the authority until the Rust host matches it frame for frame at the socket. One translator writing both code and tests agrees with itself, so the proof has to come from the old implementation, not from new tests.
- **Every stage ships, and any stage can be the last.**
- **One repository.** The Rust lives in this repository, in a Cargo workspace under `crates/`, outside npm the way `apps/ios` and `apps/android` are. The referee, the fake providers and the socket contract are here, and they only prove anything when both implementations are checked at the same commit. A feature that changes the protocol or a store changes both sides in one pull request, and each Owl is built from one commit. A second repository would need a version pin between the two, and the pin is where they would drift. Build output goes to one shared folder outside the worktrees (`CARGO_TARGET_DIR`), because a `target/` folder in every worktree would repeat ADR-0041's disk problem at several times the size.
- **Port whole owners, not requests.** The coordinator's state has one owner and its order rests on JavaScript running each step to completion *(November note: 344 such methods in the top six files)*. In Rust one task owns that state; adapters, stores and I/O are separate tasks that send it messages. Threads are for I/O and parsing, not for sharing the workspace.
- **A fix lands with a test at the boundary.** Features are paused, but providers keep changing and fixes keep landing. While both implementations live, a fix in `src/main/agents` comes with a socket contract case, a fake-provider case or recorded frames, and is made on both sides once the Rust side exists. A fix proved only by in-process unit tests is one the port has to rediscover.
- **Same files, both ways.** Rust reads and writes the stores in place, so a user can go back to the previous build. A schema change during the port is made in both implementations in one release.
- **Privacy is proved again.** No prompt text, transcript, protocol body or key in a log; no new host. The Chromium component's own network calls (component updates, safe browsing, variations, crash upload) are turned off and that is tested, or they become an ADR and a README change first.
- **Each crate is a decision.** ADR-0018's rule becomes an allow-list that the release checks (`cargo deny` or the like), with licences on it. GPUI is Apache-licensed. Zed's own application crates are GPL and are never copied.
- **Windows first, then Apple silicon macOS, then Omarchy.** Linux work never changes Windows or macOS behaviour.
- **All port work is behind Owl.** Each Rust part is an Owl feature with its own entry in `src/shared/owlFeatures.ts`, and nobody needs to ask. Stages 1 to 3 are sent to stable one at a time, when Zach says Owl has proved each. The native window stays on Owl until the crossing.

## Stage 0: prove and prepare

Nothing here ships to users, except the freeze. All of it is needed before the first port.

0. **The freeze.** Every held Owl feature is sent to stable in one pull request, as the nineteen were on October 23 (#1384), and a stable is cut from it. Feature work stops once the newest Owl is released, and `AGENTS.md` says so from that day. The switches of sent features are then deleted, so the Rust side never carries them. Done on November 18, 2026, but for the switches: #2675 sent the 47, stable 0.1.43 was cut from it, Owl 0.1.44-owl.20261118.2 followed, and `AGENTS.md` carries the freeze.

1. **The bake-off.** Build one hard screen twice, in GPUI and in Slint: a thread pane streaming a long turn with Markdown, code blocks, a diff and folded activity; the composer with an inline pill; a terminal pane; one dark and one light theme from the `--tt-*` tokens; a web pane inside the window with rounded corners. Check it at 1600x1000, 1280x800 and 820x560 on all three systems.
   - Measured against today's Electron window, the same way: frame time while streaming, typing latency, memory, launch time, binary size, and how long an edit takes to show.
   - Must pass: Narrator, VoiceOver and Orca read it; the keyboard path works; Arabic and Urdu lay out right to left; Japanese and Chinese input compose in the composer; it runs under Hyprland on Wayland; reduced motion holds.
   - Must pass, for design review: three variants of one component reach Zach through a link that opens on his laptop and his phone, as the real toolkit running in a page or as captures of it, and the time from an edit to the screen is recorded. An HTML draft still settles a direction; this settles the look that ships.
   - The feel is Zach's to judge. If neither toolkit passes, the question goes back to him before anything else is built.
2. **The web pane spike.** Run `pageAutomation.ts`'s fixed command list through the Chromium component on all three systems. Rebuild ADR-0060's seal (no network, no permissions, no downloads, its own scheme) and try to break it. Check the test iPhone's emulation, and the shared-texture path under Wayland on forge. Done on November 19, 2026, on forge, the Windows laptop and a GitHub macOS runner (issue #2690): the command list, the seal, the test iPhone and the shared texture all work on the three systems, and the hardened component makes no request of its own. What it changes is under "What the web pane needs" in stage 4. The code, three notes (`docs/research/2026-11-19-web-pane-chromium-component.md` and its `-windows` and `-macos` halves) and the evidence are on `prototype/web-pane-chromium`.
3. **The referee harness.** Record the TypeScript host's wire frames across the 23 fake provider programs. Build a runner that starts either host binary, replays the same script and compares frames, with IDs and times normalised. Move `adapterContract.ts` to run across the socket: today it imports TypeScript, so it cannot be pointed at a Rust binary.
4. **Baselines at the owner's scale** for what the port claims to change, so every stage reports against the same figures.
5. **The ADR** recording the direction and the toolkit the bake-off chose, the workspace layout, a Rust job in CI on three systems, and the dependency rule.

## Stage 1: dictation's helpers

Ships inside today's Electron app. These parts already sit behind process boundaries, so nothing else moves.

- One Rust helper replaces the Windows key listener and paste (PowerShell compiling `native/key-listener/win32.cs` and the inline `SendInput` C#) and the macOS Swift key listener and `osascript` paste. Linux keeps `hyprctl`, `wtype`, `wl-copy` and the dictation socket.
- Microphone capture moves from the renderer's `getUserMedia` and audio worklet into the helper, so dictation stops depending on a hidden window. Audio still never touches disk.
- The Parakeet helper moves from `sherpa-onnx-node` in a utility process to the `sherpa-onnx` crate *(November note: version 2.0.1 exists with a Parakeet example)*.
- What it proves: Rust in the release on three systems, signing and notarising a second binary, and an Owl gate around it.
- ADRs it changes: 0018, 0071 and the dependency rule in `AGENTS.md`.

## Stage 2: a Rust host for remote machines

- `sotto-host` passes the socket host contract and the referee harness for all ten adapters. Claude and Codex come first.
- Opt-in for each host on Owl. The Node host stays as the fallback and the referee.
- The launch script uploads one binary; the remote machine no longer needs Node 24.
- The stores open the same SQLite files through `rusqlite`.
- Claude history is the one JavaScript-only piece: `claudeHistory.ts` calls the Claude SDK's `getSessionMessages` and `forkSession` in a child process. Rust has to read and fork those sessions itself, and that is where a provider update is likeliest to break things silently.
- A read-only Rust host runs beside the Node host on a copy of forge's data until their frames agree.
- The iPhone and Android clients must not be able to tell which host they reached.
- ADRs it changes: 0003, 0016, 0025, 0040, 0042, 0054, 0077 and 0190.

## Stage 3: local threads on the Rust core

- The desktop's own threads run on the core. Electron keeps only the windows, the preload bridge and the web panes.
- The rest of main moves: settings, credentials, plugins, Watcher, Council, delegation, teams, the host router and SSH launcher, usage, product events, updates and memory.
- Terminals move from `node-pty` to `portable-pty`.
- Credentials are sealed again while Electron is still there to unseal them. `credentials.json` holds Electron `safeStorage` values, and reading those from outside Electron differs on every system.
- Playwright still drives the window, so the 290 specs remain the net for this stage.
- The TypeScript coordinator is deleted at the end, and `src/host` with it, since the Node host runs the coordinator's code. From then the referee is the recorded frames, and backend features are written in Rust. Its budgets (`copySites`, `zodSchemaSites`, `codeSizeBudget`) retire with it, and the owner-scale work budget is rebuilt for Rust.
- ADRs it changes: 0018 and 0098.

## Stage 4: the native client, beside Electron

A second desktop client on Owl, the way the iPhone app is already a second client. The Electron client stays the default until the native one reaches parity. Only one of them owns the workspace at a time.

Order:

1. Tray, hotkey, widget, popup, notifications and launch at login. From here an idle Sotto holds no web engine.
2. The Threads page: sidebar, panes, transcript, composer, question and permission cards, pickers.
3. Tools: the terminal, Git changes and review, file pages, media, and the web panes for the browser, the test iPhone, the cloud iPhone and sealed pages.
4. Watcher's room and its night scene.
5. Settings, setup, usage, Council, help, updates, performance, Omarchy, and memory behind its gate.

What each web library becomes:

| Today | In the native client |
| --- | --- |
| TipTap composer | The toolkit's text editing, with inline pills |
| `react-markdown` and `remark` | A Rust Markdown parser, drawn natively |
| `lowlight` | `tree-sitter` or `syntect` |
| `xterm` | `alacritty_terminal` with a native renderer |
| Mermaid | Unsettled: a web pane, or a Rust renderer if one draws them faithfully |
| Lingui catalogues, 32 locales in 7 areas | The same `.po` files read from Rust, so translations carry over. Needs an ICU message formatter. |
| `--tt-*` tokens in CSS | A theme table generated from `tokens.css`, so every theme, the Omarchy ones included, carries over |

What holds: ADR-0011 and ADR-0169 (colour from theme roles, sizes and corners from the scale), the three window sizes, light, dark and reduced motion, 4.5:1 contrast, and the keyboard rules in `AGENTS.md`. Their tests are rebuilt for Rust.

What the web pane needs, from the spike:

- **A helper process.** The component starts once in a process and holds 145 to 212 MB with no page open, so stopping it means ending a process. The link is built on all three systems: a dmabuf over a Unix socket, a duplicated D3D11 handle over a named pipe, an IOSurface as a Mach port. A frame's round trip is 1 to 2.5 ms on real graphics hardware.
- **An accessibility bridge, built with the pane and not after it.** Drawn off screen, a page gives Narrator, VoiceOver and Orca nothing but the window. The component hands over the page's tree, with no call for a screen reader to act on a node, so Sotto carries the tree into AccessKit and routes a screen reader's actions back to the page itself. On macOS there is no other way: a view cannot sit in another process's window.
- **The same graphics chip as the window.** On a laptop with two, a mismatch gives a blank pane and no error. Sotto puts the helper on the window's chip and falls back to software frames when a shared frame cannot be opened.
- **A toolkit that takes a shared texture.** GPUI has no way to import one today; a frame copied through the CPU is the fallback until it does.
- **What a native view would have done for nothing:** input methods, drop-down lists, cursors, drag and drop, the file picker and the context menu. The component has a callback for each, and Sotto draws or forwards every one. On macOS key events are built from the real keyboard event.
- **The hardening list as a release check.** As shipped the component downloads Chrome's add-ons, runs Safe Browsing, fetches spell-check dictionaries, looks for a proxy on the local network, installs extensions other programs registered for Chrome, and writes to the login keychain on macOS. A fixed list of switches and preferences stops all of it. Their names change between Chromium versions, so every component update reruns the ten-minute capture on each system before it ships.
- **Release work.** Pin the component archive's SHA-256 for each system. Sign its libraries on Windows, and the framework and five helper apps on macOS, inside out. Its `CREDITS.html` takes the place of `LICENSES.chromium.html`.
- **Video.** H.264, AAC and HEVC do not play. `README.md` and `docs/guide.md` say so when the pane ships.

How a room is proved: its Playwright journeys are re-made against the platform's accessibility tree, by role and name as `getByRole` does today, so the accessibility tree becomes something the tests depend on. The design gate gets new baselines for each room as it lands and retires the old ones. A room is done when its journeys pass on three systems and Zach has used it.

`AGENTS.md` changes when this stage starts: an HTML draft stays a way to explore a look, but it is no longer the medium that ships.

ADRs it changes: 0020, 0029 (the grant stays, its means change), 0045, 0047, 0052, 0060, 0084, 0123, 0126, 0149, 0150 and 0154.

## Stage 5: the crossing

- A bridge release: the last Electron build installs the native one. Windows has an updater on stable and Owl, macOS on Owl only, Linux none, so each system crosses its own way.
- The update feed moves from `latest.yml` and `owl.yml` to the new updater. Its signing key is guarded: losing it blocks every update.
- Browser sign-ins move from Electron's partition to the component's profile, or the release notes say they are lost.
- Then what is left of `src/main`, and all of `src/renderer` and `src/preload`, are deleted, CI moves from Node to Cargo, and `README.md`, `docs/guide.md`, `docs/ci.md`, `docs/release/releasing.md` and `AGENTS.md` are rewritten.
- ADRs it changes: 0062, 0072's mechanics, 0093, 0096 and 0099.

## How each stage cuts over

Every stage follows one pattern. The new part ships beside the old one, on Owl first, behind a switch read at start. Both read the same files, so the way back is the switch and a restart. The old part is deleted only after stable has run on the new one for a release.

| Stage | What switches | Turned on by | Way back | Old part deleted |
| --- | --- | --- | --- | --- |
| 0 | Nothing | | | |
| 1 | What listens for the key, pastes, captures the microphone and runs Parakeet | An Owl switch, then stable | The switch. The old helpers stay in the build. | One stable release after the Rust helper reaches stable |
| 2 | Which host a remote machine runs | A choice on each saved host on Owl, then the default for new hosts, then for all | The same choice. The Node host reads the same files. | The Node host archive stops being published once every stable host runs Rust. `src/host` stays as the referee until stage 3 ends. |
| 3 | What runs this computer's threads | An Owl switch. Electron's main starts the Rust core as a process of its own and talks to it over a local socket, as it already talks to a remote host. | The switch and a restart. The old `credentials.json` is kept until the stage ends. | The TypeScript coordinator and `src/host`, at the end of the stage |
| 4 | Which window the user works in | An Owl choice. First the native app takes the tray, hotkey, widget and popup, and starts the Electron window only when the main window is opened. Then rooms land in order, and a room the native window lacks opens in the Electron one. | The choice and a restart | Nothing. Electron stays the default, and stays installed, until every room has passed. |
| 5 | Which app is installed | The bridge release, Owl first, then stable | Installing the last Electron release, which still reads the same files | Electron, the renderer, the preload and what is left of main |

Two points have no switch behind them: the end of stage 3 and the bridge release. After either, going back means installing an older release.

While a room exists in both windows, a change to it is made twice. With features paused, the Electron copy of a room takes fixes only.

## What gets harder

| Risk | What answers it |
| --- | --- |
| Ordering that nobody wrote down | One task owns the coordinator's state; the referee harness |
| A dropped Rust future is cancelled, where a JavaScript promise that loses a race keeps running | A porting rule for each `Promise.race` and each `void this.` call, checked in review |
| Two implementations while providers keep changing | Fake providers updated once, run against both |
| A feature slipping in during the freeze | Each one is work the port does twice. `AGENTS.md` carries the freeze, and lifting it is Zach's call. |
| Screen readers, right-to-left and input methods in the toolkit | Must-pass rows in the bake-off, before any room is built |
| The Chromium component: a screen reader sees nothing of an off-screen page, and its network calls come back when a switch is renamed | The accessibility bridge is part of the web pane in stage 4; the capture reruns on every component update |
| Three systems' worth of UI tests rebuilt | Room by room, each with its journeys |
| Rust build folders in many worktrees | One shared build cache for each machine; forge has 16 GB |
| UI work in Rust is slower to iterate than React and CSS | Measured in the bake-off as time from edit to screen |

## Not verified

- Screen reader support, right-to-left layout and input methods in upstream GPUI. Searches on November 14 found AccessKit work in forks and on a `gpui-component` branch, and nothing from Zed itself.
- Whether Slint can draw a long, selectable, streaming transcript and a terminal fast enough.
- The web pane on a real Mac: frame cost on Apple graphics at Retina scale, VoiceOver by ear, a keychain prompt between two differently signed builds, and Gatekeeper on a first launch. The spike ran on a GitHub runner with a virtual display.
- The web pane on AMD or Intel graphics under Linux, and on X11.
- Packet captures of the hardened component and the seal on Windows, which need an elevated shell; the component's own network log showed nothing leaving.
- Whether the component's builds meet the LGPL for ffmpeg, which they link into the main library where Electron ships it as a separate file. This needs an answer before a release carries the component.
- A Rust Mermaid renderer, and an ICU message formatter that reads Lingui's catalogues.
- `alacritty_terminal`'s and the Chromium binding's licences against Sotto's terms.
- Every figure marked *(November note)*.

## First steps

1. This plan. Done.
2. The freeze: send the 47 held Owl features to stable, cut a stable, and stop feature work once the newest Owl is out. Done on November 18, 2026.
3. The referee harness, which makes the boundary tests stronger even if the port stops there.
4. The bake-off, on `prototype/native-ui-gpui` and `prototype/native-ui-slint`, kept as tags when finished.
5. The web pane spike. Done on November 19, 2026, but for the hand tests in its notes.
