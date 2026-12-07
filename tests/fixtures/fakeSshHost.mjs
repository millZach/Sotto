// Stands in for an installed host/index.js: it takes the data folder's lock, listens on loopback, writes
// its listener descriptor (recording a launch script's or a boot unit's start the way the real host does) and answers the
// administration flags the launch script uses. A test's cleanup stops it by asking it, by its instance, over that listener.
import fs from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import console from 'node:console'
import { setTimeout as delay } from 'node:timers/promises'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log(JSON.stringify({ runtime: 'fake', version: '0.0.0' }))
  process.exit(0)
}
const data = args[args.indexOf('--data') + 1]
const descriptorPath = path.join(data, 'host-listener.json')
const lockPath = path.join(data, 'host-listener.lock')
const exitRecordPath = path.join(data, 'host-exits.jsonl')
const hostId = '11111111-1111-4111-8111-111111111111'
const fixture = 'sotto-fake-ssh-host'
const instance = randomUUID()
const recordExit = () => { try { appendFileSync(exitRecordPath, JSON.stringify({ pid: process.pid, fixture, instance }) + '\n') } catch { /* ignore */ } }
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
async function lock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const handle = await fs.open(lockPath, 'wx'); if (process.env.FAKE_HOST_LOCK_WRITE_DELAY_MS) await delay(Number(process.env.FAKE_HOST_LOCK_WRITE_DELAY_MS)); await handle.writeFile(JSON.stringify({ pid: process.pid, nonce: String(Math.random()), fixture, instance })); await handle.close(); return true }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    try {
      const lease = JSON.parse(await fs.readFile(lockPath, 'utf8'))
      // This process calls lock only once. Its own PID in an existing file belongs to an earlier instance whose PID
      // was reused, as Windows can do immediately after SIGTERM terminates it without running its cleanup handler.
      if (lease.pid !== process.pid && !(lease.boot && process.env.FAKE_HOST_BOOT && lease.boot !== process.env.FAKE_HOST_BOOT) && alive(lease.pid)) return false
    } catch { return false }
    await fs.rm(lockPath, { force: true })
  }
  return false
}
async function publishDescriptor(descriptor) {
  const temporary = descriptorPath + '.tmp'
  await fs.writeFile(temporary, JSON.stringify(descriptor))
  // The launcher's reads can briefly deny atomic replacement on Windows. Keep the old file intact.
  const retries = [10, 20, 40, 80, 160]
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(temporary, descriptorPath); return }
    catch (error) {
      const wait = retries[attempt]
      if (process.platform !== 'win32' || wait === undefined || !['EPERM', 'EBUSY'].includes(error.code)) throw error
      await delay(wait)
    }
  }
}
async function main() {
  if (args.includes('--pairing-code')) {
    const descriptor = JSON.parse(await fs.readFile(descriptorPath, 'utf8'))
    console.log(JSON.stringify({ v: 1, hostId: descriptor.hostId, code: 'ABC123', expiresAt: new Date(Date.now() + 60000).toISOString() })); return
  }
  if (args.includes('--revoke-client')) { console.log(JSON.stringify({ v: 1, hostId, revoked: true })); return }
  await fs.mkdir(data, { recursive: true })
  // Another live host holds the folder: the host's own exit code for it, which a boot unit does not retry (ADR-0054).
  if (!(await lock())) { process.exitCode = 75; return }
  // Holding the lock before listening leaves a window in which a second launch finds the folder taken.
  await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_HOST_START_DELAY_MS ?? 0)))
  const port = Number(args[args.indexOf('--port') + 1])
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    // A test's cleanup asks this start to stop itself, as SIGTERM would, rather than signal a PID that may name another
    // process by then (#1002). Only a request naming this start's instance stops it.
    if (request.method === 'POST' && request.url === `/stop?instance=${instance}`) {
      void fs.rm(lockPath, { force: true }).finally(() => response.end(JSON.stringify({ v: 1, stopping: true, pid: process.pid, fixture, instance }), () => { recordExit(); process.exit(0) }))
      return
    }
    response.end(JSON.stringify({ v: 1, status: 'ready', hostId, pid: process.pid, port: server.address().port, fixture, instance }))
  })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  // `entry` says which installed version is running, for the host update tests; the launch script ignores it.
  const descriptor = { v: 1, hostId, pid: process.pid, port: server.address().port, adminToken: 'remote-only-secret', entry: process.argv[1],
    // `instance` tells this start from any other, even one Windows gave the same PID; the launch script ignores it.
    fixture, instance,
    // FAKE_HOST_BEFORE_BOOT_MARK stands in for a host release from before the 'boot' mark, which records only a launch script's start.
    ...((process.env.FAKE_HOST_BEFORE_BOOT_MARK ? ['launch-script'] : ['launch-script', 'boot']).includes(process.env.SOTTO_HOST_STARTED_BY) ? { startedBy: process.env.SOTTO_HOST_STARTED_BY } : {}),
    // The address Tailscale Serve carries the host's tailnet listener at, which the real host records once Serve is on.
    ...(process.env.FAKE_HOST_TAILNET_ADDRESS ? { tailnetAddress: process.env.FAKE_HOST_TAILNET_ADDRESS } : {}) }
  await publishDescriptor(descriptor)
  process.on('SIGTERM', () => server.close(async () => { await fs.rm(lockPath, { force: true }); recordExit(); process.exit(0) }))
}
main().catch(() => { process.exitCode = 1 })
