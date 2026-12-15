import { expect, onTestFinished, vi } from 'vitest';

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

type SavedCheckState = 'shown' | 'hidden' | 'absent';

export interface SettingsRowMoment {
  readonly status: string;
  readonly said: string;
  readonly wordsVisible: boolean;
  readonly check: SavedCheckState;
  readonly checkBox: Box | null;
  readonly row: Box;
  readonly control: Box | null;
}

export interface SettingsRowRecord {
  readonly moments: SettingsRowMoment[];
  readonly statusNodes: Set<Element>;
}

export function boxOf(element: Element): Box {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
}

export function settingsRowOf(label: string): HTMLElement | null {
  const name = [...document.querySelectorAll('[data-slot="field-label"]')].find(
    (element) => element.textContent === label,
  );
  const row = name?.closest('[data-slot="field"]');
  return row instanceof HTMLElement ? row : null;
}

export function rowStatusNodeOf(row: Element): Element | null {
  return row.querySelector('[data-status]');
}

export function savedCheckOf(row: Element): Element | null {
  return row.querySelector('[data-slot="settings-saved-check"]');
}

function savedCheckState(row: Element): SavedCheckState {
  const check = savedCheckOf(row);
  if (check === null) return 'absent';
  for (const animation of check.getAnimations()) animation.finish();
  return check.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    ? 'shown'
    : 'hidden';
}

function hasVisibleWords(node: Element): boolean {
  const { width, height } = node.getBoundingClientRect();
  return (node.textContent ?? '') !== '' && width > 1 && height > 1;
}

function sameState(a: SettingsRowMoment | undefined, b: SettingsRowMoment): boolean {
  return (
    a !== undefined &&
    a.status === b.status &&
    a.said === b.said &&
    a.wordsVisible === b.wordsVisible &&
    a.check === b.check
  );
}

export function recordSettingsRow(
  label: string,
  control?: () => Element | null,
): SettingsRowRecord {
  const moments: SettingsRowMoment[] = [];
  const statusNodes = new Set<Element>();
  const read = () => {
    const row = settingsRowOf(label);
    const node = row === null ? null : rowStatusNodeOf(row);
    if (row === null || node === null) return;
    statusNodes.add(node);
    const shownControl = control?.() ?? null;
    const check = savedCheckState(row);
    const checkElement = savedCheckOf(row);
    const moment: SettingsRowMoment = {
      status: node.getAttribute('data-status') ?? '',
      said: node.textContent ?? '',
      wordsVisible: hasVisibleWords(node),
      check,
      checkBox: checkElement === null ? null : boxOf(checkElement),
      row: boxOf(row),
      control: shownControl === null ? null : boxOf(shownControl),
    };
    if (!sameState(moments.at(-1), moment)) moments.push(moment);
  };
  const observer = new MutationObserver(read);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-status'],
  });
  onTestFinished(() => observer.disconnect());
  read();
  return { moments, statusNodes };
}

export type SettingsRowState = Pick<
  SettingsRowMoment,
  'status' | 'said' | 'wordsVisible' | 'check'
>;

export const ROW_AT_REST: SettingsRowState = {
  status: 'idle',
  said: '',
  wordsVisible: false,
  check: 'hidden',
};

export const ROW_SAVED: SettingsRowState = {
  status: 'saved',
  said: '',
  wordsVisible: false,
  check: 'shown',
};

export function statesOf(moments: readonly SettingsRowMoment[]): SettingsRowState[] {
  return moments.map(({ status, said, wordsVisible, check }) => ({
    status,
    said,
    wordsVisible,
    check,
  }));
}

export async function untilSaved(record: SettingsRowRecord): Promise<void> {
  await vi.waitFor(() => expect(record.moments.map((moment) => moment.status)).toContain('saved'));
}

function endsSavedWindow(state: SettingsRowState | undefined): boolean {
  return (
    state !== undefined &&
    state.status === 'idle' &&
    state.said === '' &&
    !state.wordsVisible &&
    state.check !== 'shown'
  );
}

export function statesBeforeSavedWindowEnds(
  moments: readonly SettingsRowMoment[],
): SettingsRowState[] {
  const states = statesOf(moments);
  return states.at(-2)?.status === 'saved' && endsSavedWindow(states.at(-1))
    ? states.slice(0, -1)
    : states;
}
