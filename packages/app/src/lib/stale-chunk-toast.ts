import { updateRequiredShownOnSyncDot } from '@/lib/sync-dot-shown-status';
import { toast, toastId } from '@/lib/toast';

export function showStaleChunkToast({
  id,
  title,
  description,
  reloadLabel,
}: {
  id: string;
  title: string;
  description: string;
  reloadLabel: string;
}): void {
  if (updateRequiredShownOnSyncDot()) return;
  toast.show({
    title,
    tone: 'error',
    id: toastId(id),
    description,
    lifetime: { kind: 'until-closed' },
    actions: {
      main: { kind: 'act', label: reloadLabel, onSelect: () => window.location.reload() },
    },
  });
}
