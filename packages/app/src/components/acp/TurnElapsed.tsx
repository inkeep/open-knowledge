import { useLingui } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import { formatDuration } from '@/lib/time-display';

function useElapsedSince(startedAt: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (): void => {
      const intoSecond = (((Date.now() - startedAt) % 1000) + 1000) % 1000;
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, 1000 - intoSecond);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [startedAt]);
  return now - startedAt;
}

export function TurnElapsed({ startedAt }: { startedAt: number }) {
  const { t, i18n } = useLingui();
  const duration = formatDuration(useElapsedSince(startedAt), i18n.locale);
  return (
    <span className="flex shrink-0 items-center gap-2 text-muted-foreground text-sm tabular-nums">
      <span aria-hidden="true">·</span>
      <span role="timer">{t`Working for ${duration}`}</span>
    </span>
  );
}
