export interface SafetyPollState {
  readonly baseMs: number;
  readonly liveMs: number;
  readonly feedLive: boolean;
  readonly pingLiveness: boolean;
  readonly listFailures: number;
  readonly ladder: readonly number[];
}

export function safetyPollBase(state: SafetyPollState): number {
  const { baseMs, ladder, listFailures } = state;
  if (listFailures > 0)
    return Math.min(baseMs, ladder[Math.min(listFailures, ladder.length) - 1] ?? baseMs);
  return state.feedLive && state.pingLiveness ? Math.max(state.liveMs, baseMs) : baseMs;
}
