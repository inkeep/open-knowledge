import type { ReactNode } from 'react';
import {
  PROPERTY_LABEL_WIDTH_CLASS,
  PROPERTY_ROW_LINE_CLASS,
  PROPERTY_VALUE_WRAP_CLASS,
} from '@/components/property-row-layout';
import { cn } from '@/lib/utils';

const LABEL_CLASS =
  'flex h-7 w-32 shrink-0 items-center truncate px-2 text-sm text-muted-foreground';

export function PropertyDisplayRow({
  icon,
  label,
  htmlFor,
  children,
  testId,
  dataKey,
  besidePropertyRows = false,
}: {
  icon: ReactNode;
  label: string;
  htmlFor?: string;
  children: ReactNode;
  testId?: string;
  dataKey?: string;
  besidePropertyRows?: boolean;
}) {
  const labelClass = cn(LABEL_CLASS, besidePropertyRows && PROPERTY_LABEL_WIDTH_CLASS);
  return (
    <div
      className={cn('group py-0.5', besidePropertyRows && '@container/prow')}
      data-testid={testId}
      data-key={dataKey}
    >
      <div className={besidePropertyRows ? PROPERTY_ROW_LINE_CLASS : 'flex items-start gap-1'}>
        <span aria-hidden className="h-7 w-4 shrink-0" data-slot="property-row-gutter" />
        <div className="flex items-center gap-1">
          <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
            {icon}
          </span>
          {htmlFor ? (
            <label htmlFor={htmlFor} className={labelClass}>
              {label}
            </label>
          ) : (
            <span className={labelClass}>{label}</span>
          )}
        </div>
        <div
          className={cn('min-w-0 flex-1 text-sm', besidePropertyRows && PROPERTY_VALUE_WRAP_CLASS)}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
