import type { KeyboardEvent, RefObject } from 'react';

const ENTRY_SELECTOR = '[data-notification-entry]';
export const ROW_SELECTOR = '[data-inbox-row]';

export function focusFirstEntry(
  rows: Iterable<HTMLElement>,
  fallback: RefObject<HTMLElement | null>,
): void {
  for (const row of rows) {
    const entry = row.querySelector<HTMLElement>(ENTRY_SELECTOR);
    if (entry === null) continue;
    entry.focus();
    return;
  }
  fallback.current?.focus();
}

export function moveEntryFocus(event: KeyboardEvent<HTMLElement>): void {
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ROW_SELECTOR));
  const focused = document.activeElement;
  const focusedRow = rows.find((row) => focused !== null && row.contains(focused));
  const entries = rows.flatMap((row) => {
    const entry = row.querySelector<HTMLElement>(ENTRY_SELECTOR);
    return entry === null ? [] : [{ row, entry }];
  });
  if (entries.length === 0) return;
  const last = entries.length - 1;
  const at = focusedRow === undefined ? -1 : rows.indexOf(focusedRow);
  const after = entries.findIndex(({ row }) => rows.indexOf(row) > at);
  const before = entries.findLastIndex(({ row }) => rows.indexOf(row) < at);
  const target =
    event.key === 'ArrowDown'
      ? after === -1
        ? null
        : after
      : event.key === 'ArrowUp'
        ? at === -1
          ? last
          : before === -1
            ? null
            : before
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? last
            : null;
  const next = target === null ? undefined : entries[target]?.entry;
  if (next === undefined || next === focused) return;
  event.preventDefault();
  next.focus();
}
