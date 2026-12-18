import { useLingui } from '@lingui/react/macro';
import type { EndedTurn, TurnOutcome } from '@/lib/acp/thread-event-model';
import { formatDuration } from '@/lib/time-display';

export function TurnEndLine({ turn }: { turn: EndedTurn }) {
  const { t, i18n } = useLingui();
  const duration = formatDuration(turn.endedAt - turn.startedAt, i18n.locale);
  const text = {
    completed: t`Worked for ${duration}`,
    stopped: t`Interrupted after ${duration}`,
    failed: t`Failed after ${duration}`,
  } satisfies Record<TurnOutcome, string>;
  return (
    <p className="text-muted-foreground text-xs tabular-nums" data-testid="agent-thread-turn-end">
      {text[turn.outcome]}
    </p>
  );
}
