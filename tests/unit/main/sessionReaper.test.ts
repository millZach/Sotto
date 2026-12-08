// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { SessionReaper, busyHolds, type SessionBusyHold } from '../../../src/main/agents/sessionReaper'
import { deferred } from '../../fixtures/deferred'

/** A reaper with an injected clock, so every case names a time rather than waiting for one. */
function reaper(overrides: Partial<{ busy: Set<string>; watched: Set<string>; reading: Set<string>; idleAfterMs: number }> = {}) {
  const busy = overrides.busy ?? new Set<string>()
  const watched = overrides.watched ?? new Set<string>()
  const reading = overrides.reading ?? new Set<string>()
  const stopped: string[] = []
  let now = 1_000
  const subject = new SessionReaper({
    idleAfterMs: overrides.idleAfterMs ?? 1_000,
    now: () => now,
    isBusy: id => busy.has(id),
    isWatched: id => watched.has(id),
    isReading: id => reading.has(id),
    stop: id => { stopped.push(id) },
  })
  return { subject, busy, watched, reading, stopped, advance: (ms: number) => { now += ms }, at: () => now }
}

describe('SessionReaper', () => {
  it.each(['activity', 'forgotten'] as const)('rechecks later session %s while another close is held', async change => {
    let now = 0
    const entered = deferred<void>()
    const release = deferred<void>()
    const reading = new Set(['second'])
    const stopped: string[] = []
    const subject = new SessionReaper({
      idleAfterMs: 1_000, now: () => now, isBusy: () => false, isWatched: () => false,
      isReading: id => reading.has(id),
      stop: async id => {
        stopped.push(id)
        if (id === 'first') { entered.resolve(); await release.promise }
      },
    })
    subject.touch('first'); subject.touch('second')
    now = 1_000
    const sweeping = subject.sweep()
    try {
      await entered.promise
      reading.clear()
      if (change === 'activity') subject.touch('second')
      else subject.forget('second')
      release.resolve()
      await sweeping
      expect(stopped).toEqual(['first'])
      if (change === 'activity') {
        now += 999
        await subject.sweep()
        expect(stopped).toEqual(['first'])
        now += 1
        await subject.sweep()
        expect(stopped).toEqual(['first', 'second'])
      } else expect(subject.tracked()).toEqual([])
    } finally { release.resolve(); await sweeping; subject.dispose() }
  })

  it('defers an owned read without renewing idle age or holding another session open', async () => {
    const r = reaper({ reading: new Set(['reading']) })
    r.subject.touch('reading')
    r.subject.touch('other')
    r.advance(1_000)
    for (let cycle = 0; cycle < 20; cycle++) {
      await r.subject.sweep()
      r.advance(100)
    }
    expect(r.stopped).toEqual(['other'])
    expect(r.subject.tracked()).toEqual(['reading'])
    r.reading.delete('reading')
    await r.subject.sweep()
    expect(r.stopped).toEqual(['other', 'reading'])
  })

  it.each(['activity', 'watch', 'work'] as const)('rechecks %s when a deferred read settles', async protection => {
    const r = reaper({ reading: new Set(['reading']) })
    r.subject.touch('reading')
    r.advance(1_000)
    await r.subject.sweep()
    r.reading.delete('reading')
    if (protection === 'activity') r.subject.touch('reading')
    if (protection === 'watch') r.watched.add('reading')
    if (protection === 'work') r.busy.add('reading')
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    r.watched.clear(); r.busy.clear()
    r.advance(999)
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    r.advance(1)
    await r.subject.sweep()
    expect(r.stopped).toEqual(['reading'])
  })

  it('stops a session that has sat past the idle threshold, and only that one', async () => {
    const r = reaper()
    r.subject.touch('old')
    r.advance(600)
    r.subject.touch('recent')
    r.advance(500)
    await r.subject.sweep()
    expect(r.stopped).toEqual(['old'])
    expect(r.subject.tracked()).toEqual(['recent'])
  })

  it('never stops a session with a running turn, and gives it the full window once it is free', async () => {
    const r = reaper({ busy: new Set(['working']) })
    r.subject.touch('working')
    r.advance(5_000)
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    r.busy.delete('working')
    r.advance(999)
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    r.advance(1)
    await r.subject.sweep()
    expect(r.stopped).toEqual(['working'])
  })

  it('never stops a watched session, and starts its window when it leaves the watched set', async () => {
    const r = reaper({ watched: new Set(['open']) })
    r.subject.touch('open')
    r.advance(10_000)
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    r.watched.delete('open')
    r.advance(1_000)
    await r.subject.sweep()
    expect(r.stopped).toEqual(['open'])
  })

  it('forgets a session the adapter stopped itself, and does not stop it again', async () => {
    const r = reaper()
    r.subject.touch('gone')
    r.subject.forget('gone')
    r.advance(5_000)
    await r.subject.sweep()
    expect(r.stopped).toEqual([])
    expect(r.subject.tracked()).toEqual([])
  })

  it('keeps a session whose stop failed, so a later sweep tries again', async () => {
    let now = 0
    const attempts: string[] = []
    const subject = new SessionReaper({
      idleAfterMs: 10, now: () => now, isBusy: () => false, isWatched: () => false,
      stop: id => { attempts.push(id); if (attempts.length === 1) throw new Error('Synthetic stop failure') },
    })
    subject.touch('stuck')
    now += 20
    await subject.sweep()
    expect(attempts).toEqual(['stuck'])
    expect(subject.tracked()).toEqual(['stuck'])
    now += 20
    await subject.sweep()
    expect(attempts).toEqual(['stuck', 'stuck'])
    expect(subject.tracked()).toEqual([])
  })

  it('runs one sweep at a time, and stops sweeping when disposed', async () => {
    const { promise: gate, resolve: release } = deferred()
    const stops: string[] = []
    const subject = new SessionReaper({
      sweepEveryMs: 1, idleAfterMs: 0, now: () => 1_000, isBusy: () => false, isWatched: () => false,
      stop: async id => { stops.push(id); await gate },
    })
    subject.touch('slow')
    subject.start()
    const first = subject.sweep()
    expect(subject.sweep()).toBe(first)
    release()
    await first
    expect(stops).toEqual(['slow'])
    subject.dispose()
    subject.touch('after')
    subject.dispose()
    expect(subject.tracked()).toEqual([])
  })

  it.each(['async', 'sync'] as const)('never resurrects a session forgotten while stop rejects (%s) and still reaps later sessions', async mode => {
    let now = 1_000
    const entered = deferred<void>()
    const release = deferred<void>()
    const stopped: string[] = []
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isBusy: () => false,
      isWatched: () => false,
      stop: id => {
        stopped.push(id)
        if (id !== 'forgotten') return
        if (mode === 'sync') {
          subject.forget('forgotten')
          throw new Error('Synthetic sync stop failure after forget')
        }
        entered.resolve()
        return release.promise.then(() => { throw new Error('Synthetic async stop failure after forget') })
      },
    })
    subject.touch('forgotten')
    subject.touch('other')
    now += 1_000
    const sweeping = subject.sweep()
    try {
      if (mode === 'async') {
        await entered.promise
        subject.forget('forgotten')
        now += 250
        release.resolve()
      }
      await sweeping
      expect(stopped).toEqual(['forgotten', 'other'])
      expect(subject.tracked()).toEqual([])
      expect(subject.held()).toEqual([])
      now += 5_000
      await subject.sweep()
      expect(stopped).toEqual(['forgotten', 'other'])
    } finally { release.resolve(); await sweeping; subject.dispose() }
  })

  it.each(['reject', 'resolve', 'sync-throw'] as const)('never resurrects disposed sessions or continues a stale sweep across disconnect, reconnect, and idle gaps (%s)', async outcome => {
    let now = 1_000
    const entered = deferred<void>()
    const release = deferred<void>()
    const stopped: string[] = []
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isBusy: () => false,
      isWatched: () => false,
      stop: id => {
        stopped.push(id)
        if (stopped.length > 1) return
        if (outcome === 'sync-throw') {
          subject.dispose()
          throw new Error('Synthetic sync stop failure after dispose')
        }
        entered.resolve()
        return release.promise.then(() => {
          if (outcome === 'reject') throw new Error('Synthetic async stop failure after dispose')
        })
      },
    })
    subject.touch('first')
    subject.touch('second')
    now += 1_000
    const staleSweep = subject.sweep()
    try {
      if (outcome !== 'sync-throw') {
        await entered.promise
        subject.dispose()
      }
      expect(subject.tracked()).toEqual([])
      expect(subject.held()).toEqual([])

      // Reconnect on the same reaper instance before the stale stop settles: the new generation sweeps independently.
      subject.start()
      subject.touch('reconnected')
      now += 1_000
      const freshSweep = subject.sweep()
      expect(freshSweep).not.toBe(staleSweep)
      await freshSweep
      expect(stopped).toEqual(['first', 'reconnected'])
      expect(subject.tracked()).toEqual([])

      // Restart a session with the same ID as the stale stop, then let the stale stop settle after an idle gap.
      subject.touch('first')
      now += 400
      release.resolve()
      await staleSweep
      expect(stopped).toEqual(['first', 'reconnected'])
      expect(subject.held()).toEqual([{ id: 'first', idleMs: 400, holds: ['recent'] }])

      // Confirm the restarted session's full idle window is untouched by the stale settlement.
      now += 599
      await subject.sweep()
      expect(stopped).toEqual(['first', 'reconnected'])
      now += 1
      await subject.sweep()
      expect(stopped).toEqual(['first', 'reconnected', 'first'])
      expect(subject.tracked()).toEqual([])
    } finally { release.resolve(); await staleSweep; subject.dispose() }
  })

  it.each(['reject', 'resolve'] as const)('preserves the exact restart timestamp when touched during an in-flight stop (%s)', async outcome => {
    let now = 1_000
    const entered = deferred<void>()
    const release = deferred<void>()
    const stopped: string[] = []
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isBusy: () => false,
      isWatched: () => false,
      stop: async id => {
        stopped.push(id)
        if (stopped.length === 1) {
          entered.resolve()
          await release.promise
          if (outcome === 'reject') throw new Error('Synthetic stop failure after touch')
        }
      },
    })
    subject.touch('restarted')
    now += 1_000
    const sweeping = subject.sweep()
    try {
      await entered.promise
      // Session restarts at t = 2_200, then the earlier stop settles later at t = 2_500.
      now += 200
      subject.touch('restarted')
      now += 300
      release.resolve()
      await sweeping
      expect(subject.held()).toEqual([{ id: 'restarted', idleMs: 300, holds: ['recent'] }])
      // Remaining window is 700ms (from t = 2_200), not 1_000ms (from t = 2_500).
      now += 699
      await subject.sweep()
      expect(stopped).toEqual(['restarted'])
      now += 1
      await subject.sweep()
      expect(stopped).toEqual(['restarted', 'restarted'])
      expect(subject.tracked()).toEqual([])
    } finally { release.resolve(); await sweeping; subject.dispose() }
  })

  it('handles touch-then-forget, forget-then-touch, and synchronous re-entrant sweep during stop()', async () => {
    let now = 1_000
    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const entered = new Map<string, ReturnType<typeof deferred<void>>>()
    let reentrantPromise: Promise<void> | undefined
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isBusy: () => false,
      isWatched: () => false,
      stop: id => {
        if (id === 'reentrant') {
          reentrantPromise = subject.sweep()
          return
        }
        entered.get(id)?.resolve()
        const gate = gates.get(id)!
        return gate.promise.then(() => { throw new Error(`Synthetic failure for ${id}`) })
      },
    })

    try {
      // 1. touch -> forget while stop is in flight, then stop rejects: must stay forgotten.
      gates.set('tf', deferred<void>()); entered.set('tf', deferred<void>())
      subject.touch('tf')
      now += 1_000
      let activeSweep = subject.sweep()
      await entered.get('tf')!.promise
      now += 100
      subject.touch('tf')
      now += 100
      subject.forget('tf')
      now += 100
      gates.get('tf')!.resolve()
      await activeSweep
      expect(subject.tracked()).toEqual([])
      expect(subject.held()).toEqual([])

      // 2. forget -> touch while stop is in flight, then stop rejects: must keep the new touch timestamp.
      gates.set('ft', deferred<void>()); entered.set('ft', deferred<void>())
      subject.touch('ft')
      now += 1_000
      activeSweep = subject.sweep()
      await entered.get('ft')!.promise
      now += 100
      subject.forget('ft')
      now += 100
      subject.touch('ft')
      now += 250
      gates.get('ft')!.resolve()
      await activeSweep
      expect(subject.held()).toEqual([{ id: 'ft', idleMs: 250, holds: ['recent'] }])
      subject.forget('ft')

      // 3. Synchronous re-entrant sweep() inside stop() returns the active sweep promise without overlapping.
      subject.touch('reentrant')
      now += 1_000
      activeSweep = subject.sweep()
      expect(reentrantPromise).toBe(activeSweep)
      await activeSweep
    } finally {
      for (const gate of gates.values()) gate.resolve()
      subject.dispose()
    }
  })

  it('respects synchronous dispose, forget, and touch performed inside sweep predicates and clears hung stops on dispose', async () => {
    let now = 1_000
    const stopped: string[] = []
    let mode: 'dispose' | 'forget' | 'touch' | 'hung' = 'dispose'
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isWatched: id => {
        if (mode === 'dispose' && id === 'a') {
          subject.dispose()
          subject.start()
          subject.touch('b')
          return true
        }
        return false
      },
      isBusy: id => {
        if (mode === 'forget' && id === 'a') {
          subject.forget('a')
          return true
        }
        return false
      },
      isReading: id => {
        if (mode === 'touch' && id === 'a') {
          subject.touch('a')
          return false
        }
        return false
      },
      stop: id => {
        stopped.push(id)
        if (mode === 'hung') return new Promise<void>(() => undefined)
        return undefined
      },
    })
    try {
      // 1. isWatched calling dispose() + reconnect + touch('b') aborts the old sweep without modifying 'b'.
      subject.touch('a')
      now += 1_000
      await subject.sweep()
      expect(stopped).toEqual([])
      expect(subject.held()).toEqual([{ id: 'b', idleMs: 0, holds: ['recent'] }])

      // 2. isBusy calling forget('a') while returning true must not resurrect 'a'.
      mode = 'forget'
      subject.forget('b')
      subject.touch('a')
      now += 1_000
      await subject.sweep()
      expect(stopped).toEqual([])
      expect(subject.tracked()).toEqual([])

      // 3. isReading calling touch('a') while returning false must skip stopping 'a'.
      mode = 'touch'
      subject.touch('a')
      now += 1_000
      await subject.sweep()
      expect(stopped).toEqual([])
      expect(subject.held()).toEqual([{ id: 'a', idleMs: 0, holds: ['recent'] }])

      // 4. dispose() clears hung in-flight stop tracking immediately so touch() stays O(1) with zero stale entries.
      mode = 'hung'
      now += 1_000
      void subject.sweep()
      expect(stopped).toEqual(['a'])
      expect((subject as unknown as { stopping: unknown }).stopping).toBeDefined()
      subject.dispose()
      expect((subject as unknown as { stopping: unknown }).stopping).toBeUndefined()
    } finally { subject.dispose() }
  })

  it('matches an exact lockstep reference model across idle gaps, forgets, touches, disconnects, and reconnects', async () => {
    const ids = ['a', 'b', 'c']
    let now = 0
    let seed = 0x5eed1234
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    const busy = new Set<string>()
    const watched = new Set<string>()
    const reading = new Set<string>()
    const modelActivity = new Map<string, number>()
    const modelTouched = new Map<string, number>()
    let modelGen = 0
    const expectedHeld = () => [...modelActivity].map(([id, window]) => {
      const holds: string[] = []
      if (busy.has(id)) holds.push('busy')
      if (reading.has(id)) holds.push('reading')
      if (watched.has(id)) holds.push('watched')
      if (!holds.length) holds.push(now - window < 1_000 ? 'recent' : 'none')
      return { id, idleMs: now - (modelTouched.get(id) ?? window), holds }
    })

    let pendingStop: { id: string; gate: ReturnType<typeof deferred<void>>; shouldReject: boolean } | undefined
    let nextEntered: ReturnType<typeof deferred<void>> | undefined
    const subject = new SessionReaper({
      idleAfterMs: 1_000,
      now: () => now,
      isBusy: id => busy.has(id),
      isWatched: id => watched.has(id),
      isReading: id => reading.has(id),
      stop: async id => {
        const gate = deferred<void>()
        const shouldReject = nextRand() < 0.5
        pendingStop = { id, gate, shouldReject }
        nextEntered?.resolve()
        await gate.promise
        if (shouldReject) throw new Error('Seeded stop failure')
      },
    })

    const runLockstepSweep = async (): Promise<void> => {
      const runGen = modelGen
      const snapshot = [...modelActivity.keys()]
      nextEntered = deferred<void>()
      const sweepPromise = subject.sweep()
      for (const id of snapshot) {
        if (modelGen !== runGen) break
        const last = modelActivity.get(id)
        if (last === undefined) continue
        if (watched.has(id) || busy.has(id)) {
          modelActivity.set(id, now)
          continue
        }
        if (now - last < 1_000 || reading.has(id)) continue
        modelActivity.delete(id)
        await nextEntered.promise
        expect(pendingStop?.id).toBe(id)
        const current = pendingStop!
        pendingStop = undefined
        let forgotten = false
        // Apply 1-2 concurrent mutations while stop(id) is in flight.
        for (let k = 0; k < 2; k++) {
          const r = nextRand()
          const target = ids[Math.floor(nextRand() * ids.length)]!
          now += 50
          if (r < 0.30) {
            subject.touch(target)
            modelActivity.set(target, now)
            modelTouched.set(target, now)
            if (target === id && runGen === modelGen) forgotten = false
          } else if (r < 0.60) {
            subject.forget(target)
            modelActivity.delete(target)
            modelTouched.delete(target)
            if (target === id && runGen === modelGen) forgotten = true
          } else if (r < 0.78) {
            subject.dispose()
            modelGen++
            modelActivity.clear()
            modelTouched.clear()
            if (nextRand() < 0.5) {
              subject.start()
              subject.touch(target)
              modelActivity.set(target, now)
              modelTouched.set(target, now)
            }
          }
        }
        now += 25
        if (runGen === modelGen) {
          if (current.shouldReject) {
            if (!forgotten && !modelActivity.has(id)) modelActivity.set(id, now)
          } else if (!modelActivity.has(id)) {
            modelTouched.delete(id)
          }
        }
        nextEntered = deferred<void>()
        current.gate.resolve()
      }
      await sweepPromise
      expect(pendingStop).toBeUndefined()
      expect(subject.tracked()).toEqual([...modelActivity.keys()])
      expect(subject.held()).toEqual(expectedHeld())
    }

    try {
      for (let step = 0; step < 120; step++) {
        now += Math.floor(nextRand() * 700)
        const target = ids[Math.floor(nextRand() * ids.length)]!
        const op = nextRand()
        if (op < 0.32) {
          subject.touch(target)
          modelActivity.set(target, now)
          modelTouched.set(target, now)
        } else if (op < 0.48) {
          subject.forget(target)
          modelActivity.delete(target)
          modelTouched.delete(target)
        } else if (op < 0.58) {
          if (watched.has(target)) watched.delete(target); else watched.add(target)
        } else if (op < 0.68) {
          if (busy.has(target)) busy.delete(target); else busy.add(target)
        } else if (op < 0.76) {
          if (reading.has(target)) reading.delete(target); else reading.add(target)
        } else {
          await runLockstepSweep()
        }
        expect(subject.tracked()).toEqual([...modelActivity.keys()])
        expect(subject.held()).toEqual(expectedHeld())
      }
    } finally {
      subject.dispose()
    }
    expect(subject.tracked()).toEqual([])
    expect(subject.held()).toEqual([])
  })
})

