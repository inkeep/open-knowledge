import type { ReactNode } from 'react';
import { Meter, MeterIndicator, MeterLabel, MeterTrack } from '@/components/ui/base-meter';
import { Skeleton } from '@/components/ui/skeleton';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import {
  SETTINGS_ROW_BOX_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_FLOW_CLASS,
  SETTINGS_ROW_TEXT_CLASS,
} from './settings-row-classes';

export function SettingsMeterRow({
  label,
  description,
  value,
  valueText,
  meter,
  exceeded = false,
}: {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly value: ReactNode;
  readonly valueText: string;
  readonly meter?: { readonly value: number; readonly max: number };
  readonly exceeded?: boolean;
}) {
  return (
    <div className={`flex flex-col justify-center ${SETTINGS_ROW_BOX_CLASS}`}>
      <Meter value={meter?.value ?? 0} max={meter?.max} getAriaValueText={() => valueText}>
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
        {meter === undefined ? null : (
          <MeterTrack>
            <MeterIndicator
              // oxlint-disable-next-line shadcn/no-restyle -- A meter past its limit shows a red bar. MeterIndicator has no destructive tone yet.
              className={exceeded ? 'bg-destructive' : undefined}
            />
          </MeterTrack>
        )}
      </Meter>
    </div>
  );
}

export function SettingsMeterRowSkeleton() {
  return (
    <SettingsSearchLoading>
      <div className={`flex flex-col justify-center gap-2 ${SETTINGS_ROW_BOX_CLASS}`}>
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-4 w-20" />
        </div>
        <Skeleton className="h-1.5 w-full" />
      </div>
    </SettingsSearchLoading>
  );
}
