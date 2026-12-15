import { useSyncExternalStore } from 'react';
import {
  type BrainEditAccess,
  getBrowserBrainEditAccess,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';

export function useBrainEditAccess(): BrainEditAccess['kind'] {
  return useSyncExternalStore(
    subscribeBrowserBrain,
    () => getBrowserBrainEditAccess().kind,
    () => getBrowserBrainEditAccess().kind,
  );
}
