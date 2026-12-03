// @vitest-environment node
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { antigravityInstallFolders, findAntigravityExecutable, withAntigravityBinaryPath } from '../../../src/main/agents/antigravityLookup'
import { locateClient } from '../../../src/main/agents/providerClients'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

/** A program file by this name in a folder of its own, as a binary path in Settings would name it. */
async function program(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sotto-antigravity-lookup-')); roots.push(root)
  const path = join(root, name)
  await writeFile(path, 'not a script\n'); await chmod(path, 0o755)
  return path
}
const nowhere = { PATH: '', Path: '' }
/**
 * Whether this computer has an agy or antigravity in the system folders the shared order searches last on macOS and
 * Linux (`/opt/homebrew/bin`, `/usr/local/bin`, Linuxbrew's), whatever HOMEBREW_PREFIX says. A lookup that should find
 * nothing would find that one, so the tests that expect nothing are skipped there, as OpenCode's are.
 */
const systemAntigravity = ['/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']
  .some(folder => existsSync(join(folder, 'agy')) || existsSync(join(folder, 'antigravity')))

it('refuses a batch file for agy, since agy is started without a shell and Windows runs one only through a shell', async () => {
  expect(await findAntigravityExecutable(nowhere, { binaryPath: await program('agy.cmd') })).toBeUndefined()
  expect(await findAntigravityExecutable(nowhere, { binaryPath: await program('antigravity.bat') })).toBeUndefined()
  const agy = await program('agy')
  expect(await findAntigravityExecutable(nowhere, { binaryPath: agy })).toBe(agy)
})

it('names the agy Settings points at in the update card, as threads start it (ADR-0212)', async () => {
  const agy = await program('agy')
  expect(await locateClient('antigravity', { antigravityBinaryPath: agy })).toBe(agy)
})

it('counts Antigravity installed when only Settings’ binary path names its agy', async () => {
  const agy = await program('agy')
  expect(await withAntigravityBinaryPath(['codex'], agy, nowhere)).toEqual(['codex', 'antigravity'])
  expect(await withAntigravityBinaryPath(['codex'], await program('node'), nowhere)).toEqual(['codex'])
  expect(await withAntigravityBinaryPath(['codex'], '', nowhere)).toEqual(['codex'])
})

it('checks Google’s default install folders on POSIX and Windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sotto-antigravity-folders-')); roots.push(root)
  const localAppData = join(root, 'AppData', 'Local')
  expect(antigravityInstallFolders({ HOME: root }, 'linux')).toEqual([join(root, '.local', 'bin')])
  expect(antigravityInstallFolders({ HOME: root }, 'darwin')).toEqual([join(root, '.local', 'bin')])
  expect(antigravityInstallFolders({ USERPROFILE: root, LOCALAPPDATA: localAppData }, 'win32'))
    .toEqual([join(localAppData, 'agy', 'bin'), join(root, '.local', 'bin')])
  const winBin = join(localAppData, 'agy', 'bin')
  await mkdir(winBin, { recursive: true })
  const winAgy = join(winBin, 'agy.exe')
  await writeFile(winAgy, 'fake\n')
  expect(await findAntigravityExecutable({ ...nowhere, LOCALAPPDATA: localAppData }, { platform: 'win32', home: root })).toBe(winAgy)
})

it.skipIf(systemAntigravity)('never takes the Antigravity editor’s own antigravity command for agy, on macOS, Linux or Windows', async () => {
  // The editor is a VS Code build named `antigravity`; with no agy installed, its command is the only `antigravity` there.
  const root = await mkdtemp(join(tmpdir(), 'sotto-antigravity-editor-')); roots.push(root)
  const home = join(root, 'home')
  const write = async (path: string, contents: string | Buffer): Promise<string> => {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
  }
  const launcher = '#!/usr/bin/env sh\nAPP_NAME="antigravity"\nELECTRON="$VSCODE_PATH/$NAME"\nELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"\n'
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), MZ = Buffer.from([0x4d, 0x5a, 0x90, 0])
  const lookup = (platform: NodeJS.Platform) => ({ home, platform, loginShellPath: async () => undefined, registryPath: async () => [] })
  const environment = (...folders: string[]) => ({ PATH: folders.join(delimiter), MISE_DATA_DIR: join(root, 'no-mise') })
  // macOS: the shell command links /usr/local/bin/antigravity to the script inside the app; its folder stands for the link here.
  const app = join(root, 'Applications', 'Antigravity.app', 'Contents')
  await write(join(app, 'Resources', 'app', 'bin', 'antigravity'), launcher)
  await write(join(app, 'MacOS', 'antigravity'), MACHO)
  expect(await findAntigravityExecutable(environment(join(app, 'Resources', 'app', 'bin'), join(app, 'MacOS')), lookup('darwin'))).toBeUndefined()
  // Linux: /usr/bin/antigravity links to the script in /usr/share/antigravity/bin, beside the editor's own program.
  const share = join(root, 'usr', 'share', 'antigravity')
  await write(join(share, 'bin', 'antigravity'), launcher)
  await write(join(share, 'antigravity'), ELF); await mkdir(join(share, 'resources', 'app'), { recursive: true })
  expect(await findAntigravityExecutable(environment(join(share, 'bin'), share), lookup('linux'))).toBeUndefined()
  // Windows: Antigravity.exe beside its resources\app, should its folder be on PATH. Windows matches names in any case;
  // the file is written by the name the lookup asks for, so a case-sensitive file system reaches it too.
  const editor = join(root, 'Antigravity')
  await write(join(editor, 'antigravity.exe'), MZ); await mkdir(join(editor, 'resources', 'app'), { recursive: true })
  expect(await findAntigravityExecutable(environment(editor), lookup('win32'))).toBeUndefined()
  // Google's CLI under that name is one native program, and it is still found.
  const cli = await write(join(home, '.local', 'bin', 'antigravity'), ELF)
  expect(await findAntigravityExecutable(environment(join(share, 'bin')), lookup('linux'))).toBe(cli)
})

