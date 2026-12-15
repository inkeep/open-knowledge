import { useLingui } from '@lingui/react/macro';
import { ChevronDown } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

export type ComposerSettingsTone = 'normal' | 'muted';

export const COMPOSER_SETTINGS_TONE_TEXT: Record<ComposerSettingsTone, string | undefined> = {
  normal: undefined,
  muted: 'text-muted-foreground',
};

export function ComposerSettingsTrigger({
  ref,
  label,
  testId,
  tone = 'normal',
  className,
  children,
  ...buttonProps
}: ComponentProps<typeof Button> & {
  label: string;
  testId: string;
  tone?: ComposerSettingsTone;
}): ReactNode {
  return (
    <Button
      {...buttonProps}
      ref={ref}
      type="button"
      variant="ghost"
      className={cn('rounded-md ps-1.5 pe-1! text-xs [--btn-h:--spacing(7)]', className)}
      aria-label={label}
      data-testid={testId}
    >
      {children}
      <ChevronDown
        className={cn('size-3.5', COMPOSER_SETTINGS_TONE_TEXT[tone])}
        data-icon="inline-end"
        aria-hidden="true"
      />
    </Button>
  );
}

export function ComposerSettingsSummary({
  primary,
  fast,
  effort,
  testIdPrefix,
}: {
  primary: string;
  fast: boolean;
  effort: string | null;
  testIdPrefix: string;
}): ReactNode {
  const { t } = useLingui();
  return (
    <>
      <span className="min-w-0 truncate">{primary}</span>
      {fast ? (
        <span className="shrink-0 text-muted-foreground" data-testid={`${testIdPrefix}-fast`}>
          {t`Fast`}
        </span>
      ) : null}
      {effort !== null ? (
        <span className="shrink-0 text-muted-foreground" data-testid={`${testIdPrefix}-effort`}>
          {effort}
        </span>
      ) : null}
    </>
  );
}
