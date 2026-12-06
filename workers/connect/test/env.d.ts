import type { Env as RelayEnv } from '../src/env'

declare global {
  namespace Cloudflare {
    // Declaration merging needs an interface, so it has no members of its own.
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Env extends RelayEnv {}
  }
}
