import { isMobileDevice, platform } from '@/platform'

/**
 * Whether this build and browser may offer calls (internal LiveKit pilot).
 *
 * Off unless the build sets `VITE_FLUUX_CALLS=1`, and on desktop Chromium only,
 * which includes the Windows app.
 * The server decides the rest: calls stay unavailable to an account without a
 * token issuer, see `client.calls.enable()`.
 */
export function callingPilotEnabled(): boolean {
  return import.meta.env.VITE_FLUUX_CALLS === '1' && platform().supportsCallingPilot && !isMobileDevice() && /Chrome\//.test(navigator.userAgent)
}
