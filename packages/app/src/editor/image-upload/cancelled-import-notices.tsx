import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import { useEffect } from 'react';
import { subscribePageBrain } from '@/lib/storage-scope';
import { toast, toastId } from '@/lib/toast';
import { formatToolList } from '@/lib/tool-list-format';
import { leftCancelledImports } from './cancelled-import-journal.ts';
import { cancelledPageMayRemainMessage } from './cloud-upload-queue.ts';

function cancelledImportsMessage(paths: readonly string[]): string {
  const [only] = paths;
  if (only !== undefined && paths.length === 1) return cancelledPageMayRemainMessage(only);
  const names = formatToolList(paths.map(escapeNameForDisplay), i18n.locale);
  return t`Cancelled uploads of ${names} may still have made pages in the brain you added them to, under those names or numbered versions of them. A page that already had one of those names is not from these uploads.`;
}

export function CancelledImportNotices() {
  useEffect(() => {
    let mounted = true;
    const report = (): void => {
      void leftCancelledImports().then((left) => {
        if (!mounted || left === undefined) return;
        toast.show({
          title: cancelledImportsMessage(left.paths),
          tone: 'warning',
          id: toastId(`cancelled-imports:${left.journal}`),
          onDismiss: () => void left.dismiss(),
          lifetime: { kind: 'until-closed' },
        });
      });
    };
    report();
    const stopWatching = subscribePageBrain(report);
    return () => {
      mounted = false;
      stopWatching();
    };
  }, []);
  return null;
}