it.skipIf(systemAntigravity)('never takes an agy that leads into the Antigravity editor, as the editor’s first Homebrew cask linked it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sotto-antigravity-agy-')); roots.push(root)
  const home = join(root, 'home')
  const write = async (path: string, contents: string): Promise<string> => {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
  }
  const launcher = '#!/usr/bin/env sh\nAPP_NAME="antigravity"\nELECTRON="$VSCODE_PATH/$NAME"\nELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"\n'
  const lookup = (platform: NodeJS.Platform) => ({ home, platform, loginShellPath: async () => undefined, registryPath: async () => [] })
  const environment = (...folders: string[]) => ({ PATH: folders.join(delimiter), MISE_DATA_DIR: join(root, 'no-mise'), HOMEBREW_PREFIX: join(root, 'no-brew') })
  // macOS: that cask linked $HOMEBREW_PREFIX/bin/agy to the launcher inside the app; the app's folder stands for the link.
  const appBin = join(root, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin')
  await write(join(appBin, 'agy'), launcher)
  expect(await findAntigravityExecutable(environment(appBin), lookup('darwin'))).toBeUndefined()
  // Linux: a launcher in the bin folder beside the editor's resources/app.
  const share = join(root, 'usr', 'share', 'antigravity')
  await write(join(share, 'bin', 'agy'), launcher); await mkdir(join(share, 'resources', 'app'), { recursive: true })
  expect(await findAntigravityExecutable(environment(join(share, 'bin')), lookup('linux'))).toBeUndefined()
  // The script Homebrew's antigravity-cli cask writes as agy starts Google's CLI, and it is still found after those.
  const wrapper = await write(join(root, 'brew', 'bin', 'agy'), '#!/bin/bash\nexec "/opt/homebrew/Caskroom/antigravity-cli/1.0.0/antigravity" "$@"\n')
  expect(await findAntigravityExecutable(environment(appBin, join(share, 'bin'), join(root, 'brew', 'bin')), lookup('darwin'))).toBe(wrapper)
})

it.skipIf(systemAntigravity)('takes neither an agy inside an app bundle nor an antigravity built for another system', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sotto-antigravity-native-')); roots.push(root)
  const home = join(root, 'home')
  const write = async (path: string, contents: Buffer): Promise<string> => {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); await chmod(path, 0o755); return path
  }
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), MZ = Buffer.from([0x4d, 0x5a, 0x90, 0])
  const lookup = (platform: NodeJS.Platform) => ({ home, platform, loginShellPath: async () => undefined, registryPath: async () => [] })
  const environment = (...folders: string[]) => ({ PATH: folders.join(delimiter), MISE_DATA_DIR: join(root, 'no-mise'), HOMEBREW_PREFIX: join(root, 'no-brew') })
  // macOS: a program in an app bundle's own folder is that app's, whatever it is named, as for antigravity.
  const macOS = join(root, 'Applications', 'Antigravity.app', 'Contents', 'MacOS')
  await write(join(macOS, 'agy'), MACHO)
  expect(await findAntigravityExecutable(environment(macOS), lookup('darwin'))).toBeUndefined()
  // A program by the name antigravity is Google's CLI only when it is built for the system it is found on.
  const windowsBuild = join(root, 'windows-build'), linuxBuild = join(root, 'linux-build')
  await write(join(windowsBuild, 'antigravity'), MZ)
  expect(await findAntigravityExecutable(environment(windowsBuild), lookup('linux'))).toBeUndefined()
  await write(join(linuxBuild, 'antigravity.exe'), ELF)
  expect(await findAntigravityExecutable(environment(linuxBuild), lookup('win32'))).toBeUndefined()
  // Each is still found on its own system.
  const windowsCli = await write(join(windowsBuild, 'antigravity.exe'), MZ)
  expect(await findAntigravityExecutable(environment(windowsBuild), lookup('win32'))).toBe(windowsCli)
  const linuxCli = await write(join(linuxBuild, 'antigravity'), ELF)
  expect(await findAntigravityExecutable(environment(linuxBuild), lookup('linux'))).toBe(linuxCli)
  // macOS takes only a Mach-O, and Linux only an ELF.
  expect(await findAntigravityExecutable(environment(linuxBuild), lookup('darwin'))).toBeUndefined()
  const macBuild = join(root, 'mac-build')
  const macCli = await write(join(macBuild, 'antigravity'), MACHO)
  expect(await findAntigravityExecutable(environment(macBuild), lookup('linux'))).toBeUndefined()
  expect(await findAntigravityExecutable(environment(macBuild), lookup('darwin'))).toBe(macCli)
})
