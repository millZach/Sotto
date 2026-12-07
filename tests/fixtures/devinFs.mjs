import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TRANSIENT_FS_ATTEMPTS = 10
export const TRANSIENT_FS_DELAY_MS = 5
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

const errorCode = error => (error && typeof error === 'object' && 'code' in error ? String(error.code) : '')
export const isTransientFsError = error => TRANSIENT_FS_CODES.has(errorCode(error))
export const isNotFoundError = error => errorCode(error) === 'ENOENT'
export const pidAlive = pid => {
  try { process.kill(pid, 0); return true } catch (error) { return errorCode(error) !== 'ESRCH' }
}

async function retryTransientFs(operation) {
  for (let attempt = 0; attempt < TRANSIENT_FS_ATTEMPTS; attempt++) {
    try { return await operation() } catch (error) {
      if (isTransientFsError(error) && attempt < TRANSIENT_FS_ATTEMPTS - 1) {
        await new Promise(resolve => setTimeout(resolve, TRANSIENT_FS_DELAY_MS))
        continue
      }
      throw error
    }
  }
  throw new Error('Devin fixture file operation failed after transient retries.')
}

export const readTextWithRetry = file => retryTransientFs(() => readFile(file, 'utf8'))

export const readOptionalLog = file => readTextWithRetry(file).catch(error => {
  if (isNotFoundError(error)) return ''
  throw error
})

export async function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx' })
    await retryTransientFs(() => rename(temp, file))
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

export const writeDevinControl = (root, nativeId, value) =>
  writeJsonAtomic(join(root, `control-${nativeId}.json`), { id: randomUUID(), ...value })
