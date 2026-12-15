import { t } from '@lingui/core/macro';
import { downloadPendingWriting } from '@/lib/pending-brain-recovery';
import { toast, toastId } from '@/lib/toast';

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
      toast.show({
        tone: 'error',
        title: t`Your writing couldn't be downloaded. Try again.`,
        id: toastId(`pending-writing-download:${brainId}`),
      });
    },
  );
}
