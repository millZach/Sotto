/**
 * Whether a host started with `env` compresses what it sends phones: yes, unless `SOTTO_HOST_COMPRESS_PHONES` is exactly
 * `0`, which turns it off without a release should a phone misread compressed messages (#2394). A headless host and the
 * desktop each read it once, at start. Kept in its own leaf module so Electron's shell can read it without pulling in
 * the host socket server (`phoneAccess.ts`).
 */
export function phonesCompressed(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.SOTTO_HOST_COMPRESS_PHONES !== '0'
}
