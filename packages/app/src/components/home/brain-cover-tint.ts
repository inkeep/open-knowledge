import {
  colorFromSeed,
  HUMAN_COLORS,
  humanCaretColor,
} from '@inkeep/openknowledge-core/utils/identity';
import type { CSSProperties } from 'react';

type BrainCoverStyle = CSSProperties & Record<'--brain-cover' | '--brain-ink', string>;

export function brainCoverStyle(seed: string): BrainCoverStyle {
  const cover = colorFromSeed(seed, HUMAN_COLORS);
  return { '--brain-cover': cover, '--brain-ink': humanCaretColor(cover) };
}
