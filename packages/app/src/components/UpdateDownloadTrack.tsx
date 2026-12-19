import { Progress } from '@base-ui/react/progress';
import { useLingui } from '@lingui/react/macro';
import type { CSSProperties } from 'react';
import { UpdateBlob } from './UpdateBlob';

const DOT_COUNT = 54;
const DOTS = Array.from({ length: DOT_COUNT }, (_, index) => index);

function Lane({ filled }: { filled?: boolean }) {
  return (
    <span data-part="lane" data-filled={filled ? '' : undefined} aria-hidden="true">
      {DOTS.map((dot) => (
        <span key={dot} data-part="dot" />
      ))}
    </span>
  );
}

export function UpdateDownloadPercent({ percent }: { percent: number }) {
  const { i18n } = useLingui();
  return (
    <span
      aria-hidden="true"
      className="shrink-0 font-mono text-xs leading-5 font-normal text-muted-foreground tabular-nums"
    >
      {new Intl.NumberFormat(i18n.locale, { style: 'percent' }).format(percent / 100)}
    </span>
  );
}

export function UpdateDownloadTrack({ percent }: { percent: number }) {
  const { t, i18n } = useLingui();
  return (
    <Progress.Root
      value={percent}
      locale={i18n.locale}
      aria-label={t`Download progress`}
      data-slot="update-download-track"
      className="-mt-2.5"
      style={{ '--progress': percent } as CSSProperties}
    >
      <Lane />
      <Lane filled />
      <span data-part="rider">
        <UpdateBlob mood={percent >= 100 ? 'arrived' : 'walk'} size={20} />
      </span>
    </Progress.Root>
  );
}
