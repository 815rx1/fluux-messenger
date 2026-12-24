import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setPlatformForTesting, type PlatformOS, type PlatformShell } from '@/platform'
import { callingPilotEnabled } from './callingPilot'

const CHROMIUM = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0'
const PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36'

describe('callingPilotEnabled', () => {
  const on = (userAgent = CHROMIUM, shell: PlatformShell = 'web', os: PlatformOS = 'windows') => {
    vi.stubGlobal('navigator', { userAgent, platform: '', maxTouchPoints: 0 })
    const restore = setPlatformForTesting({ shell, os })
    try { return callingPilotEnabled() } finally { restore() }
  }
  beforeEach(() => { vi.stubEnv('VITE_FLUUX_CALLS', '1') })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('is off in an ordinary build', () => {
    vi.stubEnv('VITE_FLUUX_CALLS', '')
    expect(on()).toBe(false)
  })

  it('is on in desktop Chromium and the Windows app when the build asks for it', () => {
    expect(on()).toBe(true)
    expect(on(CHROMIUM, 'desktop')).toBe(true)
  })

  it('stays off in other browsers, on phones and in the other native apps', () => {
    expect(on(FIREFOX)).toBe(false)
    expect(on(PHONE)).toBe(false)
    expect(on(CHROMIUM, 'desktop', 'linux')).toBe(false)
    expect(on(CHROMIUM, 'mobile')).toBe(false)
  })
})
