import { useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { createLinePicker } from './line-picker';

export type LineKind = 'hop' | 'peek' | 'grab' | 'throw' | 'dizzy' | 'home';

export type Say = (kind: LineKind, cardName?: string | null, chance?: number) => void;

const NAME = '{name}';
const RULES = { cooldownMs: 8000, urgent: new Set<string>(['throw', 'dizzy', 'home']) };

function useLines(): Record<LineKind, readonly string[]> {
  const { t } = useLingui();
  const name = NAME;
  return {
    hop: [
      t`Boing.`,
      t`Cardio.`,
      t`Commuting.`,
      t`I am load-bearing.`,
      t`This one is warm.`,
      t`I have read none of these.`,
      t`Floor is lava. Cards are not.`,
      t`Is this a brain? Feels like a brain.`,
      t`Small hop for blob.`,
      t`I bounce, therefore I am.`,
      t`Do not mind me.`,
      t`Patrolling.`,
      t`My legs are imaginary.`,
      t`I should stretch first.`,
    ],
    peek: [
      t`${name}? Bold.`,
      t`Oh, ${name}. I remember nothing.`,
      t`So many words in ${name}.`,
      t`${name} looks busy.`,
      t`I would open ${name}. If I had hands.`,
      t`Peeking at ${name}. Shh.`,
    ],
    grab: [t`Hey!`, t`Ooh, a ride.`, t`Where are we going?`, t`Gentle. I am mostly air.`],
    throw: [t`Wheee!`, t`I can fly! Briefly.`, t`This was not in the docs.`, t`Aerodynamic: no.`],
    dizzy: [t`Which way is up?`, t`Two of you now.`, t`Need a minute.`],
    home: [t`Nap time.`, t`Back to my spot.`, t`Clocking out.`],
  };
}

export function useBlobSpeech(): { line: string | null; say: Say } {
  const lines = useLines();
  const linesNow = useRef(lines);
  const [pick] = useState(() => createLinePicker<LineKind>(RULES));
  const [line, setLine] = useState<string | null>(null);
  const hide = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [say] = useState(
    (): Say =>
      (kind, cardName = null, chance = 1) => {
        const picked = pick(kind, linesNow.current[kind], performance.now(), chance);
        if (picked === null) return;
        const text = picked.replace(NAME, () => cardName ?? '');
        setLine(text);
        clearTimeout(hide.current);
        hide.current = setTimeout(() => setLine(null), 1400 + text.length * 45);
      },
  );

  useEffect(() => {
    linesNow.current = lines;
  });
  useEffect(() => () => clearTimeout(hide.current), []);

  return { line, say };
}
