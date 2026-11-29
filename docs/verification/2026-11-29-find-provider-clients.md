# Finding each provider's client verification

November 29, 2026, on `fix/find-provider-clients`, on Windows 11 with Node 24.22.1 and Electron 43.8.3. This is the November 29 amendment to [ADR-0036](../adr/0036-a-host-connects-every-signed-in-provider-it-can-find.md). The bug: Settings > Providers said Claude Code was **Not installed** on a computer where Claude Code 2.1.332 was installed with npm and worked in a terminal. Claude Code's npm package names a native `bin\claude.exe` as its command, so `%APPDATA%\npm` holds only npm's `claude.cmd`, `claude.ps1` and a shell script, and the lookup looked only for a `claude.exe` there.

## On this computer

Claude Code here was installed with npm alone, in `%APPDATA%\npm`. No native copy was present.

**The lookup itself.** A probe test called `locateClient` and the update check for every provider on this computer's real environment, and was deleted after the run. It was run again after the review fixes, with the same answers. It found:

- Claude Code at `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`. The update check named it npm's under the prefix `%APPDATA%\npm`, with `npm install -g --prefix %APPDATA%\npm --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest`.
- Codex and OpenCode in the same npm folder, as before.
- Grok Build in `~\.grok\bin`, as before.
- Hermes in its own `venv`, as before.
- Nothing for Devin, Muse, Cursor, DeepSeek and Antigravity, none of which is installed here.

**The built app.** `npm run build`, then the built app started by Playwright with:

- a new, empty `--user-data-dir` holding only `settings.json` with `{"onboardingComplete": true}`;
- no `SOTTO_E2E` variables;
- this computer's own environment.

Electron reported that folder as its user data. Then:

1. On the fresh profile, all ten providers were under **Disconnected providers**, and Claude Code's row read **Disabled**.
2. **Connect Claude Code**, in Claude Code's own row, connected it. The row then read **Connected** with **2.1.332**. With the row scrolled to the top of the pane, the opened row showed **16 models** and, under **Installed client**, "2.1.332 is installed, and that is what is published." (`artifacts/find-provider-clients/providers-claude-code.png`, taken after the review fixes).
3. Codex, the profile's default provider, was started too: `codex.exe` ran under the app.
4. Playwright closed the app, and nothing it had started was still running afterwards.

## Not shown in the running app

These are covered by unit tests over fake homes. This computer has none of these installs:

- Claude Code under pnpm, Yarn, fnm or nvm-windows;
- a client found through the PATH in the registry;
- Codex's and Devin's installer folders;
- Cursor and Antigravity on macOS and Linux.

The new tests that a client is found fail on the code before the fix. The new tests that check what the lookup refuses pass there too, because that code read no launcher and read the registry only for OpenCode. They guard the new reading:

- a launcher is never followed to a placeholder, another package or name, or out of the folder its manager lays packages out in;
- nothing a link to a network share leads to is opened;
- an editor's `antigravity.cmd` is never read;
- the registry is never read for an environment a caller gives.

The second review's fixes each have a test that fails before them: pnpm's, Yarn's and Bun's folder named with a trailing separator, forward slashes or a link; a `node_modules\.bin` on PATH with a trailing separator; Yarn's global folder reached through a link; a registry variable that holds several folders or a quoted one; and an `antigravity` built for another of macOS and Linux.

The containment and network-share tests fail on this branch before its review fixes. On a Mac or Linux computer with Cursor's or Google's CLI in `/opt/homebrew/bin`, `/usr/local/bin` or Linuxbrew's `bin`, the Cursor and Antigravity tests that expect nothing are skipped, since the lookup always searches those folders last.

Two of the layouts in the first list were not seen on a real install:

- **Yarn 1.** Its two-step launcher was worked out from Yarn's source.
- **pnpm.** Its launcher text comes from pnpm's `cmd-shim` tests.
