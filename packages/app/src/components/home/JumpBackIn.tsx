import { Trans } from '@lingui/react/macro';
import { type ReactNode, type Ref, useId } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { BRAIN_CARD_GRID_CLASS } from './brain-card-grid';

const PLACEHOLDER_CARDS = ['first', 'second', 'third'] as const;

export const JUMP_BACK_IN_CARDS = PLACEHOLDER_CARDS.length;

export function JumpBackIn({
  children,
  headingRef,
}: {
  children: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} ref={headingRef} className="section-label">
        <Trans>Jump back in</Trans>
      </h2>
      {children}
    </section>
  );
}

export function JumpBackInPlaceholders() {
  return (
    <div className={BRAIN_CARD_GRID_CLASS}>
      <span className="sr-only">
        <Trans>Loading</Trans>
      </span>
      {PLACEHOLDER_CARDS.map((card) => (
        <Skeleton key={card} className="h-46.5 rounded-xl" />
      ))}
    </div>
  );
}
