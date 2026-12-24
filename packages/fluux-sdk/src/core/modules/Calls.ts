import { xml, Element } from '@xmpp/client'
import { BaseModule } from './BaseModule'
import { getBareJid, getDomain } from '../jid'
import { NS_CALL_CREDENTIALS, NS_CALLS, NS_DISCO_INFO, NS_XMPP_STANZAS } from '../namespaces'
import { FRESH_SESSION_IQ_TIMEOUT_MS } from './connectionTimeouts'
import { generateUUID } from '../../utils/uuid'

/** @internal */
export type CallMedia = 'audio' | 'video'
/** @internal */
export type CallPhase = 'ringing' | 'connecting' | 'active'

/** @internal */
export interface Call {
  id: string
  /** Bare JID of the other party. */
  peer: string
  direction: 'outgoing' | 'incoming'
  media: CallMedia
  phase: CallPhase
}

/**
 * Why the last call stopped. `ended` is an ordinary hang-up by either side.
 *
 * @internal
 */
export type CallEndReason =
  | 'ended' | 'declined' | 'busy' | 'no-answer' | 'missed' | 'unavailable' | 'failed' | 'connection-lost'

/** @internal */
export interface CallSnapshot {
  /** This account can place and receive calls in this session. */
  available: boolean
  call: Call | null
  /** The most recent end, until the next call starts. A new object each time. */
  lastEnd: { call: Call; reason: CallEndReason } | null
}

/**
 * Join credential for one call. Never store or log it.
 *
 * @internal
 */
export interface CallCredentials {
  url: string
  token: string
}

const RING_TIMEOUT_MS = 30_000
/** The callee waits a little longer, so the caller's cancel normally arrives first. */
const INCOMING_TIMEOUT_MS = 40_000
const REQUEST_TIMEOUT_MS = 10_000
const DISCO_TIMEOUT_MS = 5_000
const CALL_ID = /^[A-Za-z0-9_-]{16,64}$/
/** TLS, except for a media server on the user's own machine. */
const MEDIA_URL = /^(wss:\/\/|ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$))/

const IDLE: CallSnapshot = { available: false, call: null, lastEnd: null }

/**
 * Remove join tokens from a serialized stanza before it reaches the XMPP console.
 *
 * @internal
 */
export function redactCallCredentials(serialized: string): string {
  if (!serialized.includes(NS_CALL_CREDENTIALS)) return serialized
  return serialized.replace(/(<token\b[^>]*>)[^<]*/g, '$1[redacted]')
}

function stanzaError(type: string, condition: string): Element {
  return xml('error', { type }, xml(condition, { xmlns: NS_XMPP_STANZAS }))
}

/**
 * One-to-one call signaling for the internal LiveKit pilot.
 *
 * Rings the other party with private IQs between two full JIDs and asks the
 * server's token issuer for this client's own join credential. IQs are never
 * archived, carbon-copied, stored offline or pushed. Media is the host's job:
 * it watches {@link subscribe}, requests credentials once a call is
 * `connecting`, and reports back with {@link markActive} or {@link fail}.
 *
 * Off until {@link enable} finds that the server issues tokens to this account.
 *
 * @category Modules
 * @internal
 */
export class Calls extends BaseModule {
  private snapshot: CallSnapshot = IDLE
  private listeners = new Set<() => void>()
  /** Full JID of the one session this call belongs to. */
  private remote: string | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private enableRevision = 0

  /** Current state. The object changes only when the state does. */
  getSnapshot = (): CallSnapshot => this.snapshot

  /** Watch for state changes. Returns the unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Turn calling on for this session if the server issues tokens to this account.
   *
   * @returns whether calling is available
   */
  async enable(): Promise<boolean> {
    // A new session starts unavailable, so a resumed one has nothing to ask again.
    if (this.snapshot.available) return true
    const revision = ++this.enableRevision
    const { isConnectionCurrent } = this.captureQuery()
    const jid = this.deps.getCurrentJid()
    if (!jid) return false
    const supported = await this.supports(getBareJid(jid), NS_CALL_CREDENTIALS, FRESH_SESSION_IQ_TIMEOUT_MS)
    if (revision !== this.enableRevision || !isConnectionCurrent()) return false
    if (supported) {
      this.update({ available: true })
      this.deps.announceCapsChange?.()
    }
    return supported
  }

  /** Runtime disco features, advertised only while calling is on. @internal */
  getDiscoFeatures(): string[] {
    return this.snapshot.available ? [NS_CALLS] : []
  }

