import type { Editor } from '@tiptap/core';
import { useSyncExternalStore } from 'react';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { StepRunner } from '@/lib/machines/step-runner';
import {
  activeThreadOf,
  cardFocusRequestOf,
  linkedCommentOf,
  openThreadOf,
  stepThreadSelection,
  THREAD_SELECTION_CLOSED,
  type ThreadCardFocusRequest,
  type ThreadPointerSource,
  type ThreadSelectionEvent,
  type ThreadSelectionEventKind,
  type ThreadSelectionState,
  type ThreadSelectionStateKind,
  threadLeftEvents,
  threadToggle,
} from './machines/thread-selection-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';
import { COMMENT_REVEAL_WAIT_MS } from './reveal-timing';

const OPEN_THREAD_EVENT = 'openknowledge:comment-open-thread';
const LINKED_THREAD_SHOWN_EVENT = 'openknowledge:comment-linked-thread-shown';
const START_EVENT = 'openknowledge:comment-start';

const bus: EventTarget = typeof window === 'undefined' ? new EventTarget() : window;

const selection = new StepRunner(
  {
    initial: THREAD_SELECTION_CLOSED,
    step: stepThreadSelection,
    label: (state: ThreadSelectionState) => state.kind,
  },
  (initial) =>
    trackCommentsTransitions<ThreadSelectionStateKind, ThreadSelectionEventKind>(
      'thread_selection',
      initial,
    ),
);
let activeThreadId: string | null = null;
const activeListeners = new Set<() => void>();

function announceOpenThread(threadId: string | null): void {
  bus.dispatchEvent(new CustomEvent(OPEN_THREAD_EVENT, { detail: threadId }));
}

function select(event: ThreadSelectionEvent): boolean {
  const previous = selection.snapshot();
  const next = selection.send(event);
  if (next === null || next === previous) return false;
  const wasOpen = openThreadOf(previous);
  const active = activeThreadOf(next);
  if (active !== activeThreadId) {
    activeThreadId = active;
    for (const listener of activeListeners) listener();
  }
  const open = openThreadOf(next);
  if (open === wasOpen) return false;
  announceOpenThread(open);
  return true;
}

registerBrainScopeReset(() => {
  select({ kind: 'reset' });
});

export function getActiveThread(): string | null {
  return activeThreadId;
}

export function pointAtThread(source: ThreadPointerSource, threadId: string): void {
  select({ kind: 'pointed', source, threadId });
}

export function releaseThread(source: ThreadPointerSource, threadId: string): void {
  select({ kind: 'released', source, threadId });
}

export function subscribeActiveThread(listener: () => void): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

export function useOpenThread(): string | null {
  return useSyncExternalStore(subscribeOpenThreadChanges, getOpenThread, () => null);
}

function subscribeOpenThreadChanges(listener: () => void): () => void {
  return subscribeOpenThread(() => listener());
}

export function getOpenThread(): string | null {
  return openThreadOf(selection.snapshot());
}

export function emitOpenThread(threadId: string | null): void {
  if (threadId !== null) {
    requestDocPanelTab('comments');
  } else if (!isDesktopPage()) {
    const closedThreadId = getOpenThread();
    if (closedThreadId !== null) cancelThreadCardFocus(closedThreadId);
  }
  if (!select(threadId === null ? { kind: 'closed' } : { kind: 'opened', threadId }))
    announceOpenThread(threadId);
}

export function toggleThread(
  threadId: string,
  open: () => void = () => emitOpenThread(threadId),
): void {
  if (threadToggle(getOpenThread(), threadId) === 'close') emitOpenThread(null);
  else open();
}

export function subscribeOpenThread(onChange: (threadId: string | null) => void): () => void {
  const handler = (event: Event): void => onChange((event as CustomEvent<string | null>).detail);
  bus.addEventListener(OPEN_THREAD_EVENT, handler);
  return () => bus.removeEventListener(OPEN_THREAD_EVENT, handler);
}

export function emitLinkedThreadShown(threadId: string): void {
  bus.dispatchEvent(new CustomEvent<string>(LINKED_THREAD_SHOWN_EVENT, { detail: threadId }));
}

export function subscribeLinkedThreadShown(onShown: (threadId: string) => void): () => void {
  const handler = (event: Event): void => onShown((event as CustomEvent<string>).detail);
  bus.addEventListener(LINKED_THREAD_SHOWN_EVENT, handler);
  return () => bus.removeEventListener(LINKED_THREAD_SHOWN_EVENT, handler);
}

const CARD_FOCUS_REQUEST_MS = 3 * COMMENT_REVEAL_WAIT_MS;

export function requestThreadCardFocus(threadId: string, messageId: string | null = null): void {
  select({
    kind: 'focus-requested',
    threadId,
    messageId,
    until: Date.now() + CARD_FOCUS_REQUEST_MS,
  });
}

export function getLinkedComment(threadId: string): ThreadCardFocusRequest | null {
  return linkedCommentOf(selection.snapshot(), threadId, Date.now());
}

export function getThreadCardFocusRequest({ includeExpired = false } = {}): string | null {
  const snapshot = selection.snapshot();
  return includeExpired
    ? (snapshot.focusRequest?.threadId ?? null)
    : cardFocusRequestOf(snapshot, Date.now());
}

export function takeThreadCardFocusRequest(
  threadId: string,
  { waitForDisplay = false } = {},
): boolean {
  if (getThreadCardFocusRequest() !== threadId) return false;
  select({ kind: 'focus-taken', threadId, waitForDisplay });
  return true;
}

export function cancelThreadCardFocus(threadId: string): void {
  select({ kind: 'focus-dropped', threadId });
}

export function forgetThread(threadId: string): void {
  for (const event of threadLeftEvents(selection.snapshot(), threadId)) select(event);
}

export function emitStartComment(origin: Editor): void {
  bus.dispatchEvent(new CustomEvent(START_EVENT, { detail: origin }));
}

export function subscribeStartComment(editor: Editor, onStart: () => void): () => void {
  const handler = (event: Event): void => {
    if ((event as CustomEvent<Editor>).detail === editor) onStart();
  };
  bus.addEventListener(START_EVENT, handler);
  return () => bus.removeEventListener(START_EVENT, handler);
}
