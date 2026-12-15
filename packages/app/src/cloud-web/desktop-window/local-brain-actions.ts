import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import { localBrainsBridge, windowBridge } from './window-bridge';

export function revealLocalBrainFolder(brainId: string): Promise<'revealed' | 'not-found'> {
  const parsed = parseDeviceBrainId(brainId);
  if (parsed === undefined) return Promise.resolve('not-found');
  return localBrainsBridge().revealFolder({ brainId: parsed });
}

export function openFileInItsWindow(): void {
  windowBridge()
    .project.openFile()
    .catch((error: unknown) => {
      console.warn('[desktop-open-file] the file picker failed', error);
      toast.show({ title: t`Couldn't open this file from your computer.`, tone: 'error' });
    });
}
