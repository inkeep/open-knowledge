import { type StatHints, sameStatHints } from './asset-model.ts';

export interface SettlingState {
  readonly signature: StatHints;
  readonly sinceMs: number;
}

export type StabilityVerdict =
  | { readonly kind: 'stable'; readonly hints: StatHints; readonly state: SettlingState }
  | { readonly kind: 'settling'; readonly state: SettlingState; readonly lookAgainAtMs: number };

export function observeSettling(
  prev: SettlingState | null,
  stat: StatHints,
  nowMs: number,
  stabilityMs: number,
): StabilityVerdict {
  const unchanged = prev !== null && sameStatHints(prev.signature, stat);
  const state: SettlingState = unchanged ? prev : { signature: stat, sinceMs: nowMs };
  if (unchanged && nowMs - state.sinceMs >= stabilityMs) {
    return { kind: 'stable', hints: stat, state };
  }
  return { kind: 'settling', state, lookAgainAtMs: state.sinceMs + stabilityMs };
}
