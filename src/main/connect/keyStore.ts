import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { HostCredentialEncryption, readHostKeyFile } from '../../host/credentials'
import type { AgentCredentials } from '../agents/credentials'
import { AtomicJsonStore, hasErrorCode } from '../storage/atomicJsonStore'
import { ConnectKeyError, makeConnectKey, parseConnectKey, serializeConnectKey, type ConnectKey } from './keys'

/** Switching Connect off leaves the computer's key and its phones' pairings intact (ADR-0224). */
export interface ConnectKeyStore {
  read(): Promise<ConnectKey | null>
  ensure(): Promise<ConnectKey>
}

function connectKeyStoreOver(read: () => Promise<ConnectKey | null>, save: (text: string) => Promise<void>): ConnectKeyStore {
  return {
    read,
    async ensure() {
      const saved = await read()
      if (saved) return saved
      const key = makeConnectKey()
      await save(serializeConnectKey(key))
      return key
    },
  }
}

const SLOT = 'connect-key'

export function desktopConnectKeyStore(credentials: Pick<AgentCredentials, 'has' | 'get' | 'set'>): ConnectKeyStore {
  return connectKeyStoreOver(
    async () => credentials.has(SLOT) ? parseConnectKey(credentials.get(SLOT)) : null,
    text => credentials.set(SLOT, text),
  )
}

const sealedKeySchema = z.object({ sealed: z.base64() }).strict()

export async function hostConnectKeyStore(directory: string, keyFile?: string): Promise<ConnectKeyStore> {
  const path = join(directory, 'connect-key.json')
  const encryption = keyFile ? new HostCredentialEncryption(await readHostKeyFile(keyFile)) : undefined
  const file = new AtomicJsonStore<unknown>(path, value => value, () => undefined)

  // Like paired-clients.json, write atomically with mode 0600 but never recover an unreadable identity as missing.
  return connectKeyStoreOver(async () => {
    let text: string
    try { text = await readFile(path, 'utf8') }
    catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return null
      throw error
    }
    let sealed: string
    try {
      sealed = sealedKeySchema.parse(JSON.parse(text)).sealed
    } catch {
      const key = parseConnectKey(text)
      if (encryption) throw new ConnectKeyError("This computer's Connect key was saved without a host key file. Start the host without one to use it. Nothing was replaced.")
      return key
    }
    if (!encryption) throw new ConnectKeyError("This computer's Connect key was saved under a host key file. Start the host with that key file. Nothing was replaced.")
    let plain: string
    try { plain = encryption.decryptString(Buffer.from(sealed, 'base64')) }
    catch {
      throw new ConnectKeyError("This computer's Connect key could not be unlocked with this host key file. Start the host with the key file it was saved under. Nothing was replaced.")
    }
    return parseConnectKey(plain)
  }, text => encryption
    ? file.write({ sealed: encryption.encryptString(text).toString('base64') })
    : file.writeSerialized(text))
}
