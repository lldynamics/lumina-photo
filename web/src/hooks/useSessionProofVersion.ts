import { useSyncExternalStore } from 'react';
import { getSessionProofVersion, subscribeSessionProofVersion } from '../lib/gallerySession';

// Native lazy images might not request their signed URL until long after render.
export function useSessionProofVersion() {
  return useSyncExternalStore(subscribeSessionProofVersion, getSessionProofVersion, getSessionProofVersion);
}
