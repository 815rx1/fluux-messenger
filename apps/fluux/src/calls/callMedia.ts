import type { Call } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import type { LocalTrack, LocalVideoTrack, Room } from 'livekit-client'
import { IDLE_CALL_MEDIA, useCallMediaStore } from './callMediaStore'

/** How long to wait for the other party to join, or to come back. */
const JOIN_TIMEOUT_MS = 30_000
const RETURN_TIMEOUT_MS = 15_000

interface Session {
  id: string
  room: Room | null
  audio: HTMLMediaElement[]
  microphoneOpen?: boolean
  camera?: LocalTrack
  switchingCamera?: boolean
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Runs the LiveKit side of the signed-in session's call.
 *
 * Lives outside the chat view, so switching chats never touches a call. Nothing
 * is captured before the call is accepted, and every track stops as soon as the
 * SDK reports that the call is over.
 */
export class CallMediaController {
  private session: Session | null = null
  private detach: () => void

  constructor(private readonly client: XMPPClient) {
    this.detach = client.calls.subscribe(() => this.follow())
    window.addEventListener('pagehide', this.onPageHide)
    this.follow()
  }

  destroy(): void {
    this.detach()
    window.removeEventListener('pagehide', this.onPageHide)
    void this.client.calls.hangUp()
    this.stop()
  }

  async toggleMute(): Promise<void> {
    const session = this.session
    if (!session?.room) return
    const muted = !useCallMediaStore.getState().muted
    // LiveKit can lose a mute from before the microphone is open; start() applies it.
    if (!session.microphoneOpen) return useCallMediaStore.setState({ muted })
    try {
      await session.room.localParticipant.setMicrophoneEnabled(!muted)
      if (this.session === session) useCallMediaStore.setState({ muted })
    } catch {
      if (this.session === session) useCallMediaStore.setState({ deviceError: { device: 'microphone' } })
    }
  }

  /** The camera is asked for only here, on the user's own click. */
  async toggleCamera(): Promise<void> {
    const session = this.session
    if (!session?.room || session.switchingCamera) return
    const { localParticipant } = session.room
    const cameraOn = !useCallMediaStore.getState().cameraOn
    session.switchingCamera = true
    try {
      if (session.camera) await localParticipant.setCameraEnabled(cameraOn)
      else await this.openCamera(session, localParticipant)
      if (this.session !== session) return
      useCallMediaStore.setState({ cameraOn, localVideo: cameraOn ? session.camera as LocalVideoTrack : null })
    } catch {
      if (this.session === session) useCallMediaStore.setState({ deviceError: { device: 'camera' } })
    } finally {
      session.switchingCamera = false
    }
  }

  /**
   * Opens and publishes in two steps. In one step, LiveKit would leave a camera
   * that opens after the call has ended running for another 15 seconds.
   */
  private async openCamera(session: Session, localParticipant: Room['localParticipant']): Promise<void> {
    const [track] = await localParticipant.createTracks({ video: true })
    if (this.session !== session) return track.stop()
    session.camera = track
    try {
      await localParticipant.publishTrack(track)
    } catch (error) {
      track.stop()
      session.camera = undefined
      throw error
    }
  }

  private onPageHide = (): void => {
    void this.client.calls.hangUp()
    this.stop()
  }

  private follow(): void {
    const call = this.client.calls.getSnapshot().call
    if (this.session && this.session.id !== call?.id) this.stop()
    if (call?.phase === 'connecting' && !this.session) void this.start(call)
  }

