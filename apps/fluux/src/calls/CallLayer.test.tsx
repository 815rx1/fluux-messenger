import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Call, CallSnapshot } from '@fluux/sdk'

const h = vi.hoisted(() => ({
  state: { available: true, call: null, lastEnd: null } as unknown as CallSnapshot,
  actions: { startCall: vi.fn(), acceptCall: vi.fn(), declineCall: vi.fn(), hangUp: vi.fn() },
  enable: vi.fn(async () => true),
  takeBack: vi.fn(),
  closeToTray: () => {},
  controller: { destroy: vi.fn(), toggleMute: vi.fn(), toggleCamera: vi.fn() },
  contact: { jid: 'bob@example.com', name: 'Bob', subscription: 'both', presence: 'online' },
  blocked: new Set<string>(),
  ownJid: 'alice@example.com/web',
  presence: 'online',
}))
vi.mock('@fluux/sdk', () => ({
  getDomain: (jid: string) => jid.split('/')[0].split('@').pop(),
  useCalls: () => ({ ...h.state, ...h.actions }),
  usePresence: () => ({ presenceStatus: h.presence }),
  useXMPPContext: () => ({ client: CLIENT }),
}))
vi.mock('@fluux/sdk/react', () => ({
  useConnectionStatus: () => ({ status: 'online' }),
  useRosterStore: (select: (s: unknown) => unknown) => select({ contacts: new Map([['bob@example.com', h.contact]]) }),
  useConnectionStore: (select: (s: unknown) => unknown) => select({ jid: h.ownJid }),
  useBlockingStore: (select: (s: unknown) => unknown) => select({ blockedJids: h.blocked }),
}))
vi.mock('./callMedia', () => ({ CallMediaController: vi.fn(function () { return h.controller }) }))
vi.mock('./useRingtone', () => ({ useRingtone: vi.fn() }))
vi.mock('./windowsCalls', () => ({
  alertIncomingCall: vi.fn(() => h.takeBack),
  onClosedToTray: (callback: () => void) => { h.closeToTray = callback; return () => {} },
}))
vi.mock('@/components/Avatar', () => ({ Avatar: () => null }))
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { name?: string }) => (options?.name ? `${key}:${options.name}` : key)
  return { useTranslation: () => ({ t }) }
})
const CLIENT = { calls: { enable: h.enable } }

import { hasOpenKeyboardOverlay } from '@/hooks/useCloseOnEscape'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { CallButtons } from './CallButtons'
import { CallLayer } from './CallLayer'
import { IDLE_CALL_MEDIA, useCallMediaStore } from './callMediaStore'
import { useRingtone } from './useRingtone'
import { alertIncomingCall } from './windowsCalls'

const call = (over: Partial<Call> = {}): Call => ({ id: 'c1', peer: 'bob@example.com', direction: 'incoming', media: 'audio', phase: 'ringing', ...over })
const show = (change: Partial<CallSnapshot>) => { h.state = { available: true, call: null, lastEnd: null, ...change } }
const messages = () => useToastStore.getState().toasts.map((x) => x.message)
const buttons = () => screen.queryAllByRole('button').map((b) => b.getAttribute('aria-label'))

beforeEach(() => {
  vi.clearAllMocks()
  show({})
  h.contact.name = 'Bob'
  h.contact.presence = 'online'
  h.contact.subscription = 'both'
  h.blocked.clear()
  h.ownJid = 'alice@example.com/web'
  h.presence = 'online'
  useSettingsStore.setState({ soundEnabled: true })
  useToastStore.setState({ toasts: [] })
  useCallMediaStore.setState(IDLE_CALL_MEDIA)
})

