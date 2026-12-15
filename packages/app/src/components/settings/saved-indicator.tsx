import { Trans } from '@lingui/react/macro';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export function SavedIndicator({
  visible,
  srOnly = false,
}: {
  visible: boolean;
  srOnly?: boolean;
}) {
  return (
    <span role="status" aria-live="polite" className={cn('text-success', srOnly && 'sr-only')}>
      {visible ? (
        <>
          {srOnly ? null : <Check aria-hidden="true" className="size-3.5" />}
          <span className="sr-only">
            <Trans>Saved</Trans>
          </span>
        </>
      ) : null}
    </span>
  );
}
