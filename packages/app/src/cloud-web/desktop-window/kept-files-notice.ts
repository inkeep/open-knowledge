import { t } from '@lingui/core/macro';
import { useEffect } from 'react';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import { toast } from '@/lib/toast';

const keptFilesNote = sessionItem('ok-sign-out-kept-files', {
  per: 'app',
  because: "it carries one notice from a window's sign-out to the page that window shows next",
});

export function showKeptFilesNotice(): void {
  toast.show({
    title: t`Some files couldn't be discarded. They stay on this device and upload the next time you sign in with this account.`,
    tone: 'error',
  });
}

export function noteKeptFilesForNextPage(): void {
  keptFilesNote.write('kept');
}

export function useKeptFilesNotice(): void {
  useEffect(() => {
    const pending = window.setTimeout(() => {
      if (keptFilesNote.read() === null) return;
      keptFilesNote.remove();
      showKeptFilesNotice();
    }, 0);
    return () => window.clearTimeout(pending);
  }, []);
}