describe('CallLayer', () => {
  it('turns calling on for the session and shows nothing without a call', () => {
    render(<CallLayer />)
    expect(h.enable).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('call-panel')).toBeNull()
  })

  it('offers accept and decline for an incoming call', () => {
    show({ call: call() })
    render(<CallLayer />)
    expect(screen.getByRole('region', { name: 'Bob' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('Bobcalls.incomingVoice')
    expect(buttons()).toEqual(['calls.decline', 'calls.accept'])
    fireEvent.click(screen.getByLabelText('calls.accept'))
    fireEvent.click(screen.getByLabelText('calls.decline'))
    expect(h.actions.acceptCall).toHaveBeenCalledTimes(1)
    // Accept disappears next; keyboard focus must not fall back to the page.
    expect(document.activeElement).toBe(screen.getByTestId('call-panel'))
    expect(h.actions.declineCall).toHaveBeenCalledTimes(1)
  })

  it('offers only hang up until connected, and the camera only in a video call', () => {
    show({ call: call({ direction: 'outgoing' }) })
    const { rerender } = render(<CallLayer />)
    expect(buttons()).toEqual(['calls.hangUp'])
    show({ call: call({ phase: 'active' }) })
    rerender(<CallLayer />)
    expect(buttons()).toEqual(['calls.mute', 'calls.hangUp'])
    show({ call: call({ phase: 'active', media: 'video' }) })
    rerender(<CallLayer />)
    expect(buttons()).toEqual(['calls.mute', 'calls.cameraOn', 'calls.hangUp'])
    expect(screen.getByRole('status').textContent).toBe('calls.video')
  })

  it('connects its buttons to the call, and lets go of the media on sign-out', () => {
    show({ call: call({ phase: 'active', media: 'video' }) })
    const { unmount } = render(<CallLayer />)
    fireEvent.click(screen.getByLabelText('calls.mute'))
    expect(h.controller.toggleMute).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByLabelText('calls.cameraOn'))
    expect(h.controller.toggleCamera).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByLabelText('calls.hangUp'))
    expect(h.actions.hangUp).toHaveBeenCalledTimes(1)
    unmount()
    expect(h.controller.destroy).toHaveBeenCalledTimes(1)
  })

  it('says in every phase that the call is not end-to-end encrypted', () => {
    const { rerender } = render(<CallLayer />)
    for (const phase of ['ringing', 'connecting', 'active'] as const) {
      show({ call: call({ phase }) })
      rerender(<CallLayer />)
      expect(screen.getByText('calls.notE2ee')).toBeTruthy()
    }
  })

  it('sits above other views without switching off their shortcuts', () => {
    show({ call: call() })
    const { container } = render(<CallLayer />)
    // Outside the app's own tree, or an open picture would cover it.
    expect(container.contains(screen.getByTestId('call-panel'))).toBe(false)
    expect(hasOpenKeyboardOverlay()).toBe(false)
  })

  it('rings only while the call rings', () => {
    show({ call: call() })
    const { rerender } = render(<CallLayer />)
    expect(useRingtone).toHaveBeenLastCalledWith('incoming')
    show({ call: call({ phase: 'connecting' }) })
    rerender(<CallLayer />)
    expect(useRingtone).toHaveBeenLastCalledWith(null)
  })

  it('shows a call without ringing in Do Not Disturb or with sounds off', () => {
    const ring = () => { render(<CallLayer />).unmount(); return vi.mocked(useRingtone).mock.lastCall }
    show({ call: call() })
    h.presence = 'dnd'
    expect(ring()).toEqual([null])
    // The user's own call still gives a ringback tone.
    show({ call: call({ direction: 'outgoing' }) })
    expect(ring()).toEqual(['outgoing'])
    h.presence = 'online'
    useSettingsStore.setState({ soundEnabled: false })
    expect(ring()).toEqual([null])
  })

  it('asks for attention while the call rings, but not in Do Not Disturb', () => {
    show({ call: call() })
    const { rerender } = render(<CallLayer />)
    expect(alertIncomingCall).toHaveBeenCalledWith('bob@example.com', 'Bob', 'calls.incomingVoice')
    show({ call: call({ phase: 'connecting' }) })
    rerender(<CallLayer />)
    expect(h.takeBack).toHaveBeenCalledTimes(1)
    h.presence = 'dnd'
    show({ call: call() })
    rerender(<CallLayer />)
    expect(alertIncomingCall).toHaveBeenCalledTimes(1)
  })

  it('ends the call when the window is closed to the tray', () => {
    show({ call: call({ phase: 'active' }) })
    render(<CallLayer />)
    h.closeToTray()
    expect(h.actions.hangUp).toHaveBeenCalledTimes(1)
  })

  it('ends the call when the contact is blocked', () => {
    show({ call: call({ phase: 'active' }) })
    const { rerender } = render(<CallLayer />)
    expect(h.actions.hangUp).not.toHaveBeenCalled()
    h.blocked.add('bob@example.com')
    rerender(<CallLayer />)
    expect(h.actions.hangUp).toHaveBeenCalledTimes(1)
  })

  it('says why a call did not happen, once, and stays quiet after a hang-up', () => {
    const { rerender } = render(<CallLayer />)
    show({ lastEnd: { call: call(), reason: 'declined' } })
    rerender(<CallLayer />)
    h.contact.name = 'Robert'
    rerender(<CallLayer />)
    expect(messages()).toEqual(['calls.declined:Bob'])
    show({ lastEnd: { call: call(), reason: 'ended' } })
    rerender(<CallLayer />)
    expect(messages()).toHaveLength(1)
  })

  it('keeps a missed call on screen until it is dismissed or the user signs out', () => {
    vi.useFakeTimers()
    const { rerender, unmount } = render(<CallLayer />)
    show({ lastEnd: { call: call(), reason: 'missed' } })
    rerender(<CallLayer />)
    vi.advanceTimersByTime(3_600_000)
    vi.useRealTimers()
    expect(messages()).toEqual(['calls.missed:Bob'])
    unmount()
    expect(messages()).toEqual([])
    // Signing in again must not repeat it.
    render(<CallLayer />)
    expect(messages()).toEqual([])
  })

  it('explains an unusable microphone instead of a generic failure', () => {
    const { rerender } = render(<CallLayer />)
    show({ lastEnd: { call: call(), reason: 'failed' } })
    act(() => { useCallMediaStore.setState({ deviceError: { device: 'microphone' } }) })
    rerender(<CallLayer />)
    expect(messages()).toEqual(['calls.micError'])
    act(() => { useCallMediaStore.setState({ deviceError: { device: 'camera' } }) })
    expect(messages()).toEqual(['calls.micError', 'avatar.cameraError'])
  })
})

