import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { open, readdir, readFile } from 'node:fs/promises'
import { resolve, join, relative, sep } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { HOST_BUNDLED_PACKAGES, verifyHostExternalDependencies } from './release-external-dependencies.mjs'

const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca])

async function hasNativeBinaryHeader(path) {
  const handle = await open(path, 'r')
  try {
    const header = Buffer.alloc(64)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (bytesRead < 4) return false
    if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true
    if (MACHO_MAGICS.has(header.readUInt32BE(0))) return true
    if (bytesRead >= 64 && header[0] === 0x4d && header[1] === 0x5a) {
      const peOffset = header.readUInt32LE(60)
      if (peOffset >= 64 && peOffset < 1024 * 1024) {
        const sig = Buffer.alloc(4)
        const peRead = await handle.read(sig, 0, 4, peOffset)
        if (peRead.bytesRead === 4 && sig[0] === 0x50 && sig[1] === 0x45 && sig[2] === 0x00 && sig[3] === 0x00) return true
      }
    }
    return false
  } finally {
    await handle.close()
  }
}

export const sha256 = value => createHash('sha256').update(value).digest('hex')
export async function inventoryFiles(root, directory = root) {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await inventoryFiles(root, path))
    else if (entry.isFile()) {
      const bytes = await readFile(path)
      result.push({ path: relative(root, path).split(sep).join('/'), bytes: bytes.length, sha256: sha256(bytes) })
    } else throw new Error('Host archives may contain only regular files and directories')
  }
  return result.sort((a, b) => a.path.localeCompare(b.path, 'en'))
}

export async function verifyHostArchive(directory, { expectedVersion, expectedSourceCommit, requireClean = false } = {}) {
  const root = resolve(directory)
  const json = async path => JSON.parse(await readFile(join(root, path), 'utf8'))
  const manifest = await json('runtime-manifest.json'), pkg = await json('package.json')
  if (manifest.version !== 1 || manifest.kind !== 'sotto-host' || manifest.node !== '>=24.22.1 <25' ||
      pkg.engines?.node !== manifest.node || pkg.main !== 'host/index.js' || pkg.type !== 'commonjs' || pkg.version !== manifest.sottoVersion) {
    throw new Error('Invalid host runtime manifest')
  }
  if (expectedVersion !== undefined && manifest.sottoVersion !== expectedVersion) throw new Error('Host archive version does not match the requested release')
  verifyHostExternalDependencies(await json('host/external-dependencies.json'), pkg.dependencies)
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify(pkg.dependencies)) throw new Error('Host dependencies differ from runtime manifest')
  const bundled = await json('host/bundled-dependencies.json')
  if (bundled.version !== 1 || JSON.stringify(bundled.packages) !== JSON.stringify(HOST_BUNDLED_PACKAGES)) throw new Error('Unexpected bundled host dependency')
  const modules = await readdir(join(root, 'node_modules'))
  if (JSON.stringify(modules.sort()) !== '["zod"]') throw new Error('Unexpected host runtime package')
  const dependency = await json('node_modules/zod/package.json')
  if (dependency.version !== pkg.dependencies.zod || Object.keys(dependency.dependencies ?? {}).length || Object.keys(dependency.optionalDependencies ?? {}).length) throw new Error('Host dependency closure changed')
  const provenance = await json('build-provenance.json')
  if (expectedSourceCommit !== undefined && provenance.sourceCommit !== expectedSourceCommit) throw new Error('Host archive source does not match the requested release')
  if (requireClean && provenance.sourceDirty !== false) throw new Error('Host archive must come from a clean source checkout')
  const artifacts = (await inventoryFiles(root)).filter(file => file.path !== 'build-provenance.json')
  if (provenance.version !== 1 || !/^[a-f0-9]{40}$/u.test(provenance.sourceCommit) ||
      !/^[a-f0-9]{64}$/u.test(provenance.buildInputsRevision) ||
      JSON.stringify(provenance.artifacts) !== JSON.stringify(artifacts) || provenance.buildSha256 !== sha256(JSON.stringify(artifacts))) {
    throw new Error('Host archive provenance or artifact hashes do not match')
  }
  if (manifest.rustBinary !== undefined || artifacts.some(file => file.path === 'host/sotto-host' || /\.(?:node|dll|exe|so|dylib)$/iu.test(file.path))) {
    throw new Error('Unreviewed native binary in host archive')
  }
  for (const file of artifacts) {
    if (await hasNativeBinaryHeader(join(root, file.path))) {
      throw new Error('Unreviewed native binary in host archive')
    }
  }
  for (const path of ['LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'node_modules/zod/LICENSE']) {
    if (!(await readFile(join(root, path), 'utf8')).trim()) throw new Error('Host archive is missing license text')
  }
  return { root, manifest, provenance }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Pass the extracted host archive directory')
  const result = await verifyHostArchive(process.argv[2])
  process.stdout.write(`Verified Sotto host ${result.manifest.sottoVersion} (${result.provenance.artifacts.length} files).\n`)
}
