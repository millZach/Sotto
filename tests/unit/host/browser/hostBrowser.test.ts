// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DevToolsPipe } from '../../../../src/host/browser/devToolsPipe'
import { HostBrowser, HostBrowserPage, browserBrand, headedUserAgent, pageTitle } from '../../../../src/host/browser/hostBrowser'

/** A browser that exits before it answers anything. */
function exitingBrowser(): ChildProcess {
  const child = new EventEmitter() as EventEmitter & { stdio: unknown[]; exitCode: number | null; signalCode: null; killed: boolean; kill(): boolean }
  const toBrowser = new PassThrough(), fromBrowser = new PassThrough()
  child.stdio = [null, null, null, toBrowser, fromBrowser]
  child.exitCode = null; child.signalCode = null; child.killed = false
  child.kill = () => true
  setTimeout(() => { child.exitCode = 1; fromBrowser.end(); child.emit('exit', 1, null) }, 10)
  return child as unknown as ChildProcess
}

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sotto-host-browser-unit-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe('a host browser that fails to start (ADR-0198)', () => {
  it('fails the open, deletes its profile and can be closed, rather than waiting on itself', async () => {
    const browser = new HostBrowser({ find: async () => '/usr/bin/chromium', profileRoot: root, spawn: () => exitingBrowser() })
    await expect(browser.open('workspace')).rejects.toThrow('The browser has closed.')
    expect(await readdir(root)).toEqual([])
    await expect(browser.close()).resolves.toBeUndefined()
    expect(await browser.pages()).toEqual([])
  })
})

describe('where a host browser keeps its temporary profile', () => {
  it('makes the host\'s own folder, and clears it once of profiles a host stopped hard left behind, touching nothing else', async () => {
    const folder = join(root, 'host-data', 'browser-profiles')
    await mkdir(join(folder, 'sotto-host-browser-left'), { recursive: true })
    await writeFile(join(folder, 'sotto-host-browser-left', 'Cookies'), 'x')
    await writeFile(join(folder, 'keep.txt'), 'x')
    let args: readonly string[] = []
    const browser = new HostBrowser({ find: async () => '/usr/bin/chromium', profileRoot: folder, spawn: (_file, list) => { args = list; return exitingBrowser() } })
    await expect(browser.open('workspace')).rejects.toThrow()
    expect(args.find(arg => arg.startsWith('--user-data-dir='))?.startsWith(`--user-data-dir=${join(folder, 'sotto-host-browser-')}`)).toBe(true)
    expect(await readdir(folder)).toEqual(['keep.txt'])
    await browser.close()
  })
})

describe('a page title as the pane shows it', () => {
  it('drops Chromium\'s stand-in, the address without its scheme, and strips controls and bidi marks', () => {
    expect(pageTitle('127.0.0.1:5173/a', 'http://127.0.0.1:5173/a')).toBe('')
    expect(pageTitle('http://127.0.0.1:5173/a', 'http://127.0.0.1:5173/a')).toBe('')
    expect(pageTitle('Sign‮ in\u0007', 'http://127.0.0.1:5173/a')).toBe('Sign in')
    expect(pageTitle('x'.repeat(600), 'https://example.com/')).toHaveLength(512)
  })
})

describe('a page\'s picture stream', () => {
  it('ends stopped when every pane stops watching in a burst, however slowly the browser answers', async () => {
    const toBrowser = new PassThrough(), fromBrowser = new PassThrough()
    const pipe = new DevToolsPipe(toBrowser, fromBrowser)
    const sent: string[] = []
    let buffered = ''
    toBrowser.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      const messages = buffered.split('\0'); buffered = messages.pop()!
      for (const text of messages) {
        const message = JSON.parse(text) as { id: number; method: string }
        sent.push(message.method)
        // Each answer comes later than the one before, so a change could finish after the next one starts.
        setTimeout(() => fromBrowser.write(JSON.stringify({ id: message.id, result: {} }) + '\0'), 5 * (10 - sent.length))
      }
    })
    const page = new HostBrowserPage(pipe, 'target', 'session', 'workspace', () => undefined)
    const first = page.watch({ width: 400, height: 300 }, () => undefined)
    await new Promise(resolve => setTimeout(resolve, 1))
    const second = page.watch({ width: 900, height: 700 }, () => undefined)
    first(); second()
    await new Promise(resolve => setTimeout(resolve, 200))
    const stream = sent.filter(method => method === 'Page.startScreencast' || method === 'Page.stopScreencast')
    expect(stream[0]).toBe('Page.startScreencast')
    expect(stream.at(-1)).toBe('Page.stopScreencast')
    pipe.close()
  })
})

