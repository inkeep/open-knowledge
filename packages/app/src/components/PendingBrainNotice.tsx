import { useLingui } from '@lingui/react/macro';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';

export function PendingBrainNotice() {
  const { t } = useLingui();
  return (
    <div
      data-testid="pending-brain-notice"
      className="flex h-full items-center justify-center px-4 text-center text-muted-foreground text-sm"
    >
      <p className="max-w-64 text-pretty">{t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)}</p>
    </div>
  );
}
