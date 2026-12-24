import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { platform } from '@/platform'
import { currentAccountId, postWindowsMessageAlert } from '@/utils/nativeNotification'

const TAG = 'call'

/**
 * Windows only: a toast and taskbar attention for a call that rings while another
 * window is in front. The backend skips both when Fluux already has the focus.
 *
 * One toast per contact; the returned function takes it back.
 */
export function alertIncomingCall(peer: string, title: string, body: string): () => void {
  if (!platform().canRequestWindowAttention) return () => {}
  const accountId = currentAccountId()
  const posted = postWindowsMessageAlert({
    title, body, navType: 'conversation', navTarget: peer, messageId: null, accountId, avatarPath: null,
  }, TAG)
  return () => {
    void posted
      .then(() => invoke('dismiss_notifications', { navType: 'conversation', navTarget: peer, accountId, tags: [TAG] }))
      .catch(() => { /* Best effort: a leftover toast only opens the chat. */ })
  }
}

/** Windows only: runs `callback` when the user closes the window and Fluux stays in the tray. */
export function onClosedToTray(callback: () => void): () => void {
  if (!platform().canRequestWindowAttention) return () => {}
  const listening = listen('main-window-closed-to-tray', callback)
  return () => { void listening.then((stop) => stop()).catch(() => { /* It never started. */ }) }
}