describe('a host browser keeps no back-forward cache (ADR-0222, November 27 amendment)', () => {
  it('starts Chromium with the back-forward cache off, as the desktop\'s browser runs', async () => {
    let args: readonly string[] = []
    const browser = new HostBrowser({ find: async () => '/usr/bin/chromium', profileRoot: root, spawn: (_file, list) => { args = list; return exitingBrowser() } })
    await expect(browser.open('workspace')).rejects.toThrow()
    const disabled = args.filter(arg => arg.startsWith('--disable-features=')).flatMap(arg => arg.slice('--disable-features='.length).split(','))
    expect(disabled).toContain('BackForwardCache')
    // One switch only: Chromium takes the last --disable-features it is given.
    expect(args.filter(arg => arg.startsWith('--disable-features='))).toHaveLength(1)
    await browser.close()
  })

  it('takes a document given back from the cache, after another, as the one it was', async () => {
    const toBrowser = new PassThrough(), fromBrowser = new PassThrough()
    toBrowser.on('data', () => undefined)
    const pipe = new DevToolsPipe(toBrowser, fromBrowser)
    const page = new HostBrowserPage(pipe, 'target', 'session', 'workspace', () => undefined)
    const seen: string[] = []
    page.automation.documentCommitted = () => { seen.push('committed') }
    page.automation.documentRestored = () => { seen.push('restored') }
    const event = (method: string, params: Record<string, unknown>): void => { fromBrowser.write(JSON.stringify({ method, params, sessionId: 'session' }) + '\0') }
    // A, then B, then Back to A from the cache.
    event('Page.frameNavigated', { frame: { id: 'main', url: 'https://shop.example/login' } })
    event('Page.frameNavigated', { frame: { id: 'main', url: 'https://shop.example/next' } })
    event('Page.frameNavigated', { frame: { id: 'main', url: 'https://shop.example/login' }, type: 'BackForwardCacheRestore' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(seen).toEqual(['committed', 'committed', 'restored'])
    pipe.close()
  })
})

describe('a host page\'s document that holds a typed secret (ADR-0220, decision 6)', () => {
  it('is gone only when a new document commits in the main frame, shared or not', async () => {
    const toBrowser = new PassThrough(), fromBrowser = new PassThrough()
    toBrowser.on('data', () => undefined)
    const pipe = new DevToolsPipe(toBrowser, fromBrowser)
    const page = new HostBrowserPage(pipe, 'target', 'session', 'workspace', () => undefined)
    let committed = 0
    page.automation.documentCommitted = () => { committed++ }
    const event = (method: string, params: Record<string, unknown>): void => { fromBrowser.write(JSON.stringify({ method, params, sessionId: 'session' }) + '\0') }
    event('Page.frameNavigated', { frame: { id: 'ad', parentId: 'main', url: 'https://ads.example/' } })
    event('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://shop.example/#pay' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(committed).toBe(0)
    event('Page.frameNavigated', { frame: { id: 'main', url: 'https://shop.example/thanks' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(committed).toBe(1)
    // The back-forward cache gives back the document that was, with its script and its fields.
    event('Page.frameNavigated', { frame: { id: 'main', url: 'https://shop.example/login' }, type: 'BackForwardCacheRestore' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(committed).toBe(1)
    pipe.close()
  })
})

/**
 * A browser that answers every DevTools command, from `answers` by method or with an empty result, and records what it
 * was sent. It exits when told to close.
 */
function answeringBrowser(answers: Record<string, unknown> = {}) {
  const child = new EventEmitter() as EventEmitter & { stdio: unknown[]; exitCode: number | null; signalCode: null; killed: boolean; kill(): boolean }
  const toBrowser = new PassThrough(), fromBrowser = new PassThrough()
  child.stdio = [null, null, null, toBrowser, fromBrowser]
  child.exitCode = null; child.signalCode = null; child.killed = false
  const exit = (): void => { if (child.exitCode !== null) return; child.exitCode = 0; fromBrowser.end(); child.emit('exit', 0, null) }
  child.kill = () => { exit(); return true }
  const sent: { method: string; params: Record<string, unknown>; sessionId?: string }[] = []
  let buffered = ''
  toBrowser.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8')
    const messages = buffered.split('\0'); buffered = messages.pop()!
    for (const text of messages) {
      const message = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }
      sent.push({ method: message.method, params: message.params ?? {}, ...message.sessionId ? { sessionId: message.sessionId } : {} })
      if (message.method === 'Browser.close') { setTimeout(exit, 1); continue }
      fromBrowser.write(JSON.stringify({ id: message.id, result: answers[message.method] ?? (message.method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ url: 'about:blank', title: '' }] } : {}), ...message.sessionId ? { sessionId: message.sessionId } : {} }) + '\0')
    }
  })
  return { child: child as unknown as ChildProcess, sent }
}

const HEADLESS_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36'
const HEADLESS_DATA = {
  brands: [{ brand: 'Chromium', version: '142' }, { brand: 'HeadlessChrome', version: '142' }, { brand: 'Not_A Brand', version: '99' }],
  fullVersionList: [{ brand: 'Chromium', version: '142.0.7444.59' }, { brand: 'HeadlessChrome', version: '142.0.7444.59' }, { brand: 'Not_A Brand', version: '99.0.0.0' }],
  platform: 'Linux', platformVersion: '6.17.1', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
}

describe('a host browser a sign-in page takes for a browser with a window (Google: "This browser or app may not be secure")', () => {
  it('starts Chromium without the automation mark, with one --disable-blink-features switch', async () => {
    let args: readonly string[] = []
    const browser = new HostBrowser({ find: async () => '/usr/bin/chromium', profileRoot: root, spawn: (_file, list) => { args = list; return exitingBrowser() } })
    await expect(browser.open('workspace')).rejects.toThrow()
    expect(args).toContain('--disable-blink-features=AutomationControlled')
    expect(args.filter(arg => arg.startsWith('--disable-blink-features='))).toHaveLength(1)
    expect(args).not.toContain('--enable-automation')
    // Still quiet: nothing new calls home.
    expect(args).toContain('--disable-background-networking')
    await browser.close()
  })

  it('gives every page the browser\'s own user agent and client hints, named as Google Chrome rather than HeadlessChrome, before anything loads', async () => {
    const fake = answeringBrowser({
      'Target.createBrowserContext': { browserContextId: 'context' },
      'Target.createTarget': { targetId: 'target' },
      'Target.attachToTarget': { sessionId: 'session' },
      'Browser.getVersion': { userAgent: HEADLESS_UA, product: 'HeadlessChrome/142.0.7444.59' },
      'Runtime.evaluate': { result: { type: 'object', value: HEADLESS_DATA } },
      'Browser.getWindowForTarget': { windowId: 1 },
    })
    const browser = new HostBrowser({ find: async () => '/opt/google/chrome/chrome', profileRoot: root, spawn: () => fake.child })
    await browser.open('workspace')
    await browser.open('workspace')
    const overrides = fake.sent.filter(message => message.method === 'Emulation.setUserAgentOverride')
    expect(overrides).toHaveLength(2)
    expect(overrides[0]!.sessionId).toBe('session')
    expect(overrides[0]!.params.userAgent).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36')
    expect(overrides[0]!.params.userAgentMetadata).toMatchObject({
      brands: [{ brand: 'Chromium', version: '142' }, { brand: 'Google Chrome', version: '142' }, { brand: 'Not_A Brand', version: '99' }],
      fullVersionList: [{ brand: 'Chromium', version: '142.0.7444.59' }, { brand: 'Google Chrome', version: '142.0.7444.59' }, { brand: 'Not_A Brand', version: '99.0.0.0' }],
      platform: 'Linux', architecture: 'x86', bitness: '64', mobile: false,
    })
    expect(JSON.stringify(overrides)).not.toContain('HeadlessChrome')
    // Read once a browser starts, in a throwaway secure page whose request Sotto answers itself, then closed.
    expect(fake.sent.filter(message => message.method === 'Runtime.evaluate')).toHaveLength(1)
    expect(fake.sent.find(message => message.method === 'Page.navigate')?.params.url).toBe('http://127.0.0.1/')
    expect(fake.sent.filter(message => message.method === 'Target.createTarget')).toHaveLength(3)
    expect(fake.sent.filter(message => message.method === 'Target.closeTarget')).toHaveLength(1)
    const firstPage = fake.sent.filter(message => message.sessionId === 'session').map(message => message.method)
    expect(firstPage.indexOf('Emulation.setUserAgentOverride')).toBeLessThan(firstPage.indexOf('Page.enable'))
    await browser.close()
  })

  it('names the browser from where it is installed, drops HeadlessChrome for Chromium, and keeps a user agent with no client hints to read', () => {
    expect(browserBrand('/opt/google/chrome/chrome')).toBe('Google Chrome')
    expect(browserBrand('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe('Google Chrome')
    expect(browserBrand('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')).toBe('Google Chrome')
    expect(browserBrand('/opt/microsoft/msedge/msedge')).toBe('Microsoft Edge')
    expect(browserBrand('/usr/bin/chromium')).toBeNull()
    expect(browserBrand('C:\\Program Files\\Chromium\\Application\\chrome.exe')).toBeNull()
    const chromium = headedUserAgent(HEADLESS_UA, HEADLESS_DATA, null)
    expect(chromium.userAgentMetadata?.brands).toEqual([{ brand: 'Chromium', version: '142' }, { brand: 'Not_A Brand', version: '99' }])
    expect(headedUserAgent(HEADLESS_UA, null, 'Google Chrome')).toEqual({ userAgent: HEADLESS_UA.replace('HeadlessChrome/', 'Chrome/') })
  })

  it('leaves a browser that does not call itself headless as it is', async () => {
    const fake = answeringBrowser({
      'Target.createBrowserContext': { browserContextId: 'context' }, 'Target.createTarget': { targetId: 'target' }, 'Target.attachToTarget': { sessionId: 'session' },
      'Browser.getVersion': { userAgent: HEADLESS_UA.replace('HeadlessChrome/', 'Chrome/') }, 'Browser.getWindowForTarget': { windowId: 1 },
    })
    const browser = new HostBrowser({ find: async () => '/usr/bin/chromium', profileRoot: root, spawn: () => fake.child })
    await browser.open('workspace')
    expect(fake.sent.map(message => message.method)).not.toContain('Emulation.setUserAgentOverride')
    expect(fake.sent.map(message => message.method)).not.toContain('Runtime.evaluate')
    await browser.close()
  })
})

describe('the user\'s mouse on a host\'s page', () => {
  it('says which buttons are held, as a mouse does: held from the press through a drag, let go on release, none on a hover', async () => {
    const fake = answeringBrowser()
    const pipe = new DevToolsPipe(fake.child.stdio[3] as PassThrough, fake.child.stdio[4] as PassThrough)
    const page = new HostBrowserPage(pipe, 'target', 'session', 'workspace', () => undefined)
    const mouse = (action: 'move' | 'down' | 'up', button: 'none' | 'left' | 'right', x: number) => page.input({ type: 'mouse', action, x, y: 10, button, clickCount: action === 'move' ? 0 : 1, modifiers: 0 })
    await mouse('move', 'none', 5)
    await mouse('down', 'left', 10)
    await mouse('move', 'left', 20)
    await mouse('down', 'right', 20)
    await mouse('up', 'right', 20)
    await mouse('up', 'left', 30)
    await mouse('move', 'none', 40)
    const events = fake.sent.filter(message => message.method === 'Input.dispatchMouseEvent').map(message => `${String(message.params.type)}:${String(message.params.buttons)}`)
    expect(events).toEqual(['mouseMoved:0', 'mousePressed:1', 'mouseMoved:1', 'mousePressed:3', 'mouseReleased:1', 'mouseReleased:0', 'mouseMoved:0'])
    pipe.close()
  })
})