  private async start(call: Call): Promise<void> {
    const session: Session = { id: call.id, room: null, audio: [] }
    this.session = session
    useCallMediaStore.setState(IDLE_CALL_MEDIA)
    const isCurrent = () => this.session === session
    const lose = () => { if (isCurrent()) void this.client.calls.fail(call.id, 'connection-lost') }
    const waitForPeer = (ms: number, giveUp: () => void) => {
      clearTimeout(session.timer)
      session.timer = setTimeout(giveUp, ms)
    }

    try {
      const { LogLevel, Room, RoomEvent, setLogLevel } = await import('livekit-client')
      // Its connection logs can hold the join URL, and with it the token.
      setLogLevel(LogLevel.error)
      const credentials = await this.client.calls.requestCredentials()
      if (!isCurrent()) return

      // LiveKit would also leave on beforeunload, which a file download fires too.
      const room = new Room({ disconnectOnPageLeave: false })
      session.room = room
      const peerJoined = () => {
        clearTimeout(session.timer)
        if (!isCurrent()) return
        useCallMediaStore.setState({ reconnecting: false })
        this.client.calls.markActive(call.id)
      }
      room
        .on(RoomEvent.ParticipantConnected, peerJoined)
        .on(RoomEvent.ParticipantDisconnected, () => {
          if (!isCurrent()) return
          useCallMediaStore.setState({ reconnecting: true })
          waitForPeer(RETURN_TIMEOUT_MS, lose)
        })
        .on(RoomEvent.Reconnecting, () => { if (isCurrent()) useCallMediaStore.setState({ reconnecting: true }) })
        .on(RoomEvent.Reconnected, () => { if (isCurrent()) useCallMediaStore.setState({ reconnecting: false }) })
        .on(RoomEvent.Disconnected, lose)
        .on(RoomEvent.TrackSubscribed, (track) => {
          if (!isCurrent()) return
          if (track.kind === 'video') useCallMediaStore.setState({ remoteVideo: track.isMuted ? null : track })
          else session.audio.push(track.attach())
        })
        .on(RoomEvent.TrackUnsubscribed, (track) => {
          track.detach()
          if (useCallMediaStore.getState().remoteVideo === track) useCallMediaStore.setState({ remoteVideo: null })
        })
        // Turning the camera off mutes the track rather than removing it. LiveKit
        // also mutes our own track when its device disappears.
        .on(RoomEvent.TrackMuted, (publication, participant) => {
          if (!isCurrent()) return
          if (publication.kind === 'video') useCallMediaStore.setState(participant.isLocal ? { cameraOn: false, localVideo: null } : { remoteVideo: null })
          else if (participant.isLocal) useCallMediaStore.setState({ muted: true })
        })
        .on(RoomEvent.TrackUnmuted, (publication, participant) => {
          if (isCurrent() && !participant.isLocal && publication.kind === 'video' && publication.track) {
            useCallMediaStore.setState({ remoteVideo: publication.track as never })
          }
        })

      await room.connect(credentials.url, credentials.token)
      if (!isCurrent()) return void room.disconnect()
      if (room.remoteParticipants.size > 0) peerJoined()
      else waitForPeer(JOIN_TIMEOUT_MS, () => { if (isCurrent()) void this.client.calls.fail(call.id) })

      try {
        await room.localParticipant.setMicrophoneEnabled(true)
      } catch (error) {
        if (isCurrent()) useCallMediaStore.setState({ deviceError: { device: 'microphone' } })
        throw error
      }
      // The call may have ended while the browser was asking for the microphone.
      if (!isCurrent()) return void room.disconnect()
      session.microphoneOpen = true
      if (useCallMediaStore.getState().muted) await room.localParticipant.setMicrophoneEnabled(false)
    } catch (error) {
      if (!isCurrent()) return
      console.warn('[Calls] Could not start the call:', error instanceof Error ? error.message : 'unknown')
      void this.client.calls.fail(call.id)
    }
  }

  private stop(): void {
    const session = this.session
    if (!session) return
    this.session = null
    clearTimeout(session.timer)
    for (const element of session.audio) element.srcObject = null
    // Stops the local tracks, so the browser's recording indicator goes off.
    session.camera?.stop()
    void session.room?.disconnect()
    const { deviceError } = useCallMediaStore.getState()
    useCallMediaStore.setState({ ...IDLE_CALL_MEDIA, deviceError })
  }
}
