import { useLingui } from '@lingui/react/macro';
import { CircleAlert, TriangleAlert } from 'lucide-react';
import { Meter, MeterIndicator, MeterLabel, MeterTrack } from '@/components/ui/base-meter';
import { useBrainCapacityNotice } from '@/lib/brain-capacity-notice';
import { cn } from '@/lib/utils';

export function BrainCapacityMeter() {
  const { t } = useLingui();
  const notice = useBrainCapacityNotice();
  if (notice === null) return null;
  const full = notice.kind === 'full';
  const percent = full ? 100 : notice.percent;
  const valueText = full ? t`Not saving` : t`${percent}% full`;
  const Icon = full ? CircleAlert : TriangleAlert;
  return (
    <Meter
      value={percent}
      getAriaValueText={() => valueText}
      data-testid="project-capacity-meter"
      className="gap-1.5 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <MeterLabel
          className={cn(
            'flex items-center gap-1 font-medium text-xs',
            full ? 'text-destructive' : 'text-warning',
          )}
        >
          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
          {full ? t`Storage full` : t`Storage almost full`}
        </MeterLabel>
        <span aria-hidden="true" className="text-muted-foreground tabular-nums">
          {valueText}
        </span>
      </div>
      <MeterTrack className="h-1">
        <MeterIndicator className={full ? 'bg-destructive' : 'bg-warning'} />
      </MeterTrack>
    </Meter>
  );
}
