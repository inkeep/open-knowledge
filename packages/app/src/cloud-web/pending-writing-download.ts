import { t } from '@lingui/core/macro';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import {
  downloadPendingWriting,
  PendingWritingReaderLoadError,
} from '@/lib/pending-brain-recovery';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { type Notice, toast, toastId } from '@/lib/toast';

export function showWritingReload(progress?: Notice['description']): void {
  const { title, summary } = chunkLoadCopy();
  showStaleChunkToast({
    id: 'pending-writing-stale-chunk',
    title,
    description: progress ?? summary,
    reloadLabel: t`Reload`,
  });
}

export function downloadWritingLeftOnDevice(
  accountId: string,
  brainId: string,
  brainName: string,
): void {
  void downloadPendingWriting(accountId, brainId, brainName).then(
    (saved) => {
      if (!saved)
        toast.show({
          tone: 'error',
          title: t`There's no writing left on this device to download.`,
          id: toastId(`pending-writing-download:${brainId}`),
        });
    },
    (error: unknown) => {
      console.warn('[create-brain] the writing could not be downloaded', error);
      if (error instanceof PendingWritingReaderLoadError) {
        showWritingReload();
        return;
      }
      toast.show({
        tone: 'error',
        title: t`Your writing couldn't be downloaded. Try again.`,
        id: toastId(`pending-writing-download:${brainId}`),
      });
    },
  );
}
