import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import * as Y from 'yjs';
import { readRelativePosition } from './peer-relative-position';

export const CARET_LABEL_VISIBLE_MS = 3_000;

interface AwarenessLike {
  readonly clientID: number;
  getStates(): Map<number, Record<string, unknown>>;
  on(event: 'update', listener: (change: AwarenessChange) => void): void;
  off(event: 'update', listener: (change: AwarenessChange) => void): void;
}

interface LocalAwarenessLike {
  setLocalStateField(field: string, value: unknown): void;
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

const hideTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

const ACTIVE_SELECTION_CLASS = 'has-active-selection';

function matchingLabels(user: Pick<AwarenessUser, 'name'>): Element[] {
  if (
    !document.getElementsByClassName('collaboration-cursor__label').item(0) &&
    !document.getElementsByClassName('cm-ySelectionInfo').item(0)
  ) {
    return [];
  }
  return Array.from(
    document.querySelectorAll('.collaboration-cursor__label, .cm-ySelectionInfo'),
  ).filter((label) => label.textContent === user.name);
}

export function revealCaretLabels(user: Pick<AwarenessUser, 'name'>): void {
  for (const label of matchingLabels(user)) {
    revealCaretLabel(label);
  }
}

export function revealCaretLabel(label: Element): void {
  label.classList.remove('is-temporarily-visible');
  void (label as HTMLElement).offsetWidth;
  label.classList.add('is-temporarily-visible');
  const pending = hideTimers.get(label);
  if (pending !== undefined) clearTimeout(pending);
  hideTimers.set(
    label,
    setTimeout(() => {
      label.classList.remove('is-temporarily-visible');
      hideTimers.delete(label);
    }, CARET_LABEL_VISIBLE_MS),
  );
}

function setSelectionLabelVisibility(
  user: Pick<AwarenessUser, 'name'>,
  hasActiveSelection: boolean,
): void {
  for (const label of matchingLabels(user)) {
    const pending = hideTimers.get(label);
    if (pending !== undefined) {
      clearTimeout(pending);
      hideTimers.delete(label);
    }
    if (hasActiveSelection) {
      label.classList.add(ACTIVE_SELECTION_CLASS);
      label.classList.remove('is-temporarily-visible');
      continue;
    }
    label.classList.add('is-temporarily-visible');
    label.classList.remove(ACTIVE_SELECTION_CLASS);
    hideTimers.set(
      label,
      setTimeout(() => {
        label.classList.remove('is-temporarily-visible');
        hideTimers.delete(label);
      }, CARET_LABEL_VISIBLE_MS),
    );
  }
}

function awarenessUser(state: Record<string, unknown> | undefined): AwarenessUser | null {
  const user = state?.user;
  if (typeof user !== 'object' || user === null) return null;
  const name = (user as Record<string, unknown>).name;
  if (typeof name !== 'string') return null;
  return user as AwarenessUser;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasRangeSelection(state: Record<string, unknown>): boolean {
  if (!isRecord(state.cursor)) return false;
  const anchor = readRelativePosition(state.cursor.anchor);
  const head = readRelativePosition(state.cursor.head);
  if (anchor === null || head === null) return false;
  return !Y.compareRelativePositions(anchor, head);
}

export function bindTemporaryCaretLabels(awareness: AwarenessLike): () => void {
  const pendingFrames = new Set<number>();
  const onUpdate = ({ added, updated }: AwarenessChange) => {
    const states = awareness.getStates();
    for (const clientId of [...added, ...updated]) {
      if (clientId === awareness.clientID) continue;
      const state = states.get(clientId);
      const user = awarenessUser(state);
      if (!user) continue;
      const hasActiveSelection = state ? hasRangeSelection(state) : false;
      setSelectionLabelVisibility(user, hasActiveSelection);
      queueMicrotask(() => setSelectionLabelVisibility(user, hasActiveSelection));
      const frame = requestAnimationFrame(() => {
        pendingFrames.delete(frame);
        setSelectionLabelVisibility(user, hasActiveSelection);
      });
      pendingFrames.add(frame);
    }
  };
  awareness.on('update', onUpdate);
  return () => {
    awareness.off('update', onUpdate);
    for (const frame of pendingFrames) cancelAnimationFrame(frame);
    pendingFrames.clear();
  };
}

export function bindCaretClickActivity(
  editorElement: HTMLElement,
  awareness: LocalAwarenessLike,
): () => void {
  let pendingFrame: number | null = null;
  const onPointerDown = () => {
    if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = null;
      awareness.setLocalStateField('cursorActivityAt', Date.now());
    });
  };
  editorElement.addEventListener('pointerdown', onPointerDown);
  return () => {
    editorElement.removeEventListener('pointerdown', onPointerDown);
    if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
  };
}