  /** Ring a contact. The outcome is reported through the snapshot. */
  async start(peer: string, media: CallMedia): Promise<void> {
    if (!this.snapshot.available || this.snapshot.call) return
    const call: Call = { id: generateUUID(), peer: getBareJid(peer), direction: 'outgoing', media, phase: 'ringing' }
    this.update({ call, lastEnd: null })

    const target = await this.findTarget(call.peer)
    if (!this.isCurrent(call.id)) return
    if (!target) return this.finish('unavailable')

    this.remote = target
    this.timer = setTimeout(() => {
      void this.send('cancel', call.id, target).catch(() => {})
      this.finish('no-answer')
    }, RING_TIMEOUT_MS)
    try {
      await this.send('invite', call.id, target, { media })
    } catch (error) {
      // An accept proves that the invite arrived, whatever became of its acknowledgment.
      if (!this.isCurrent(call.id, 'ringing')) return
      const busy = (error as { condition?: string }).condition === 'resource-constraint'
      // The invite may have arrived even though its acknowledgment did not.
      if (!busy) void this.send('cancel', call.id, target).catch(() => {})
      this.finish(busy ? 'busy' : 'unavailable')
    }
  }

  /** Accept the ringing incoming call. */
  async accept(): Promise<void> {
    const call = this.snapshot.call
    if (!call || !this.remote || call.direction !== 'incoming' || call.phase !== 'ringing') return
    this.clearTimer()
    this.update({ call: { ...call, phase: 'connecting' } })
    try {
      await this.send('accept', call.id, this.remote)
    } catch {
      // The caller is gone or out of reach. Once media runs, the accept did arrive.
      if (this.isCurrent(call.id, 'connecting')) await this.stop('end', 'connection-lost')
    }
  }

  /** Decline the ringing incoming call. */
  async decline(): Promise<void> {
    const call = this.snapshot.call
    if (call?.direction !== 'incoming' || call.phase !== 'ringing') return
    await this.stop('decline', 'ended')
  }

  /** End the call in any phase. Local state ends at once, without waiting for the peer. */
  async hangUp(): Promise<void> {
    const call = this.snapshot.call
    if (!call) return
    const cancelling = call.direction === 'outgoing' && call.phase === 'ringing'
    await this.stop(cancelling ? 'cancel' : 'end', 'ended')
  }

  /** Ask the server for this client's own join credential. Only for an accepted call. */
  async requestCredentials(): Promise<CallCredentials> {
    const call = this.snapshot.call
    const jid = this.deps.getCurrentJid()
    if (!call || call.phase === 'ringing' || !jid) throw new Error('No accepted call')
    const result = await this.deps.sendIQ(
      xml('iq', { type: 'set', to: getBareJid(jid), id: generateUUID() },
        xml('request', { xmlns: NS_CALL_CREDENTIALS, id: call.id, with: call.peer, media: call.media })),
      REQUEST_TIMEOUT_MS,
    )
    if (!this.isCurrent(call.id)) throw new Error('Call ended')
    const credentials = result.getChild('credentials', NS_CALL_CREDENTIALS)
    const url = credentials?.attrs.url
    const token = credentials?.getChildText('token')
    if (credentials?.attrs.id !== call.id || !token || typeof url !== 'string' || !MEDIA_URL.test(url)) {
      throw new Error('Invalid call credentials')
    }
    return { url, token }
  }

  /** The host joined the media room. */
  markActive(id: string): void {
    const call = this.snapshot.call
    if (call?.id === id && call.phase === 'connecting') this.update({ call: { ...call, phase: 'active' } })
  }

  /** The host could not start the media, or lost it for good. */
  async fail(id: string, reason: 'failed' | 'connection-lost' = 'failed'): Promise<void> {
    if (this.isCurrent(id)) await this.stop('end', reason)
  }

  /** The XMPP session this call belonged to is gone. @internal */
  sessionLost(): void {
    this.enableRevision++
    if (this.snapshot.call) this.finish('connection-lost')
    // The next session may belong to another account.
    else if (this.snapshot.lastEnd) this.update({ lastEnd: null })
    // No announcement: the next session computes its features afresh.
    if (this.snapshot.available) this.update({ available: false })
  }

