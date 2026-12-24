import { useEffect } from 'react'

/** A quiet two-tone ring while `ringing`. Silent where the browser blocks sound. */
export function useRingtone(ringing: 'incoming' | 'outgoing' | null): void {
  useEffect(() => {
    if (!ringing || typeof AudioContext === 'undefined') return
    const context = new AudioContext()
    const tones = ringing === 'incoming' ? [660, 880] : [440]
    const ring = () => {
      tones.forEach((frequency, index) => {
        const at = context.currentTime + index * 0.25
        const oscillator = context.createOscillator()
        const gain = context.createGain()
        oscillator.frequency.value = frequency
        gain.gain.setValueAtTime(0, at)
        gain.gain.linearRampToValueAtTime(0.08, at + 0.03)
        gain.gain.linearRampToValueAtTime(0, at + 0.22)
        oscillator.connect(gain).connect(context.destination)
        oscillator.start(at)
        oscillator.stop(at + 0.25)
      })
    }
    ring()
    const interval = setInterval(ring, 2500)
    return () => {
      clearInterval(interval)
      void context.close().catch(() => {})
    }
  }, [ringing])
}
