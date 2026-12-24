/** The calls module wired into a client: its IQ handler, its feature, its token and its session. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@xmpp/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xmpp/client')>()
  return { ...actual, client: vi.fn(() => transport.current) }
})
vi.mock('@xmpp/debug', () => ({ default: vi.fn() }))

import { xml, type Element } from '@xmpp/client'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { calculateCapsHash } from './caps'
import { NS_CALL_CREDENTIALS, NS_CALLS, NS_CAPS, NS_DISCO_INFO } from './namespaces'
import { createMockStores, createMockXmppClient, type MockStoreBindings, type MockXmppClient } from './test-utils'

const BOB = 'bob@example.com'

describe('XMPPClient calls', () => {
  let client: XMPPClient
  let socket: MockXmppClient
  let stores: MockStoreBindings

  const useNewSocket = () => {
    socket = createMockXmppClient()
    const answer = socket.iqCaller.request.getMockImplementation()!
    socket.iqCaller.request.mockImplementation(async (iq: Element) =>
      iq.attrs.to === 'alice@example.com' && iq.getChild('query', NS_DISCO_INFO)
        ? xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO }, xml('feature', { var: NS_CALL_CREDENTIALS })))
        : answer(iq))
    transport.current = socket
  }
  const features = () => (socket.iqCallee._call(NS_DISCO_INFO, 'query', { stanza: xml('iq') }, 'get') as Element)
    .getChildren('feature').map((f) => f.attrs.var)
  const lastCapsHash = () => socket.send.mock.calls.map(([stanza]) => stanza as Element)
    .filter((stanza) => stanza.name === 'presence').map((stanza) => stanza.getChild('c', NS_CAPS)?.attrs.ver).at(-1)
  const invite = () => socket.iqCallee._call(NS_CALLS, 'call', {
    stanza: xml('iq', { type: 'set', from: `${BOB}/web`, id: 'i' },
      xml('call', { xmlns: NS_CALLS, id: 'a'.repeat(24), action: 'invite', media: 'audio' })),
  })

  beforeEach(async () => {
    vi.useFakeTimers()
    stores = createMockStores()
    stores.roster.getContact.mockImplementation((jid: string) =>
      jid === BOB ? { jid, name: 'Bob', presence: 'online', subscription: 'both' } as never : undefined)
    client = new XMPPClient({ debug: false })
    bindStoresForTesting(client, stores)
    useNewSocket()
    const connecting = client.connect({
      jid: 'alice@example.com', password: 'fixture-only', server: 'wss://example.com/ws', skipDiscovery: true,
      smState: { id: 'sm-session', inbound: 0, outbound: 0 },
    })
    socket._emit('online')
    await connecting
    stores.connection.getStatus.mockReturnValue('online')
    await vi.advanceTimersByTimeAsync(10)
  })
  afterEach(() => {
    client.cancelReconnect()
    client.destroy()
    vi.useRealTimers()
  })

  it('answers disco#info and hashes its presence with the calls feature, only while calling is on', async () => {
    const [off, on] = [await calculateCapsHash(), await calculateCapsHash([NS_CALLS])]
    expect(features()).not.toContain(NS_CALLS)
    await vi.waitFor(() => expect(lastCapsHash()).toBe(off))
    expect(await client.calls.enable()).toBe(true)
    expect(features()).toContain(NS_CALLS)
    await vi.waitFor(() => expect(lastCapsHash()).toBe(on))
    client.calls.sessionLost()
    expect(features()).not.toContain(NS_CALLS)
  })

  it('hands a call request to the calls module and sends its answer back', async () => {
    expect((invite() as Element).getChild('service-unavailable')).toBeDefined()
    await client.calls.enable()
    expect(invite()).toBe(true)
    expect(client.calls.getSnapshot().call).toMatchObject({ peer: BOB, direction: 'incoming', phase: 'ringing' })
  })

  it('keeps the join token out of the XMPP console', () => {
    socket._emit('element', xml('iq', { type: 'result', id: 'token-answer' },
      xml('credentials', { xmlns: NS_CALL_CREDENTIALS, id: 'c', url: 'wss://media.example.com' }, xml('token', {}, 'secret'))))
    const shown = stores.console.addPacket.mock.calls.map(([, packet]) => packet).join('\n')
    expect(shown).toContain('token-answer')
    expect(shown).not.toContain('secret')
  })

  it.each([['keeps', 'resumed'], ['ends', 'new']])('%s the call in a %s session after a network loss', async (_, session) => {
    await client.calls.enable()
    invite()
    socket._emit('disconnect', { clean: false })
    useNewSocket()
    await vi.advanceTimersByTimeAsync(1_000)
    if (session === 'resumed') socket._emitSM('resumed')
    else socket._emit('online')
    await vi.advanceTimersByTimeAsync(10)
    expect(client.calls.getSnapshot().call === null).toBe(session === 'new')
    if (session === 'new') expect(client.calls.getSnapshot()).toMatchObject({ available: false, lastEnd: { reason: 'connection-lost' } })
  })

  it('tells the other side before an explicit sign-out, without waiting for its answer', async () => {
    await client.calls.enable()
    invite()
    const answer = socket.iqCaller.request.getMockImplementation()!
    socket.iqCaller.request.mockImplementation((iq: Element) => iq.getChild('call', NS_CALLS) ? new Promise(() => {}) : answer(iq))
    await client.disconnect()
    const actions = socket.iqCaller.request.mock.calls.map(([iq]) => (iq as Element).getChild('call', NS_CALLS)?.attrs.action).filter(Boolean)
    expect(actions).toEqual(['end'])
    expect(client.calls.getSnapshot()).toMatchObject({ available: false, call: null, lastEnd: null })
  })
})
