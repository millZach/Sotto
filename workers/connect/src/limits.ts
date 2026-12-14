import { DurableObject } from 'cloudflare:workers'
import { LIMITS, addToMinute, type MinuteCount, type PushKind } from './wire'
import type { Env } from './env'

/** A refusal an address limit gives, or null when the attach may go on. */
export type AddressRefusal = 'too-many-attaches' | 'too-many-relays'

/**
 * One address's limits, one object per IP address (ADR-0224, decision 3). A relay ID costs nothing to make, so the
 * limits a relay ID holds would multiply with every new key; these hold across every relay ID an address reaches.
 *
 * It keeps its counts in memory. When it has been quiet long enough to be evicted the counts are gone, which can only
 * loosen a limit for a moment and stores nothing about the address.
 */
export class AddressLimits extends DurableObject<Env> {
  private attaches: number[] = []
  /** Each relay ID this address holds: its open connections and when the hold lapses without a word from the relay. */
  private relays = new Map<string, { connections: number; until: number }>()
  private window: MinuteCount = { minute: -1, bytes: 0 }

  /** Counts one attach and takes a hold on its relay ID, or names the limit it is over. */
  attach(relayId: string): AddressRefusal | null {
    const now = Date.now()
    this.attaches = this.attaches.filter(at => at > now - 60_000)
    if (this.attaches.length >= LIMITS.addressAttachesPerMinute) return 'too-many-attaches'
    this.lapse(now)
    const held = this.relays.get(relayId)
    if (!held && this.relays.size >= LIMITS.addressRelaysAtOnce) return 'too-many-relays'
    this.attaches.push(now)
    this.relays.set(relayId, { connections: (held?.connections ?? 0) + 1, until: now + LIMITS.addressHoldMs })
    return null
  }

  /** One of this address's connections to a relay ID ended. */
  release(relayId: string): void {
    const held = this.relays.get(relayId)
    if (!held) return
    if (held.connections <= 1) this.relays.delete(relayId)
    else held.connections--
  }

  /**
   * The relay still has this many of this address's connections open, so their hold stays. The relay's count is the
   * truth: it puts back a hold this object forgot when it was evicted, so a waiting computer keeps counting.
   */
  hold(relayId: string, connections: number): void {
    if (connections <= 0) return
    this.relays.set(relayId, { connections, until: Date.now() + LIMITS.addressHoldMs })
  }

  /** Counts bytes this address moved; true when it is over its limit for this minute. */
  spend(bytes: number): boolean {
    this.window = addToMinute(this.window, bytes)
    return this.window.bytes > LIMITS.addressBytesPerMinute
  }

  private lapse(now: number): void {
    for (const [relayId, held] of this.relays) if (held.until <= now) this.relays.delete(relayId)
  }
}

/**
 * The whole relay's daily byte budget, which Zach sets in `DAILY_BYTE_BUDGET`. One object for the relay. Past the
 * budget, new attaches are refused and open phone connections are closed until the next UTC day. It is kept in
 * storage, since an eviction must not hand the day's budget back.
 */
export class RelayBudget extends DurableObject<Env> {
  // Pushes also come from computers on other relays, with no socket here. Check both rolling limits and reserve
  // the request and APNs payload's bytes together. Only the aggregate day goes to storage.
  private readonly pushes = new Map<string, number[]>()

  takePush(kind: PushKind, relayId: string, address: string, bytes: number): 'over-budget' | 'too-many-pushes' | null {
    if (this.spent() + bytes > this.budget()) return 'over-budget'
    const now = Date.now()
    const since = now - 60_000
    // Updated entries move to the end, so only the expired ones need visiting.
    for (const [key, times] of this.pushes) {
      if (times[times.length - 1] > since) break
      this.pushes.delete(key)
    }
    // Anyone can request a grant. Those requests must never spend a computer's allowance for signed alerts.
    const relay = `${kind}:${relayId}`
    const ip = `${kind}:ip:${address}`
    const relayLimit = kind === 'grant' ? LIMITS.relayGrantsPerMinute : LIMITS.relayPushesPerMinute
    const addressLimit = kind === 'grant' ? LIMITS.addressGrantsPerMinute : LIMITS.addressPushesPerMinute
    const relayTimes = (this.pushes.get(relay) ?? []).filter(at => at > since)
    const addressTimes = (this.pushes.get(ip) ?? []).filter(at => at > since)
    if (relayTimes.length >= relayLimit || addressTimes.length >= addressLimit) return 'too-many-pushes'
    this.pushes.delete(relay)
    this.pushes.delete(ip)
    this.pushes.set(relay, [...relayTimes, now])
    this.pushes.set(ip, [...addressTimes, now])
    this.spend(bytes)
    return null
  }

  /** True once today's bytes are past the budget. */
  isOver(): boolean {
    return this.spent() > this.budget()
  }

  /** Adds bytes the relay moved today; true once today's bytes are past the budget. */
  spend(bytes: number): boolean {
    const spent = this.spent() + bytes
    this.ctx.storage.kv.put('day', today())
    this.ctx.storage.kv.put('spent', spent)
    return spent > this.budget()
  }

  private spent(): number {
    return this.ctx.storage.kv.get<string>('day') === today() ? (this.ctx.storage.kv.get<number>('spent') ?? 0) : 0
  }

  private budget(): number {
    const budget = Number(this.env.DAILY_BYTE_BUDGET)
    // A budget that is missing or not a number refuses everything rather than letting the relay run unbounded.
    return Number.isFinite(budget) && budget >= 0 ? budget : 0
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}
