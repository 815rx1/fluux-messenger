import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Call, CallSnapshot } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'

const lk = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void
  class Room {
    static last: Room
    static peers = 0
    static refuseMicrophone = false
    static allowed: Promise<void> = Promise.resolve()
    static opened: Promise<void> = Promise.resolve()
    static joined: Promise<void> = Promise.resolve()
    static camera = { stop: vi.fn() }
    handlers = new Map<string, Handler>()
    remoteParticipants = { size: Room.peers }
    localParticipant = { setMicrophoneEnabled: vi.fn(async () => { await Room.allowed; if (Room.refuseMicrophone) throw new Error('denied') }), setCameraEnabled: vi.fn(async () => {}),
      createTracks: vi.fn(async () => { await Room.opened; return [Room.camera] }), publishTrack: vi.fn(async () => {}) }
    connect = vi.fn(() => Room.joined)
    disconnect = vi.fn(async () => {})
    constructor(readonly options: unknown) { Room.last = this }
    on(event: string, handler: Handler) { this.handlers.set(event, handler); return this }
    fire(event: string, ...args: unknown[]) { this.handlers.get(event)?.(...args) }
  }
  return { Room, setLogLevel: vi.fn() }
})
vi.mock('livekit-client', () => ({
  Room: lk.Room, setLogLevel: lk.setLogLevel, LogLevel: { error: 4 },
  RoomEvent: new Proxy({}, { get: (_, key) => key }),
}))

import { CallMediaController } from './callMedia'
import { IDLE_CALL_MEDIA, useCallMediaStore } from './callMediaStore'

const CALL: Call = { id: 'call-1', peer: 'bob@example.com', direction: 'outgoing', media: 'video', phase: 'ringing' }

function setup() {
  let snapshot: CallSnapshot = { available: true, call: null, lastEnd: null }
  let listener = () => {}
  const calls = {
    subscribe: (l: () => void) => { listener = l; return vi.fn() },
    getSnapshot: () => snapshot,
    requestCredentials: vi.fn(async () => ({ url: 'wss://media', token: 'secret' })),
    markActive: vi.fn(),
    fail: vi.fn(async () => { show(null) }),
    hangUp: vi.fn(async () => { show(null) }),
  }
  const show = (call: Call | null) => { snapshot = { ...snapshot, call }; listener() }
  const controller = new CallMediaController({ calls } as unknown as XMPPClient)
  return { calls, show, controller }
}
const connected = async (show: (call: Call | null) => void) => {
  show({ ...CALL, phase: 'connecting' })
  await vi.waitFor(() => expect(lk.Room.last?.localParticipant.setMicrophoneEnabled).toHaveBeenCalled())
  return lk.Room.last
}

