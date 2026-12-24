import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { Calls, redactCallCredentials } from './Calls'
import { createMockPresenceReader, createMockStores } from '../test-utils'
import { NS_CALL_CREDENTIALS, NS_CALLS, NS_DISCO_INFO } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'

const ALICE = 'alice@example.com'
const BOB = 'bob@example.com'
const PHONE = `${BOB}/phone`
const WEB = `${BOB}/web`
const ID = 'a'.repeat(24)

describe('Calls module', () => {
  let calls: Calls
  let sent: Element[]
  let capable: Set<string>
  let refuse: Partial<Record<string, string>>
  let subscription: string
  let blocked: boolean
  let credential: Record<string, string>
  let ownJid: string
  let answered: Promise<void>
  const announceCapsChange = vi.fn()
  const xmpp = {} as never

  const actions = () => sent.map((iq) => iq.getChild('call', NS_CALLS)).filter(Boolean).map((c) => c!.attrs.action)
  const request = (action: string, id = ID, from = WEB, extra: Record<string, string> = {}) =>
    calls.handleRequest(xml('iq', { type: 'set', from, id: 'q' }, xml('call', { xmlns: NS_CALLS, id, action, ...extra })))
  const invite = (id = ID, from = WEB) => request('invite', id, from, { media: 'video' })
  const condition = (reply: unknown) => ((reply as Element).children[0] as Element).name
  const outgoingId = () => calls.getSnapshot().call!.id

  beforeEach(async () => {
    vi.useFakeTimers()
    sent = []
    capable = new Set([ALICE, WEB])
    refuse = {}
    subscription = 'both'
    blocked = false
    credential = {}
    ownJid = `${ALICE}/desk`
    answered = Promise.resolve()
    announceCapsChange.mockClear()
    const stores = createMockStores()
    stores.roster.getContact.mockImplementation((jid: string) => jid === BOB || jid === 'bob@other.example'
      ? { jid, name: 'Bob', presence: 'online', subscription, resources: new Map([['web', {}], ['phone', {}]]) } as never
      : undefined)
    stores.blocking.isBlocked.mockImplementation(() => blocked)
    calls = new Calls({
      stores,
      presence: createMockPresenceReader(),
      sendStanza: vi.fn(),
      sendIQ: vi.fn(async (iq: Element) => {
        sent.push(iq)
        if (iq.getChild('query', NS_DISCO_INFO)) {
          const feature = iq.attrs.to === ALICE ? NS_CALL_CREDENTIALS : NS_CALLS
          return xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO },
            ...(capable.has(iq.attrs.to) ? [xml('feature', { var: feature })] : [])))
        }
        const child = iq.children[0] as Element
        if (child.name === 'request') {
          return xml('iq', { type: 'result' }, xml('credentials', { xmlns: NS_CALL_CREDENTIALS, id: child.attrs.id, url: 'wss://media.example.com', ...credential }, xml('token', {}, 'secret')))
        }
        const error = refuse[child.attrs.action]
        await answered
        if (error) throw Object.assign(new Error(error), { condition: error })
        return xml('iq', { type: 'result' })
      }),
      getCurrentJid: () => ownJid,
      emit: vi.fn(),
      emitSDK: vi.fn(),
      getXmpp: () => xmpp,
      announceCapsChange,
    } as unknown as ModuleDependencies)
    await calls.enable()
    sent = []
  })
  afterEach(() => { vi.useRealTimers() })

  it('never rings a contact on another server', async () => {
    capable.add('bob@other.example/web')
    await calls.start('bob@other.example', 'audio')
    expect(calls.getSnapshot().lastEnd?.reason).toBe('unavailable')
    expect(sent).toEqual([])
  })

  it('advertises calling only while the server issues tokens to this account', async () => {
    expect(calls.getDiscoFeatures()).toEqual([NS_CALLS])
    expect(announceCapsChange).toHaveBeenCalledTimes(1)
    calls.sessionLost()
    expect(calls.getDiscoFeatures()).toEqual([])
    capable.delete(ALICE)
    expect(await calls.enable()).toBe(false)
    expect(calls.getDiscoFeatures()).toEqual([])
  })

  it('asks its own account for the issuer, once per session', async () => {
    expect(await calls.enable()).toBe(true)
    expect(sent).toEqual([])
    calls.sessionLost()
    expect(await calls.enable()).toBe(true)
    expect(sent.map((iq) => iq.attrs.to)).toEqual([ALICE])
  })

  it('compares domains without regard to case', async () => {
    ownJid = 'alice@Example.COM/desk'
    await calls.start(BOB, 'audio')
    expect(actions()).toEqual(['invite'])
  })

  it('rings the one capable session and connects once it accepts', async () => {
    await calls.start(BOB, 'audio')
    const call = sent.at(-1)!
    expect(call.attrs.to).toBe(WEB)
    expect(call.getChild('call', NS_CALLS)!.attrs).toMatchObject({ action: 'invite', media: 'audio' })
    expect(calls.getSnapshot().call).toMatchObject({ peer: BOB, direction: 'outgoing', phase: 'ringing' })
    // The acknowledgment is not an acceptance, so no credential can be requested yet.
    await expect(calls.requestCredentials()).rejects.toThrow()
    expect(request('accept', outgoingId())).toBe(true)
    expect(calls.getSnapshot().call?.phase).toBe('connecting')
    await expect(calls.requestCredentials()).resolves.toEqual({ url: 'wss://media.example.com', token: 'secret' })
    expect(sent.at(-1)!.attrs.to).toBe(ALICE)
    calls.markActive(outgoingId())
    expect(calls.getSnapshot().call?.phase).toBe('active')
    expect(JSON.stringify(calls.getSnapshot())).not.toContain('secret')
  })

  it.each([['no', []], ['more than one', [WEB, PHONE]]])('sends no invite when %s session can take calls', async (_name, jids) => {
    capable = new Set(jids)
    await calls.start(BOB, 'audio')
    expect(actions()).toEqual([])
    expect(calls.getSnapshot().lastEnd?.reason).toBe('unavailable')
  })

  it('never rings after the user cancels during discovery', async () => {
    const starting = calls.start(BOB, 'audio')
    await calls.hangUp()
    await starting
    expect(actions()).toEqual([])
    expect(calls.getSnapshot().call).toBeNull()
  })

  it('reports a busy contact', async () => {
    refuse.invite = 'resource-constraint'
    await calls.start(BOB, 'audio')
    expect(calls.getSnapshot().lastEnd?.reason).toBe('busy')
    expect(actions()).toEqual(['invite'])
  })

  it('cancels when nobody answers, and ignores a late accept', async () => {
    await calls.start(BOB, 'audio')
    const id = outgoingId()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(actions()).toEqual(['invite', 'cancel'])
    expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason: 'no-answer' } })
    expect(condition(request('accept', id))).toBe('item-not-found')
    expect(calls.getSnapshot().call).toBeNull()
  })

  it('accepts an incoming call', async () => {
    expect(invite()).toBe(true)
    expect(calls.getSnapshot().call).toMatchObject({ id: ID, peer: BOB, direction: 'incoming', media: 'video', phase: 'ringing' })
    await calls.accept()
    expect(actions()).toEqual(['accept'])
    expect(calls.getSnapshot().call?.phase).toBe('connecting')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.getSnapshot().call).not.toBeNull()
  })

  it('reports a failed call when the accept cannot reach the caller', async () => {
    refuse.accept = 'item-not-found'
    invite()
    await calls.accept()
    expect(actions()).toEqual(['accept', 'end'])
    expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason: 'connection-lost' } })
  })

  it('keeps a call whose acknowledgment got lost once the call itself proves delivery', async () => {
    let timeOut = () => {}
    const pending = () => { answered = new Promise((resolve) => { timeOut = resolve }) }
    refuse = { invite: 'remote-server-timeout', accept: 'remote-server-timeout' }
    pending()
    const starting = calls.start(BOB, 'audio')
    await vi.waitFor(() => expect(actions()).toEqual(['invite']))
    request('accept', outgoingId())
    timeOut()
    await starting
    expect(calls.getSnapshot().call?.phase).toBe('connecting')
    request('end', outgoingId())

    pending()
    invite()
    const accepting = calls.accept()
    calls.markActive(ID)
    timeOut()
    await accepting
    expect(calls.getSnapshot().call?.phase).toBe('active')
    expect(actions()).toEqual(['invite', 'accept'])
  })

  it('lets a contact end the call after losing the right to start one', async () => {
    invite()
    await calls.accept()
    subscription = 'none'
    expect(request('end')).toBe(true)
    expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason: 'ended' } })
  })

  it('declines, and stops ringing on cancel or after a while', async () => {
    invite()
    await calls.decline()
    expect(actions()).toEqual(['decline'])
    invite()
    request('cancel')
    expect(calls.getSnapshot().lastEnd?.reason).toBe('missed')
    invite()
    await vi.advanceTimersByTimeAsync(40_000)
    expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason: 'missed' } })
  })

  it('keeps a call through the ring timeout of the one before and another start', async () => {
    invite()
    request('cancel')
    await vi.advanceTimersByTimeAsync(5_000)
    invite()
    await calls.accept()
    calls.markActive(ID)
    await calls.start(BOB, 'audio')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.getSnapshot().call).toMatchObject({ id: ID, phase: 'active' })
    expect(actions()).toEqual(['accept'])
  })

  it('answers a second caller as busy and keeps the first call', () => {
    invite()
    expect(condition(invite('b'.repeat(24), PHONE))).toBe('resource-constraint')
    expect(calls.getSnapshot().call?.id).toBe(ID)
  })

  it('ignores actions from another session or for another call', () => {
    invite()
    expect(condition(request('end', ID, PHONE))).toBe('item-not-found')
    expect(condition(request('end', 'b'.repeat(24)))).toBe('item-not-found')
    expect(condition(request('accept'))).toBe('unexpected-request')
    expect(calls.getSnapshot().call?.phase).toBe('ringing')
  })

  it('looks like a client without calls to strangers and blocked contacts', () => {
    expect(condition(invite(ID, 'eve@example.com/x'))).toBe('service-unavailable')
    expect(condition(invite(ID, 'bob@other.example/web'))).toBe('service-unavailable')
    blocked = true
    expect(condition(invite())).toBe('service-unavailable')
    blocked = false
    subscription = 'to'
    expect(condition(invite())).toBe('service-unavailable')
    subscription = 'both'
    calls.sessionLost()
    expect(condition(invite())).toBe('service-unavailable')
    expect(calls.getSnapshot().call).toBeNull()
  })

  it('refuses a malformed invite', () => {
    expect(condition(request('invite', 'short', WEB, { media: 'audio' }))).toBe('bad-request')
    expect(condition(request('invite', ID, WEB, { media: 'screen' }))).toBe('bad-request')
  })

  it('ends the call with the session and stops advertising', () => {
    invite()
    calls.sessionLost()
    expect(calls.getSnapshot()).toMatchObject({ available: false, call: null, lastEnd: { reason: 'connection-lost' } })
    expect(sent).toEqual([])
    // A second loss, such as signing out, leaves nothing behind for the next account.
    calls.sessionLost()
    expect(calls.getSnapshot().lastEnd).toBeNull()
  })

  it('leaves an accepted call alone when the ring timeout passes', async () => {
    await calls.start(BOB, 'audio')
    request('accept', outgoingId())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.getSnapshot().call?.phase).toBe('connecting')
    expect(actions()).toEqual(['invite'])
  })

  it('ends when the peer declines, signs out, hangs up, or cancels too late', async () => {
    for (const [action, reason] of [['decline', 'declined'], ['end', 'unavailable']]) {
      await calls.start(BOB, 'audio')
      expect(request(action, outgoingId())).toBe(true)
      expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason } })
    }
    for (const action of ['end', 'cancel']) {
      invite()
      await calls.accept()
      expect(request(action)).toBe(true)
      expect(calls.getSnapshot()).toMatchObject({ call: null, lastEnd: { reason: 'ended' } })
    }
  })

  it('tells the peer about a hang-up: cancel while it rings, end afterwards', async () => {
    await calls.start(BOB, 'audio')
    await calls.hangUp()
    expect(actions()).toEqual(['invite', 'cancel'])
    sent = []
    invite()
    await calls.accept()
    await calls.hangUp()
    expect(actions()).toEqual(['accept', 'end'])
    expect(calls.getSnapshot().call).toBeNull()
  })

  it('keeps an active call active when the accept is repeated', async () => {
    await calls.start(BOB, 'audio')
    const id = outgoingId()
    request('accept', id)
    calls.markActive('another')
    expect(calls.getSnapshot().call?.phase).toBe('connecting')
    calls.markActive(id)
    expect(condition(request('accept', id))).toBe('unexpected-request')
    expect(calls.getSnapshot().call?.phase).toBe('active')
  })

  it('takes back an invite that was never acknowledged', async () => {
    refuse.invite = 'remote-server-timeout'
    await calls.start(BOB, 'audio')
    expect(actions()).toEqual(['invite', 'cancel'])
    expect(calls.getSnapshot().lastEnd?.reason).toBe('unavailable')
  })

  it('refuses a credential for another call, without TLS, or after the call', async () => {
    invite()
    await calls.accept()
    credential = { id: 'b'.repeat(24) }
    await expect(calls.requestCredentials()).rejects.toThrow('Invalid')
    for (const url of ['ws://media.example.com', 'ws://localhost.example.com', 'https://media.example.com']) {
      credential = { url }
      await expect(calls.requestCredentials()).rejects.toThrow('Invalid')
    }
    // A media server on this machine needs no TLS.
    credential = { url: 'ws://localhost:7880' }
    await expect(calls.requestCredentials()).resolves.toMatchObject(credential)
    credential = {}
    const late = calls.requestCredentials()
    request('end')
    await expect(late).rejects.toThrow('Call ended')
  })

  it('stays off when the server answers after the session is gone', async () => {
    calls.sessionLost()
    const enabling = calls.enable()
    calls.sessionLost()
    expect(await enabling).toBe(false)
    expect(calls.getSnapshot().available).toBe(false)
  })

  it('tells subscribers about every change until they leave', () => {
    const listener = vi.fn()
    const leave = calls.subscribe(listener)
    invite()
    expect(listener).toHaveBeenCalledTimes(1)
    leave()
    request('cancel')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('tells the peer when media fails, for the live call only', async () => {
    invite()
    await calls.accept()
    await calls.fail('another')
    expect(calls.getSnapshot().call).not.toBeNull()
    await calls.fail(ID)
    expect(actions()).toEqual(['accept', 'end'])
    expect(calls.getSnapshot().lastEnd?.reason).toBe('failed')
  })
})

describe('redactCallCredentials', () => {
  it('removes the join token and leaves other stanzas alone', () => {
    const stanza = xml('iq', {}, xml('credentials', { xmlns: NS_CALL_CREDENTIALS }, xml('token', {}, 'secret'))).toString()
    expect(redactCallCredentials(stanza)).toContain('<token>[redacted]</token>')
    expect(redactCallCredentials('<a><token>x</token></a>')).toBe('<a><token>x</token></a>')
  })
})
