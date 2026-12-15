import type { CSSProperties, ReactNode } from 'react';
import { Meter, MeterLabel, MeterTrack } from '@/components/ui/base-meter';
import { cn } from '@/lib/utils';
import {
  SETTINGS_ROW_BOX_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_FLOW_CLASS,
  SETTINGS_ROW_TEXT_CLASS,
} from './settings-row-classes';

export interface SettingsMeterSegment {
  readonly key: string;
  readonly value: number;
  readonly className: string;
}

export function SettingsStackedMeterRow({
  label,
  description,
  value,
  valueText,
  max,
  segments,
  legend,
}: {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly value: ReactNode;
  readonly valueText: string;
  readonly max: number;
  readonly segments: readonly SettingsMeterSegment[];
  readonly legend?: ReactNode;
}) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  const scale = Math.max(max, total, 1);
  return (
    <div className={`flex flex-col justify-center ${SETTINGS_ROW_BOX_CLASS}`}>
      <Meter value={total} max={scale} getAriaValueText={() => valueText}>
        <div className={SETTINGS_ROW_FLOW_CLASS}>
          <div className={SETTINGS_ROW_TEXT_CLASS}>
            <MeterLabel>{label}</MeterLabel>
            {description === undefined ? null : (
              <span className={SETTINGS_ROW_DESCRIPTION_CLASS}>{description}</span>
            )}
          </div>
          <span
            aria-hidden="true"
            className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground tabular-nums"
          >
            {value}
          </span>
        </div>
        <MeterTrack
          // oxlint-disable-next-line shadcn/no-restyle -- A stacked meter lays its segments side by side with a hairline between them. MeterTrack has no stacked variant yet.
          className="flex gap-px"
        >
          {segments.map((segment) =>
            segment.value > 0 ? (
              <span
                key={segment.key}
                data-segment={segment.key}
                className={cn('h-full w-(--segment-width) min-w-0.5', segment.className)}
                style={{ '--segment-width': `${(segment.value / scale) * 100}%` } as CSSProperties}
              />
            ) : null,
          )}
        </MeterTrack>
        {legend === undefined ? null : <div aria-hidden="true">{legend}</div>}
      </Meter>
    </div>
  );
}

export function SettingsMeterSwatch({ className }: { readonly className: string }) {
  return (
    <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-xs', className)} />
  );
}
