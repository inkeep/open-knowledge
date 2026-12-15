import { useEffect, useState, useSyncExternalStore } from 'react';
import { StepRunner } from '@/lib/machines/step-runner';
import {
  CARD_ACTION_IDLE,
  type CardActionEvent,
  type CardActionEventKind,
  type CardActionKind,
  type CardActionLabel,
  type CardActionOutcome,
  type CardActionRun,
  type CardActionState,
  cardActionLabel,
  stepCardAction,
} from './machines/card-action-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';

class CardActionRunner {
  private owner = new AbortController();
  private readonly machine = new StepRunner(
    { initial: CARD_ACTION_IDLE, step: stepCardAction, label: cardActionLabel },
    (initial) =>
      trackCommentsTransitions<CardActionLabel, CardActionEventKind>('card_action', initial),
  );

  subscribe = this.machine.subscribe;

  snapshot = this.machine.snapshot;

  private step(event: CardActionEvent): boolean {
    return this.machine.send(event) !== null;
  }

  private settle(outcome: CardActionOutcome): void {
    if (outcome.kind !== 'unconfirmed') {
      this.step({ kind: outcome.kind });
      return;
    }
    this.step({ kind: 'unconfirmed' });
    const { signal } = this.owner;
    void outcome.listed(signal).then((wait) => {
      if (wait === 'listed') this.step({ kind: 'listed' });
    });
  }

  own = (): (() => void) => {
    if (this.owner.signal.aborted) this.owner = new AbortController();
    const owner = this.owner;
    return () => owner.abort();
  };

  run = (action: CardActionKind, operation: CardActionRun): void => {
    if (!this.step({ kind: 'started', action })) return;
    void this.complete(action, operation);
  };

  private async complete(action: CardActionKind, operation: CardActionRun): Promise<void> {
    let outcome: CardActionOutcome;
    try {
      outcome = await operation();
    } catch (error) {
      console.warn('[comments] a card action threw', { action, error });
      this.step({ kind: 'failed' });
      return;
    }
    this.settle(outcome);
  }
}

export function useCardAction(): {
  readonly state: CardActionState;
  readonly run: (action: CardActionKind, operation: CardActionRun) => void;
} {
  const [runner] = useState(() => new CardActionRunner());
  const state = useSyncExternalStore(runner.subscribe, runner.snapshot, runner.snapshot);
  useEffect(() => runner.own(), [runner]);
  return { state, run: runner.run };
}
