// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ConnectLinkError, readConnectLink, writeConnectLink, type ConnectLink } from '../../../../src/main/connect/link'
import { relayOrigin } from '../../../../src/main/connect/relayAddress'

const reasonText = {
  otherVersion: 'Update Sotto',
  missing: 'has no',
  empty: 'is empty',
  notAnHTTPSAddress: 'is not an https address',
  damaged: 'is damaged',
  cannotBeUsed: 'cannot be used',
}

interface Vectors {
  key: { handshake_public: string; relay_id: string }
  links: { relay: string; link_id: string; secret: string; code: string; text: string }[]
  refused: { why: string; text: string; part: string; reason?: keyof typeof reasonText }[]
}

const vectors = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/connect/link-vectors.json'), 'utf8')) as Vectors
const hex = (value: string) => Buffer.from(value, 'hex')

function linkOf(vector: Vectors['links'][number]): ConnectLink {
  return { relayAddress: vector.relay, relayId: hex(vectors.key.relay_id), handshakeKey: hex(vectors.key.handshake_public), linkId: hex(vector.link_id), secret: hex(vector.secret), code: vector.code }
}

describe('the Connect link', () => {
  for (const vector of vectors.links) {
    it(`writes and reads the published link for ${vector.relay}`, () => {
      expect(writeConnectLink(linkOf(vector))).toBe(vector.text)
      expect(readConnectLink(vector.text)).toEqual(linkOf(vector))
    })
  }

  for (const refusal of vectors.refused) {
    it(`refuses a link with ${refusal.why}, naming the ${refusal.part}`, () => {
      expect(() => readConnectLink(refusal.text)).toThrow(expect.objectContaining({
        name: 'ConnectLinkError', part: refusal.part, message: expect.stringContaining(refusal.reason ? reasonText[refusal.reason] : ''),
      }))
    })
  }

  it('says a missing relay address is missing, not damaged', () => {
    expect(() => readConnectLink(vectors.refused.find(refusal => refusal.why === 'no relay address')!.text)).toThrow(/has no relay address/)
  })

  it('keeps every part after the #, so opening it sends nothing to a server', () => {
    const text = vectors.links[0]!.text
    expect(new URL(text).hash.length).toBe(text.length - 'sotto://connect'.length)
  })

  it('reads a link with space around it, as a paste leaves it', () => {
    expect(readConnectLink(`  ${vectors.links[0]!.text}\n`)).toEqual(linkOf(vectors.links[0]!))
  })

  it('refuses to write a link it could not read back', () => {
    const good = linkOf(vectors.links[0]!)
    expect(() => writeConnectLink({ ...good, relayAddress: 'http://connect.saysotto.com' })).toThrow(ConnectLinkError)
    expect(() => writeConnectLink({ ...good, secret: randomBytes(16) })).toThrow(/secret/)
    expect(() => writeConnectLink({ ...good, code: 'ABC' })).toThrow(/pairing code/)
    expect(() => writeConnectLink({ ...good, handshakeKey: Buffer.alloc(32) })).toThrow(/Connect key/)
  })

  it('takes a relay address only as an https origin', () => {
    expect(relayOrigin('https://Connect.SaySotto.com/')).toBe('https://connect.saysotto.com')
    expect(relayOrigin('https://connect.saysotto.com:8443')).toBe('https://connect.saysotto.com:8443')
    for (const refused of ['http://connect.saysotto.com', 'https://user@connect.saysotto.com', 'https://connect.saysotto.com/v1', 'https://connect.saysotto.com/?a=1', 'https://connect.saysotto.com/#a', 'https:connect.saysotto.com', 'https://connect.saysotto.com/a/..', 'https://relay.example:0', 'https://relay.example.', 'connect.saysotto.com', '']) {
      expect(relayOrigin(refused)).toBeNull()
    }
  })
})
