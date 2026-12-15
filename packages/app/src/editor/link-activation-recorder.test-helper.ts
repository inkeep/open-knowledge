import { onTestFinished } from 'vitest';

export interface RecordedActivation {
  readonly type: string;
  readonly button: number;
  readonly defaultPrevented: boolean;
}

interface SeenActivation {
  readonly event: MouseEvent;
  preventedWhenItReachedWindow?: boolean;
}

const ACTIVATION_TYPES = ['click', 'auxclick'] as const;

export function recordLinkActivations(selector: string): () => RecordedActivation[] {
  const seen: SeenActivation[] = [];
  const noteActivation = (event: MouseEvent): void => {
    if (event.target instanceof Element && event.target.closest(selector) !== null) {
      seen.push({ event });
    }
  };
  const settleActivation = (event: MouseEvent): void => {
    const entry = seen.find((candidate) => candidate.event === event);
    if (entry === undefined) return;
    entry.preventedWhenItReachedWindow = event.defaultPrevented;
    if (event.type === 'auxclick') event.preventDefault();
  };
  for (const type of ACTIVATION_TYPES) {
    window.addEventListener(type, noteActivation, true);
    window.addEventListener(type, settleActivation);
  }
  onTestFinished(() => {
    for (const type of ACTIVATION_TYPES) {
      window.removeEventListener(type, noteActivation, true);
      window.removeEventListener(type, settleActivation);
    }
  });
  return () =>
    seen.map(({ event, preventedWhenItReachedWindow }) => ({
      type: event.type,
      button: event.button,
      defaultPrevented: preventedWhenItReachedWindow ?? event.defaultPrevented,
    }));
}
