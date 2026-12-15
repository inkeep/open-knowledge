export type Holiday = 'halloween' | 'christmas';

interface Window {
  readonly holiday: Holiday;
  readonly month: number;
  readonly from: number;
  readonly to: number;
}

const WINDOWS: readonly Window[] = [
  { holiday: 'halloween', month: 9, from: 17, to: 31 },
  { holiday: 'christmas', month: 11, from: 10, to: 26 },
];

export function holidayOn(date: Date): Holiday | null {
  const month = date.getMonth();
  const day = date.getDate();
  return WINDOWS.find((w) => w.month === month && day >= w.from && day <= w.to)?.holiday ?? null;
}
