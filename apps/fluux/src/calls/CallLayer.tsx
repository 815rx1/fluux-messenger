import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Mic, MicOff, Phone, PhoneOff, Video, VideoOff } from 'lucide-react'
import { useCalls, usePresence, useXMPPContext, type CallEndReason } from '@fluux/sdk'
import { useBlockingStore, useConnectionStatus, useRosterStore } from '@fluux/sdk/react'
import { Avatar } from '@/components/Avatar'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { CallMediaController } from './callMedia'
import { useCallMediaStore, type CallMediaState } from './callMediaStore'
import { useRingtone } from './useRingtone'
import { alertIncomingCall, onClosedToTray } from './windowsCalls'

/** Ends worth telling the user about. An ordinary hang-up needs no message. */
const END_MESSAGES = {
  declined: 'calls.declined',
  busy: 'calls.busy',
  'no-answer': 'calls.noAnswer',
  missed: 'calls.missed',
  unavailable: 'calls.unavailable',
  failed: 'calls.failed',
  'connection-lost': 'calls.failed',
} as const satisfies Partial<Record<CallEndReason, string>>

function CallVideo({ track, className }: { track: NonNullable<CallMediaState['remoteVideo' | 'localVideo']>; className: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    track.attach(element)
    return () => { track.detach(element) }
  }, [track])
  return <video ref={ref} className={className} autoPlay playsInline muted />
}

function RoundButton({ label, onClick, tone, children }: {
  label: string
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  tone: 'neutral' | 'accept' | 'end'
  children: ReactNode
}) {
  const colors = tone === 'accept' ? 'bg-green-600 hover:bg-green-700 text-white'
    : tone === 'end' ? 'bg-red-500 hover:bg-red-600 text-white'
      : 'bg-fluux-hover hover:bg-fluux-active text-fluux-text'
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className={`size-11 rounded-full flex items-center justify-center transition-colors tap-target ${colors}`}>
      {children}
    </button>
  )
}