describe('CallMediaController', () => {
  beforeEach(() => {
    lk.Room.last = undefined as never
    lk.Room.peers = 0
    lk.Room.refuseMicrophone = false
    lk.Room.allowed = Promise.resolve()
    lk.Room.joined = Promise.resolve()
    lk.Room.opened = Promise.resolve()
    lk.Room.camera.stop.mockClear()
    useCallMediaStore.setState(IDLE_CALL_MEDIA)
  })

  it('touches neither the server nor a device while ringing', async () => {
    const { calls, show } = setup()
    show(CALL)
    // start() loads LiveKit first: without this wait the checks run before it could do anything.
    await vi.dynamicImportSettled()
    expect(calls.requestCredentials).not.toHaveBeenCalled()
    expect(lk.Room.last).toBeUndefined()
  })

  it('opens the microphone but never the camera, and is active once the peer joins', async () => {
    const { calls, show } = setup()
    const room = await connected(show)
    // LiveKit logs at info by default; its connection logs may hold the join URL.
    expect(lk.setLogLevel).toHaveBeenCalledWith(4)
    expect(room.connect).toHaveBeenCalledWith('wss://media', 'secret')
    expect(room.localParticipant.createTracks).not.toHaveBeenCalled()
    expect(calls.markActive).not.toHaveBeenCalled()
    room.fire('ParticipantConnected')
    expect(calls.markActive).toHaveBeenCalledWith('call-1')
  })

  it('is active at once when the peer is already there', async () => {
    lk.Room.peers = 1
    const { calls, show } = setup()
    await connected(show)
    expect(calls.markActive).toHaveBeenCalledWith('call-1')
  })

  it('never joins when the call ends while credentials are on their way', async () => {
    const { calls, show } = setup()
    let deliver = (_: { url: string; token: string }) => {}
    calls.requestCredentials.mockReturnValue(new Promise((resolve) => { deliver = resolve }))
    show({ ...CALL, phase: 'connecting' })
    await vi.waitFor(() => expect(calls.requestCredentials).toHaveBeenCalled())
    show(null)
    deliver({ url: 'wss://media', token: 'secret' })
    await Promise.resolve()
    expect(lk.Room.last).toBeUndefined()
  })

  it('never opens the microphone when the call ends while it joins', async () => {
    const { show } = setup()
    let join = () => {}
    lk.Room.joined = new Promise((resolve) => { join = resolve })
    show({ ...CALL, phase: 'connecting' })
    await vi.waitFor(() => expect(lk.Room.last?.connect).toHaveBeenCalled())
    show(null)
    join()
    await new Promise((resolve) => setTimeout(resolve))
    expect(lk.Room.last.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled()
  })

  it('mutes the microphone itself and turns the camera on and off', async () => {
    const { show, controller } = setup()
    const { localParticipant } = await connected(show)
    await new Promise((resolve) => setTimeout(resolve)) // The microphone is open now.
    for (const muted of [true, false]) {
      await controller.toggleMute()
      expect(localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(!muted)
      expect(useCallMediaStore.getState().muted).toBe(muted)
    }
    for (const cameraOn of [true, false, true]) {
      await controller.toggleCamera()
      expect(useCallMediaStore.getState()).toMatchObject({ cameraOn, localVideo: cameraOn ? lk.Room.camera : null })
    }
    // Opened and published once, then only switched.
    expect(localParticipant.createTracks.mock.calls).toEqual([[{ video: true }]])
    expect(localParticipant.publishTrack.mock.calls).toEqual([[lk.Room.camera]])
    expect(localParticipant.setCameraEnabled.mock.calls).toEqual([[false], [true]])
  })

  it('releases the camera at once when the call ends, even while it is still opening', async () => {
    const { show, controller } = setup()
    const { localParticipant } = await connected(show)
    let open = () => {}
    lk.Room.opened = new Promise((resolve) => { open = resolve })
    const turningOn = controller.toggleCamera()
    await controller.toggleCamera() // A second click must not open it twice.
    show(null)
    open()
    await turningOn
    expect(localParticipant.createTracks).toHaveBeenCalledTimes(1)
    expect(localParticipant.publishTrack).not.toHaveBeenCalled()
    expect(lk.Room.camera.stop).toHaveBeenCalled()
    expect(useCallMediaStore.getState()).toEqual(IDLE_CALL_MEDIA)

    lk.Room.camera.stop.mockClear()
    lk.Room.last = undefined as never
    await connected(show)
    await controller.toggleCamera()
    show(null)
    expect(lk.Room.camera.stop).toHaveBeenCalled()
  })

  it('stays muted when the microphone opens after the user muted it', async () => {
    let allow = () => {}
    lk.Room.allowed = new Promise((resolve) => { allow = resolve })
    const { show, controller } = setup()
    const { localParticipant } = await connected(show)
    await controller.toggleMute()
    expect(useCallMediaStore.getState().muted).toBe(true)
    expect(localParticipant.setMicrophoneEnabled.mock.calls).toEqual([[true]])
    allow()
    await vi.waitFor(() => expect(localParticipant.setMicrophoneEnabled.mock.calls).toEqual([[true], [false]]))
    expect(useCallMediaStore.getState().muted).toBe(true)
  })

  it('shows what really happens to its own devices', async () => {
    const { show, controller } = setup()
    const room = await connected(show)
    await new Promise((resolve) => setTimeout(resolve)) // The microphone is open now.
    await controller.toggleCamera()
    const video = { kind: 'video', track: {} }
    useCallMediaStore.setState({ remoteVideo: video.track as never })
    // LiveKit mutes a track whose device was unplugged.
    room.fire('TrackMuted', { kind: 'audio' }, { isLocal: true })
    room.fire('TrackMuted', { kind: 'video' }, { isLocal: true })
    expect(useCallMediaStore.getState()).toMatchObject({ muted: true, cameraOn: false, localVideo: null, remoteVideo: video.track })
    room.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(new Error('gone'))
    await controller.toggleMute()
    expect(useCallMediaStore.getState()).toMatchObject({ muted: true, deviceError: { device: 'microphone' } })
    // The peer's camera hides and comes back; its microphone changes nothing here.
    room.fire('TrackMuted', video, { isLocal: false })
    expect(useCallMediaStore.getState().remoteVideo).toBeNull()
    room.fire('TrackUnmuted', video, { isLocal: false })
    expect(useCallMediaStore.getState().remoteVideo).toBe(video.track)
    room.fire('TrackMuted', { kind: 'audio' }, { isLocal: false })
    expect(useCallMediaStore.getState().remoteVideo).toBe(video.track)
  })

  it('plays and shows the peer, and lets go of both at the end', async () => {
    const { show } = setup()
    const room = await connected(show)
    const element = { srcObject: 'stream' as unknown }
    const video = { kind: 'video' }
    room.fire('TrackSubscribed', { kind: 'audio', attach: () => element })
    room.fire('TrackSubscribed', video)
    expect(useCallMediaStore.getState().remoteVideo).toBe(video)
    // After a full reconnect LiveKit also hands out a camera that is switched off.
    room.fire('TrackSubscribed', { kind: 'video', isMuted: true })
    expect(useCallMediaStore.getState().remoteVideo).toBeNull()
    expect(element.srcObject).toBe('stream')
    show(null)
    expect(useCallMediaStore.getState().remoteVideo).toBeNull()
    expect(element.srcObject).toBeNull()
  })

  it('ends the call when the media server is gone, or the peer never joins', async () => {
    const lost = setup()
    const room = await connected(lost.show)
    room.fire('Disconnected')
    expect(lost.calls.fail).toHaveBeenCalledWith('call-1', 'connection-lost')
    vi.useFakeTimers()
    try {
      lk.Room.last = undefined as never
      const alone = setup()
      await connected(alone.show)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(alone.calls.fail).toHaveBeenCalledWith('call-1')
    } finally { vi.useRealTimers() }
  })

  it('hangs up and leaves the room when the signed-in session goes away', async () => {
    const { calls, show, controller } = setup()
    const room = await connected(show)
    controller.destroy()
    expect(calls.hangUp).toHaveBeenCalled()
    expect(room.disconnect).toHaveBeenCalled()
  })

  it('leaves the room when the call ends', async () => {
    const { show } = setup()
    const room = await connected(show)
    useCallMediaStore.setState({ muted: true })
    show(null)
    expect(room.disconnect).toHaveBeenCalled()
    expect(useCallMediaStore.getState()).toEqual(IDLE_CALL_MEDIA)
  })

  it('ends the call and says why when the microphone cannot be used', async () => {
    const { calls, show } = setup()
    lk.Room.refuseMicrophone = true
    show({ ...CALL, phase: 'connecting' })
    await vi.waitFor(() => expect(calls.fail).toHaveBeenCalledWith('call-1'))
    expect(useCallMediaStore.getState().deviceError?.device).toBe('microphone')
  })

  it('keeps the call when the camera cannot be used', async () => {
    const { calls, show, controller } = setup()
    const room = await connected(show)
    room.localParticipant.createTracks.mockRejectedValueOnce(new Error('denied'))
    await controller.toggleCamera()
    expect(useCallMediaStore.getState()).toMatchObject({ cameraOn: false, deviceError: { device: 'camera' } })
    room.localParticipant.publishTrack.mockRejectedValueOnce(new Error('refused'))
    await controller.toggleCamera()
    expect(lk.Room.camera.stop).toHaveBeenCalled()
    await controller.toggleCamera()
    expect(useCallMediaStore.getState().cameraOn).toBe(true)
    expect(calls.fail).not.toHaveBeenCalled()
  })

  it('gives a vanished peer time to return, then ends the call', async () => {
    const { calls, show } = setup()
    const room = await connected(show)
    vi.useFakeTimers()
    try {
      room.fire('ParticipantDisconnected')
      expect(useCallMediaStore.getState().reconnecting).toBe(true)
      room.fire('ParticipantConnected')
      expect(useCallMediaStore.getState().reconnecting).toBe(false)
      vi.advanceTimersByTime(60_000)
      expect(calls.fail).not.toHaveBeenCalled()
      room.fire('ParticipantDisconnected')
      vi.advanceTimersByTime(15_000)
      expect(calls.fail).toHaveBeenCalledWith('call-1', 'connection-lost')
    } finally { vi.useRealTimers() }
  })

  it('hangs up when the page goes away, not when it only might', async () => {
    const { calls, show } = setup()
    const room = await connected(show)
    expect(room.options).toEqual({ disconnectOnPageLeave: false })
    window.dispatchEvent(new Event('pagehide'))
    expect(calls.hangUp).toHaveBeenCalled()
    expect(room.disconnect).toHaveBeenCalled()
  })
})
