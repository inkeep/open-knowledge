import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { FeedbackCardMount } from '@/components/FeedbackCard';
import { UpdateNotices } from '@/components/UpdateNotices';
import { V1UpgradeCornerToast, V1UpgradeReadyNotice } from '@/components/V1UpgradeNotice';
import { cn } from '@/lib/utils';

type CornerCardSide = 'start' | 'end';

const SIDE_CLASSES = {
  start: { shell: 'start-3', column: undefined },
  end: { shell: 'end-3', column: 'items-end' },
} as const satisfies Record<CornerCardSide, { shell: string; column: string | undefined }>;

export function CornerCardShell({
  side = 'start',
  children,
}: {
  readonly side?: CornerCardSide;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <section
      aria-label={t`Updates and feedback`}
      data-testid="corner-card-stack"
      className={cn(
        'pointer-events-none fixed bottom-3 z-40 w-88 max-w-[calc(100vw-1.5rem)] has-[>:empty]:hidden',
        SIDE_CLASSES[side].shell,
      )}
    >
      <div
        data-testid="corner-card-stack-column"
        className={cn(
          'corner-card-column flex max-h-[calc(100vh-var(--ok-app-header-height,2.75rem)-1.5rem)] flex-col gap-2',
          SIDE_CLASSES[side].column,
        )}
      >
        {children}
      </div>
    </section>
  );
}

export function CornerCardStack() {
  return (
    <CornerCardShell>
      <V1UpgradeCornerToast />
      <V1UpgradeReadyNotice />
      <UpdateNotices />
      <FeedbackCardMount />
    </CornerCardShell>
  );
}
