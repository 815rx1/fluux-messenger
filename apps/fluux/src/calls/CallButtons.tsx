import { useTranslation } from 'react-i18next'
import { Phone, Video } from 'lucide-react'
import { getDomain, useCalls } from '@fluux/sdk'
import { useBlockingStore, useConnectionStore, useRosterStore } from '@fluux/sdk/react'

const BUTTON = 'p-1.5 rounded hover:bg-fluux-hover text-fluux-muted hover:text-fluux-text transition-colors tap-target disabled:opacity-40 disabled:pointer-events-none'

/** Voice and video call buttons for a one-to-one chat header. */
export function CallButtons({ jid }: { jid: string }) {
  const { t } = useTranslation()
  const { available, call, startCall } = useCalls()
  const mutual = useRosterStore((s) => s.contacts.get(jid)?.subscription === 'both')
  const online = useRosterStore((s) => (s.contacts.get(jid)?.presence ?? 'offline') !== 'offline')
  const blocked = useBlockingStore((s) => s.blockedJids.has(jid))
  const sameServer = useConnectionStore((s) => s.jid !== null && getDomain(s.jid).toLowerCase() === getDomain(jid).toLowerCase())
  if (!available || !sameServer || !mutual || blocked) return null
  const disabled = !online || call !== null
  return (
    <>
      <button type="button" className={BUTTON} disabled={disabled} onClick={() => void startCall(jid, 'audio')}
        aria-label={t('calls.voice')} title={t('calls.voice')}>
        <Phone className="size-4" />
      </button>
      <button type="button" className={BUTTON} disabled={disabled} onClick={() => void startCall(jid, 'video')}
        aria-label={t('calls.video')} title={t('calls.video')}>
        <Video className="size-4" />
      </button>
    </>
  )
}