describe('CallButtons', () => {
  it('starts a voice or video call', () => {
    render(<CallButtons jid="bob@example.com" />)
    fireEvent.click(screen.getByLabelText('calls.voice'))
    fireEvent.click(screen.getByLabelText('calls.video'))
    expect(h.actions.startCall.mock.calls).toEqual([['bob@example.com', 'audio'], ['bob@example.com', 'video']])
  })

  it('is absent without server support, mutual contact, on another server or for a blocked contact', () => {
    const count = () => { const view = render(<CallButtons jid="bob@example.com" />); const n = buttons().length; view.unmount(); return n }
    show({ available: false })
    expect(count()).toBe(0)
    show({})
    h.contact.subscription = 'to'
    expect(count()).toBe(0)
    h.contact.subscription = 'both'
    h.ownJid = 'alice@other.example/web'
    expect(count()).toBe(0)
    h.ownJid = 'alice@Example.COM/web'
    expect(count()).toBe(2)
    h.blocked.add('bob@example.com')
    expect(count()).toBe(0)
  })

  it('is disabled while the contact is offline or a call is running', () => {
    const disabled = () => { const view = render(<CallButtons jid="bob@example.com" />); const d = (screen.getByLabelText('calls.voice') as HTMLButtonElement).disabled; view.unmount(); return d }
    expect(disabled()).toBe(false)
    h.contact.presence = 'offline'
    expect(disabled()).toBe(true)
    h.contact.presence = 'online'
    show({ call: call() })
    expect(disabled()).toBe(true)
  })
})