  /**
   * Answer an incoming call IQ.
   *
   * @returns true to acknowledge, or an error element to refuse. Strangers and
   *          blocked contacts get the answer of a client that does not know calls,
   *          so they learn nothing.
   * @internal
   */
  handleRequest(stanza: Element): true | Element {
    const from = stanza.attrs.from
    const element = stanza.getChild('call', NS_CALLS)
    if (!element || typeof from !== 'string') return stanzaError('cancel', 'service-unavailable')
    const { id, action, media } = element.attrs
    const peer = getBareJid(from)
    // The other side of a live call can always end it, even once it may no longer start one.
    const live = this.remote === from && this.isCurrent(id)
    if (!live && (!this.snapshot.available || !this.mayCall(peer) || from === peer)) return stanzaError('cancel', 'service-unavailable')

    if (action === 'invite') {
      if (!CALL_ID.test(id ?? '') || (media !== 'audio' && media !== 'video')) return stanzaError('modify', 'bad-request')
      if (this.snapshot.call) return stanzaError('wait', 'resource-constraint')
      this.remote = from
      this.timer = setTimeout(() => this.finish('missed'), INCOMING_TIMEOUT_MS)
      this.update({ call: { id, peer, direction: 'incoming', media, phase: 'ringing' }, lastEnd: null })
      return true
    }

    // Everything else must belong to the live call and its one session.
    const call = this.snapshot.call
    if (!call || !live) return stanzaError('cancel', 'item-not-found')
    const ringing = call.phase === 'ringing'
    if (action === 'accept' && call.direction === 'outgoing' && ringing) {
      this.clearTimer()
      this.update({ call: { ...call, phase: 'connecting' } })
    } else if (action === 'decline' && call.direction === 'outgoing' && ringing) {
      this.finish('declined')
    } else if (action === 'cancel' && call.direction === 'incoming') {
      this.finish(ringing ? 'missed' : 'ended')
    } else if (action === 'end') {
      // Nobody declined: the ringing side signed out, or could not answer.
      this.finish(call.direction === 'outgoing' && ringing ? 'unavailable' : 'ended')
    } else {
      return stanzaError('wait', 'unexpected-request')
    }
    return true
  }

  /** Whether this contact may ring us and be rung: same server, mutual presence, not blocked. */
  private mayCall(peer: string): boolean {
    const stores = this.deps.stores
    const jid = this.deps.getCurrentJid()
    // The issuer serves one domain; a call with anyone else could ring but never connect.
    if (!jid || getDomain(jid).toLowerCase() !== getDomain(peer).toLowerCase()) return false
    return stores?.roster.getContact(peer)?.subscription === 'both' && !stores.blocking.isBlocked(peer)
  }

  /** The one online session of this contact that can take calls; null for none or several. */
  private async findTarget(peer: string): Promise<string | null> {
    if (!this.mayCall(peer)) return null
    const resources = [...(this.deps.stores?.roster.getContact(peer)?.resources?.keys() ?? [])].filter(Boolean)
    const capable = await Promise.all(resources.map(async (resource) => {
      const jid = `${peer}/${resource}`
      return (await this.supports(jid, NS_CALLS)) ? jid : null
    }))
    const targets = capable.filter((jid): jid is string => jid !== null)
    return targets.length === 1 ? targets[0] : null
  }

  private async supports(jid: string, feature: string, timeoutMs = DISCO_TIMEOUT_MS): Promise<boolean> {
    try {
      const result = await this.deps.sendIQ(
        xml('iq', { type: 'get', to: jid, id: generateUUID() }, xml('query', { xmlns: NS_DISCO_INFO })),
        timeoutMs,
      )
      return result.getChild('query', NS_DISCO_INFO)?.getChildren('feature').some((f: Element) => f.attrs.var === feature) ?? false
    } catch {
      return false
    }
  }

  private send(action: string, id: string, to: string, attrs: Record<string, string> = {}): Promise<Element> {
    return this.deps.sendIQ(
      xml('iq', { type: 'set', to, id: generateUUID() }, xml('call', { xmlns: NS_CALLS, id, action, ...attrs })),
      REQUEST_TIMEOUT_MS,
    )
  }

  private async stop(action: string, reason: CallEndReason): Promise<void> {
    const call = this.snapshot.call
    const remote = this.remote
    if (!call) return
    this.finish(reason)
    if (remote) await this.send(action, call.id, remote).catch(() => {})
  }

  private finish(reason: CallEndReason): void {
    const call = this.snapshot.call
    this.clearTimer()
    this.remote = null
    if (call) this.update({ call: null, lastEnd: { call, reason } })
  }

  private isCurrent(id: string, phase?: CallPhase): boolean {
    const call = this.snapshot.call
    return call?.id === id && (!phase || call.phase === phase)
  }

  private clearTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private update(change: Partial<CallSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change }
    for (const listener of [...this.listeners]) listener()
  }
}
