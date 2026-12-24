import { create } from 'zustand'
import type { LocalVideoTrack, RemoteTrack } from 'livekit-client'

export interface CallMediaState {
  muted: boolean
  cameraOn: boolean
  reconnecting: boolean
  localVideo: LocalVideoTrack | null
  remoteVideo: RemoteTrack | null
  /** Set when a device could not be used. A new object each time. */
  deviceError: { device: 'microphone' | 'camera' } | null
}

export const IDLE_CALL_MEDIA: CallMediaState = {
  muted: false, cameraOn: false, reconnecting: false, localVideo: null, remoteVideo: null, deviceError: null,
}

export const useCallMediaStore = create<CallMediaState>(() => IDLE_CALL_MEDIA)