/** The current call, on top of every view. Mounted once for the signed-in session. */
export function CallLayer() {
  const { t } = useTranslation()
  const { client } = useXMPPContext()
  const { status } = useConnectionStatus()
  const { presenceStatus } = usePresence()
  const soundEnabled = useSettingsStore((s) => s.soundEnabled)
  const { call, lastEnd, acceptCall, declineCall, hangUp } = useCalls()
  const media = useCallMediaStore()
  const addToast = useToastStore((s) => s.addToast)
  const removeToast = useToastStore((s) => s.removeToast)
  const peer = call?.peer ?? lastEnd?.call.peer
  const contact = useRosterStore((s) => (peer ? s.contacts.get(peer) : undefined))
  const name = contact?.name ?? peer ?? ''
  const controller = useRef<CallMediaController | null>(null)

  useEffect(() => {
    const created = new CallMediaController(client)
    controller.current = created
    return () => {
      controller.current = null
      created.destroy()
    }
  }, [client])

  useEffect(() => {
    if (status === 'online') void client.calls.enable()
  }, [client, status])

  // The server stops the contact's messages, so only this side can end the call.
  const blocked = useBlockingStore((s) => call !== null && s.blockedJids.has(call.peer))
  useEffect(() => {
    if (blocked) void hangUp()
  }, [blocked, hangUp])

  // In the tray, nothing would show that the microphone is still open.
  useEffect(() => onClosedToTray(() => void hangUp()), [hangUp])

  // Both start with what an earlier sign-in left behind, which is no news.
  const reportedEnd = useRef(lastEnd)
  const { deviceError } = media
  const reportedError = useRef(deviceError)
  const missedToasts = useRef<string[]>([])
  useEffect(() => {
    if (!lastEnd || reportedEnd.current === lastEnd) return
    reportedEnd.current = lastEnd
    if (lastEnd.reason === 'ended') return
    // An unusable microphone has its own, more useful message.
    if (lastEnd.reason === 'failed' && useCallMediaStore.getState().deviceError?.device === 'microphone') return
    const missed = lastEnd.reason === 'missed'
    // Nobody may be looking: a missed call stays until it is dismissed.
    const toast = addToast('info', t(END_MESSAGES[lastEnd.reason], { name }), missed ? 0 : undefined)
    if (missed) missedToasts.current.push(toast)
  }, [lastEnd, name, addToast, t])
  useEffect(() => {
    if (!deviceError || reportedError.current === deviceError) return
    reportedError.current = deviceError
    addToast('error', t(deviceError.device === 'microphone' ? 'calls.micError' : 'avatar.cameraError'))
  }, [deviceError, addToast, t])
  useEffect(() => {
    const { current } = missedToasts
    return () => { current.splice(0).forEach(removeToast) }
  }, [removeToast])

  const incoming = call?.direction === 'incoming' && call.phase === 'ringing'
  const quiet = !soundEnabled || (incoming && presenceStatus === 'dnd')
  useRingtone(call?.phase === 'ringing' && !quiet ? call.direction : null)

  const alertText = incoming && presenceStatus !== 'dnd' ? t(call.media === 'video' ? 'calls.incomingVideo' : 'calls.incomingVoice') : null
  useEffect(() => (alertText && peer ? alertIncomingCall(peer, name, alertText) : undefined), [alertText, peer, name])

  if (!call) return null
  const video = call.media === 'video'
  const line = incoming ? t(video ? 'calls.incomingVideo' : 'calls.incomingVoice')
    : call.phase === 'ringing' ? t('calls.calling')
      : call.phase === 'connecting' ? t('status.connecting')
        : media.reconnecting ? t('status.reconnecting')
          : t(video ? 'calls.video' : 'calls.voice')

  // Drawn last in the page, so an open picture or sheet cannot hide a ringing call.
  // Only the menus of the header it covers go above it.
  // Not a dialog: that role would switch off shortcuts such as Ctrl+W during a call.
  return createPortal(
    <section
      aria-label={name}
      tabIndex={-1}
      data-testid="call-panel"
      data-call-panel
      data-call-phase={call.phase}
      className="fixed z-50 [body:has(header_:is([role=menu],[data-keyboard-overlay]))_&]:z-[29] top-[6.5rem] [body:has([data-find-on-page-bar])_&]:top-[9.5rem] end-4 w-80 max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-10.5rem)] overflow-y-auto rounded-xl border border-fluux-hover bg-fluux-sidebar shadow-xl p-4"
    >
      <div className="flex items-center gap-3">
        <Avatar identifier={call.peer} name={name} avatarUrl={contact?.avatar} size="header" />
        <div className="min-w-0 flex-1">
          <div role={incoming ? 'alert' : undefined}>
            <p className="font-semibold text-fluux-text truncate">{name}</p>
            <p className="text-xs text-fluux-muted" role={incoming ? undefined : 'status'}>{line}</p>
          </div>
          <p className="text-xs text-fluux-muted">{t('calls.notE2ee')}</p>
        </div>
      </div>

      {(media.remoteVideo || media.localVideo) && (
        <div className="relative mt-3 aspect-video rounded-lg overflow-hidden bg-black">
          {media.remoteVideo && <CallVideo track={media.remoteVideo} className="size-full object-contain" />}
          {media.localVideo && (
            <CallVideo
              track={media.localVideo}
              className={`-scale-x-100 object-cover ${media.remoteVideo ? 'absolute bottom-2 end-2 w-1/4 rounded' : 'size-full'}`}
            />
          )}
        </div>
      )}

      <div className="mt-4 flex justify-center gap-4">
        {incoming ? (
          <>
            <RoundButton label={t('calls.decline')} tone="end" onClick={() => void declineCall()}><PhoneOff className="size-5" /></RoundButton>
            <RoundButton
              label={t('calls.accept')}
              tone="accept"
              onClick={(event) => {
                // This button is about to go; keep keyboard focus in the panel.
                event.currentTarget.closest('section')?.focus()
                void acceptCall()
              }}
            >
              <Phone className="size-5" />
            </RoundButton>
          </>
        ) : (
          <>
            {call.phase === 'active' && (
              <RoundButton label={t(media.muted ? 'calls.unmute' : 'calls.mute')} tone="neutral" onClick={() => void controller.current?.toggleMute()}>
                {media.muted ? <MicOff className="size-5" /> : <Mic className="size-5" />}
              </RoundButton>
            )}
            {call.phase === 'active' && video && (
              <RoundButton label={t(media.cameraOn ? 'calls.cameraOff' : 'calls.cameraOn')} tone="neutral" onClick={() => void controller.current?.toggleCamera()}>
                {media.cameraOn ? <Video className="size-5" /> : <VideoOff className="size-5" />}
              </RoundButton>
            )}
            <RoundButton label={t('calls.hangUp')} tone="end" onClick={() => void hangUp()}><PhoneOff className="size-5" /></RoundButton>
            {/* Keeps Hang up where Decline was, away from the second click of a double-click on Accept. */}
            {call.direction === 'incoming' && call.phase === 'connecting' && <span className="size-11" aria-hidden="true" />}
          </>
        )}
      </div>
    </section>,
    document.body,
  )
}
