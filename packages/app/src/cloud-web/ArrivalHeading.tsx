import { type ComponentProps, useEffect, useRef } from 'react';
import { type Arrival, noteArrival, takeArrivalFocus } from './brain-switch';
import { focusLeftOnShellPage } from './ShellPage';
import { useShellLeaving } from './use-shell-location';

const PAGE_ARRIVAL: Arrival = { kind: 'page' };

export function ArrivalHeading({
  brainPath,
  arrival = PAGE_ARRIVAL,
  ...props
}: Omit<ComponentProps<'h1'>, 'ref'> & { brainPath: string | null; arrival?: Arrival }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const leaving = useShellLeaving();

  useEffect(() => {
    if (brainPath !== null) noteArrival(brainPath, arrival);
  }, [brainPath, arrival]);

  const unopened = arrival.kind === 'unopened';

  useEffect(() => {
    if (leaving) return;
    const focus = takeArrivalFocus(brainPath);
    if (focus === 'heading' || (focus === 'kept' && unopened && focusLeftOnShellPage()))
      heading.current?.focus({ preventScroll: true });
  }, [brainPath, leaving, unopened]);

  return <h1 tabIndex={-1} {...props} data-slot="arrival-heading" ref={heading} />;
}
