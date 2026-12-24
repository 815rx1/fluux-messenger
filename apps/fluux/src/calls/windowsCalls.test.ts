import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async () => false), listen: vi.fn(), stop: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }))

import { setPlatformForTesting } from '@/platform'
import { alertIncomingCall, onClosedToTray } from './windowsCalls'

describe('calls on Windows', () => {
  let restore = () => {}
  beforeEach(() => {
    vi.clearAllMocks()
    tauri.listen.mockResolvedValue(tauri.stop)
    restore = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
  })
  afterEach(() => { restore() })

  it('posts a toast that opens the chat, and takes it back', async () => {
    const dismiss = alertIncomingCall('bob@example.com', 'Bob', 'Incoming voice call')
    expect(tauri.invoke).toHaveBeenCalledWith('post_windows_message_alert', expect.objectContaining({
      tag: 'call',
      notification: expect.objectContaining({ title: 'Bob', body: 'Incoming voice call', target: expect.objectContaining({ navTarget: 'bob@example.com' }) }),
    }))
    dismiss()
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenLastCalledWith('dismiss_notifications', expect.objectContaining({ tags: ['call'] })))
  })

  it('reports that the window was closed to the tray, until it is told to stop', async () => {
    const closed = vi.fn()
    const stop = onClosedToTray(closed)
    expect(tauri.listen).toHaveBeenCalledWith('main-window-closed-to-tray', closed)
    stop()
    await vi.waitFor(() => expect(tauri.stop).toHaveBeenCalledTimes(1))
  })

  it('does nothing elsewhere', () => {
    restore()
    restore = setPlatformForTesting({ shell: 'web', os: 'windows' })
    alertIncomingCall('bob@example.com', 'Bob', 'Incoming voice call')()
    onClosedToTray(() => {})()
    expect(tauri.invoke).not.toHaveBeenCalled()
    expect(tauri.listen).not.toHaveBeenCalled()
  })
})
