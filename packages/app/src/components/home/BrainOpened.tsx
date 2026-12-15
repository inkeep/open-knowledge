import { useLingui } from '@lingui/react/macro';
import { timeAgo } from '@/lib/time-display';

export function BrainOpened({ at, now }: { at: string | null; now: number }) {
  const { t, i18n } = useLingui();
  const when = timeAgo(at, i18n.locale, now);
  return (
    <span className="truncate text-muted-foreground text-xs">
      {when === null ? t`Not opened yet` : t`You opened ${when}`}
    </span>
  );
}
