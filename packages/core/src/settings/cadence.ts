export const ACCOUNT_SETTINGS_POLL_MS = 300_000;

const POLL_JITTER_FLOOR = 0.8;
const POLL_JITTER_SPAN = 0.4;

export function accountSettingsPollDelayMs(random: () => number = Math.random): number {
  return ACCOUNT_SETTINGS_POLL_MS * (POLL_JITTER_FLOOR + random() * POLL_JITTER_SPAN);
}
