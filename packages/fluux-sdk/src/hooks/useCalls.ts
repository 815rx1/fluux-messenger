import { useCallback, useSyncExternalStore } from 'react'
import { useXMPPContext } from '../provider'
import type { CallMedia } from '../core/modules/Calls'

/**
 * One-to-one call state and actions (internal LiveKit pilot).
 *
 * @category Hooks
 * @internal
 */
export function useCalls() {
  const { client } = useXMPPContext()
  const { calls } = client
  const snapshot = useSyncExternalStore(calls.subscribe, calls.getSnapshot, calls.getSnapshot)
  return {
    ...snapshot,
    startCall: useCallback((peer: string, media: CallMedia) => calls.start(peer, media), [calls]),
    acceptCall: useCallback(() => calls.accept(), [calls]),
    declineCall: useCallback(() => calls.decline(), [calls]),
    hangUp: useCallback(() => calls.hangUp(), [calls]),
  }
}
