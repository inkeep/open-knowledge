import { t } from '@lingui/core/macro';
import { toast, toastId } from '@/lib/toast';

const NOTICE_ID = toastId('ok-tab-session-restore-recovered');

export function showTabSessionRestoreRecoveryNotice(): void {
  toast.show({
    title: t`Your last open document couldn't be restored.`,
    id: NOTICE_ID,
    description: t`The brain opened without it so the app could start.`,
  });
}
