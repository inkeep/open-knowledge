import { Trans, useLingui } from '@lingui/react/macro';
import { HourglassIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Progress } from '@/components/ui/base-progress';
import {
  estimateImportRemainingMs,
  type ImportRateSample,
  importProgressPercent,
  nextImportRateSample,
} from './first-import-estimate';
import type { FirstImportInputs, FirstImportProgress } from './local-brain-page-inputs';
import { ShellPageState } from './ShellPageState';
import { usePresentedRoute } from './use-shell-location';

interface ImportTiming {
  readonly progress: FirstImportProgress;
  readonly sample: ImportRateSample | null;
  readonly receivedAt: number;
}

function useRemainingMs(progress: FirstImportProgress | null): number | null {
  const [timing, setTiming] = useState<ImportTiming | null>(null);
  useEffect(() => {
    if (progress === null) return;
    const receivedAt = Date.now();
    setTiming((previous) => ({
      progress,
      receivedAt,
      sample: nextImportRateSample(previous?.sample ?? null, progress, receivedAt),
    }));
  }, [progress]);
  if (timing === null) return null;
  return estimateImportRemainingMs(timing.progress, timing.sample, timing.receivedAt);
}

function ImportProgress({ progress }: { progress: FirstImportProgress }) {
  const { t, i18n } = useLingui();
  const remainingMs = useRemainingMs(progress);
  const format = new Intl.NumberFormat(i18n.locale);
  const done = format.format(progress.done);
  const total = format.format(progress.total);
  let step: string;
  switch (progress.phase) {
    case 'scanning':
      step = t`Finding Markdown files`;
      break;
    case 'importing':
      step = t`Reading documents: ${done} / ${total}`;
      break;
    case 'verifying':
      step = t`Checking: ${done} / ${total}`;
      break;
    case 'activating':
      step = t`Finishing up`;
      break;
  }
  const minutes = remainingMs === null ? null : Math.ceil(remainingMs / 60_000);
  const estimate =
    minutes === null
      ? null
      : minutes <= 1
        ? t`Less than a minute left`
        : t`About ${format.format(minutes)} min left`;
  return (
    <div className="flex w-full flex-col gap-2">
      <Progress
        value={importProgressPercent(progress)}
        locale={i18n.locale}
        aria-label={t`Setup progress`}
      />
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <span className="tabular-nums">{step}</span>
        {estimate === null ? null : <span className="tabular-nums">{estimate}</span>}
      </div>
    </div>
  );
}

export function LocalBrainFirstImport({ brainName: name, progress, cancel }: FirstImportInputs) {
  const { brainPath } = usePresentedRoute();
  const [canceling, setCanceling] = useState(false);
  const brainName = renderEntityName(name);
  return (
    <ShellPageState
      icon={<HourglassIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      announcement="status"
      title={<Trans>Setting up {brainName}</Trans>}
      description={<Trans>This brain opens here by itself when it's ready.</Trans>}
    >
      {progress === null ? null : <ImportProgress progress={progress} />}
      {cancel === undefined ? null : (
        <Button
          variant="outline-mono"
          // oxlint-disable-next-line shadcn/no-restyle -- Under forced colors Button's focus ring is dropped and its border shows at rest too, so only an outline marks keyboard focus.
          className="forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          disabled={canceling}
          focusableWhenDisabled
          aria-busy={canceling}
          onClick={() => {
            setCanceling(true);
            cancel();
          }}
        >
          {canceling ? <Trans>Canceling</Trans> : <Trans>Cancel</Trans>}
        </Button>
      )}
    </ShellPageState>
  );
}