describe('SessionReaper held-sessions read (#2398)', () => {
  /** A fake adapter's answers, each a set the case fills, and the names it gives for them. */
  function named(overrides: Partial<{ why: Map<string, SessionBusyHold[]>; live: boolean }> = {}) {
    const busy = new Set<string>(), watched = new Set<string>(), reading = new Set<string>()
    const why = overrides.why ?? new Map<string, SessionBusyHold[]>()
    const asked: string[] = [], stopped: string[] = []
    let now = 1_000
    const subject = new SessionReaper({
      idleAfterMs: 1_000, now: () => now,
      isBusy: id => busy.has(id), isWatched: id => watched.has(id), isReading: id => reading.has(id),
      whyBusy: id => { asked.push(id); return why.get(id) ?? [] },
      whyWatched: () => overrides.live ? 'live-session' : 'watched',
      stop: id => { stopped.push(id) },
    })
    return { subject, busy, watched, reading, why, asked, stopped, advance: (ms: number) => { now += ms } }
  }
  const holds = (subject: SessionReaper) => Object.fromEntries(subject.held().map(session => [session.id, session.holds]))

  it('names every rule keeping each session, in one fixed order, and only rules that hold it now', () => {
    const r = named({ why: new Map<string, SessionBusyHold[]>([['asking', ['request']], ['both', ['busy', 'request']], ['shell', ['background']], ['compacting', ['compaction']]]) })
    for (const id of ['asking', 'both', 'shell', 'compacting', 'turn', 'read', 'open', 'all']) r.subject.touch(id)
    for (const id of ['asking', 'both', 'shell', 'compacting', 'turn', 'all']) r.busy.add(id)
    r.reading.add('read'); r.reading.add('all')
    r.watched.add('open'); r.watched.add('all')
    r.why.set('all', ['request', 'background'])
    expect(holds(r.subject)).toEqual({
      asking: ['request'], both: ['busy', 'request'], shell: ['background'], compacting: ['compaction'],
      // A busy rule that names nothing still says it is busy, so the read never calls a held session free.
      turn: ['busy'],
      read: ['reading'], open: ['watched'], all: ['request', 'background', 'reading', 'watched'],
    })
  })

  it('asks the busy names only of a session the busy rule holds, so a name never outlives what it names', () => {
    const r = named({ why: new Map<string, SessionBusyHold[]>([['idle', ['request']]]) })
    r.subject.touch('idle')
    expect(holds(r.subject)).toEqual({ idle: ['recent'] })
    expect(r.asked).toEqual([])
  })

  it('says live-session where the adapter keeps Claude Code’s live-session set rather than its watched set', () => {
    const r = named({ live: true })
    r.subject.touch('live'); r.watched.add('live')
    expect(holds(r.subject)).toEqual({ live: ['live-session'] })
  })

  it('says recent inside the idle window and none once it has run out, and none is what the next sweep stops', async () => {
    const r = named()
    r.subject.touch('quiet')
    r.advance(999)
    expect(holds(r.subject)).toEqual({ quiet: ['recent'] })
    r.advance(1)
    expect(holds(r.subject)).toEqual({ quiet: ['none'] })
    await r.subject.sweep()
    expect(r.stopped).toEqual(['quiet'])
    expect(r.subject.held()).toEqual([])
  })

  it.each([
    { busy: false, watched: false, reading: false, past: false }, { busy: false, watched: false, reading: false, past: true },
    { busy: true, watched: false, reading: false, past: true }, { busy: false, watched: true, reading: false, past: true },
    { busy: false, watched: false, reading: true, past: true }, { busy: false, watched: false, reading: true, past: false },
  ])('agrees with the sweep: none exactly when the next sweep stops the session (%o)', async state => {
    const r = named()
    r.subject.touch('session')
    if (state.busy) r.busy.add('session')
    if (state.watched) r.watched.add('session')
    if (state.reading) r.reading.add('session')
    r.advance(state.past ? 1_000 : 500)
    const [read] = r.subject.held()
    await r.subject.sweep()
    expect(read!.holds.includes('none')).toBe(r.stopped.includes('session'))
  })

  it('counts idle time from the session’s own last activity, though a sweep that spares it renews its window', async () => {
    const r = named()
    r.subject.touch('open'); r.watched.add('open')
    r.advance(5_000)
    await r.subject.sweep()
    r.advance(200)
    expect(r.subject.held()).toEqual([{ id: 'open', idleMs: 5_200, holds: ['watched'] }])
    // Its window began at that sweep, so once it leaves the watched set it is recent, not stopped, for a full window.
    r.watched.clear()
    expect(r.subject.held()).toEqual([{ id: 'open', idleMs: 5_200, holds: ['recent'] }])
    r.subject.touch('open')
    expect(r.subject.held()[0]!.idleMs).toBe(0)
  })

  it('keeps the idle age of a session whose stop failed, so a stop that never takes shows as recent with a long idle', async () => {
    let now = 0
    const subject = new SessionReaper({ idleAfterMs: 10, now: () => now, isBusy: () => false, isWatched: () => false,
      stop: () => { throw new Error('Synthetic stop failure') } })
    subject.touch('stuck')
    now += 20
    await subject.sweep()
    now += 5
    expect(subject.held()).toEqual([{ id: 'stuck', idleMs: 25, holds: ['recent'] }])
  })

  it('gives each session’s process where the adapter knows it, and forgets a session the adapter ended', () => {
    const r = named()
    r.subject.touch('running'); r.subject.touch('unknown'); r.subject.touch('ended')
    r.subject.forget('ended')
    expect(r.subject.held(id => id === 'running' ? 4242 : undefined)).toEqual([
      { id: 'running', idleMs: 0, holds: ['recent'], pid: 4242 }, { id: 'unknown', idleMs: 0, holds: ['recent'] }])
  })
})

describe('busyHolds', () => {
  it('names the parts that hold, in the read’s order', () => {
    expect(busyHolds({ compaction: true, background: true, busy: true, request: true })).toEqual(['busy', 'request', 'background', 'compaction'])
    expect(busyHolds({ request: true })).toEqual(['request'])
    expect(busyHolds({})).toEqual([])
  })
})
