import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { EditorView as PmEditorView } from '@tiptap/pm/view';
import { relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import { useEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { readRelativePosition } from '@/editor/peer-relative-position';
import { isReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { runScrollNavigation } from '@/editor/scroll-restore-coordination';
import { editorVisibleBand } from '@/editor/utils/editor-visible-region';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { publishFollow } from './follow-target-store';
import type { AwarenessUser } from './identity.ts';
import type { HumanParticipant } from './participant-model.ts';

export interface FollowTarget {
  clientId: number;
  user: AwarenessUser;
  currentDoc: string | null;
  lastActiveAt: number;
}

interface UseCollaboratorFollowArgs {
  enabled?: boolean;
  activeProvider: HocuspocusProvider | null;
  systemProvider: HocuspocusProvider | null;
  activeDocName: string | null;
  openDocument: (docName: string) => void;
}

export const FOLLOW_CONNECTION_GRACE_MS = 5_000;

function clearMissingConnectionTimer(ref: { current: ReturnType<typeof setTimeout> | null }): void {
  if (ref.current === null) return;
  clearTimeout(ref.current);
  ref.current = null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseUser(value: unknown): AwarenessUser | null {
  if (!isRecord(value)) return null;
  if (
    value.type !== 'human' ||
    typeof value.name !== 'string' ||
    typeof value.color !== 'string' ||
    typeof value.tabId !== 'string'
  ) {
    return null;
  }
  return value as unknown as AwarenessUser;
}

function parseSystemConnection(
  clientId: number,
  state: Record<string, unknown>,
): FollowTarget | null {
  if (!isRecord(state.humanPresence)) return null;
  const presence = state.humanPresence;
  const user = parseUser(presence.user);
  if (!user) return null;
  return {
    clientId,
    user,
    currentDoc: typeof presence.currentDoc === 'string' ? presence.currentDoc : null,
    lastActiveAt: asTimestamp(presence.lastActiveAt),
  };
}

export function selectFollowConnection(
  states: Map<number, Record<string, unknown>>,
  target: FollowTarget,
): FollowTarget | null {
  const matches: FollowTarget[] = [];
  for (const [clientId, state] of states) {
    const connection = parseSystemConnection(clientId, state);
    if (!connection) continue;
    const samePerson = target.user.principalId
      ? connection.user.principalId === target.user.principalId
      : connection.user.tabId === target.user.tabId;
    if (samePerson) matches.push(connection);
  }
  if (matches.length === 0) return null;
  return matches.reduce((mostRecent, connection) => {
    if (connection.lastActiveAt > mostRecent.lastActiveAt) return connection;
    if (
      connection.lastActiveAt === mostRecent.lastActiveAt &&
      connection.clientId < mostRecent.clientId
    ) {
      return connection;
    }
    return mostRecent;
  });
}

function findTabState(
  states: Map<number, Record<string, unknown>>,
  tabId: string,
): [number, Record<string, unknown>] | null {
  for (const [clientId, state] of states) {
    const user = parseUser(state.user);
    if (user?.tabId === tabId) return [clientId, state];
  }
  return null;
}

function elementAtPos(view: PmEditorView, pos: number): HTMLElement | null {
  try {
    const domRef = view.domAtPos(pos);
    const node = domRef.node;
    const raw =
      node.nodeType === Node.TEXT_NODE
        ? node.parentElement
        : (node.childNodes[domRef.offset] ?? node);
    return raw instanceof HTMLElement ? raw : (raw?.parentElement ?? null);
  } catch {
    return null;
  }
}

function scrollWysiwygCursor(docName: string, pos: number, force: boolean): boolean {
  const editor = getEditorForDoc(docName);
  const view = editor ? getEditorView(editor) : null;
  if (!editor || !view) return false;
  const clamped = Math.max(0, Math.min(pos, Math.max(0, view.state.doc.content.size - 1)));
  let coords: { top: number; bottom: number };
  try {
    const measured = view.coordsAtPos(clamped);
    if (!measured) return false;
    coords = measured;
  } catch {
    return false;
  }
  const visible = editorVisibleBand(editor, clamped);
  if (!force && coords.top >= visible.top && coords.bottom <= visible.bottom) return true;
  const target = elementAtPos(view, clamped);
  if (!target) return false;
  return runScrollNavigation(docName, 'collaborator-follow', () => {
    target.scrollIntoView({ block: 'center', behavior: smoothScrollBehavior() });
  });
}

interface YSyncState {
  readonly doc?: Y.Doc;
  readonly type?: Y.XmlFragment;
  readonly binding?: { readonly mapping: Parameters<typeof relativePositionToAbsolutePosition>[3] };
}

export function remoteCaretPosition(
  view: PmEditorView,
  state: Record<string, unknown>,
): number | null {
  if (!isRecord(state.cursor)) return null;
  const head = readRelativePosition(state.cursor.head);
  if (!head) return null;
  const sync = ySyncPluginKey.getState(view.state) as YSyncState | undefined;
  if (!sync?.doc || !sync.type || !sync.binding) return null;
  return relativePositionToAbsolutePosition(sync.doc, sync.type, head, sync.binding.mapping);
}

function scrollToFollowTarget(
  provider: HocuspocusProvider,
  docName: string,
  tabId: string,
  force: boolean,
): boolean {
  const awareness = provider.awareness;
  if (!awareness) return false;
  const match = findTabState(awareness.getStates() as Map<number, Record<string, unknown>>, tabId);
  if (!match) return false;
  const editor = getEditorForDoc(docName);
  const view = editor ? getEditorView(editor) : null;
  if (!view) return false;
  const head = remoteCaretPosition(view, match[1]);
  if (head === null) return false;
  return scrollWysiwygCursor(docName, head, force);
}

export function useCollaboratorFollow({
  enabled = true,
  activeProvider,
  systemProvider,
  activeDocName,
  openDocument,
}: UseCollaboratorFollowArgs): {
  target: FollowTarget | null;
  startFollowing: (participant: HumanParticipant) => void;
  stopFollowing: () => void;
} {
  const [target, setTarget] = useState<FollowTarget | null>(null);
  const pendingDocRef = useRef<string | null>(null);
  const pendingNavigationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const missingConnectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openDocumentRef = useRef(openDocument);
  const targetRef = useRef(target);
  const targetIdentity = target ? (target.user.principalId ?? `tab:${target.user.tabId}`) : null;

  useEffect(() => {
    openDocumentRef.current = openDocument;
  }, [openDocument]);

  useEffect(() => {
    targetRef.current = target;
  }, [target]);

  useEffect(() => () => publishFollow(null), []);
  useEffect(() => {
    if (!enabled) setTarget(null);
  }, [enabled]);

  const stopFollowing = () => {
    clearMissingConnectionTimer(missingConnectionTimerRef);
    if (pendingNavigationTimerRef.current !== null) {
      clearTimeout(pendingNavigationTimerRef.current);
      pendingNavigationTimerRef.current = null;
    }
    pendingDocRef.current = null;
    setTarget(null);
  };

  useEffect(() => {
    publishFollow(target ? { target, stop: stopFollowing } : null);
  });

  const startFollowing = (participant: HumanParticipant) => {
    if (!enabled || (activeProvider !== null && isReadOnlyDocumentProvider(activeProvider))) return;
    clearMissingConnectionTimer(missingConnectionTimerRef);
    setTarget((current) => {
      const samePerson = current?.user.principalId
        ? current.user.principalId === participant.user.principalId
        : current?.user.tabId === participant.user.tabId;
      if (samePerson) return null;
      return {
        clientId: participant.clientId,
        user: participant.user,
        currentDoc: participant.currentDoc,
        lastActiveAt: participant.lastActiveAt,
      };
    });
  };

  useEffect(
    () => () => {
      clearMissingConnectionTimer(missingConnectionTimerRef);
      if (pendingNavigationTimerRef.current !== null) {
        clearTimeout(pendingNavigationTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!targetIdentity) return;
    const cancel = () => {
      clearMissingConnectionTimer(missingConnectionTimerRef);
      if (pendingNavigationTimerRef.current !== null) {
        clearTimeout(pendingNavigationTimerRef.current);
        pendingNavigationTimerRef.current = null;
      }
      pendingDocRef.current = null;
      setTarget(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      const element = event.target instanceof Element ? event.target : null;
      if (element?.closest('[data-presence-badge="human"], [data-follow-pill]')) return;
      cancel();
    };
    const onKeyDown = () => cancel();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('wheel', cancel, { capture: true, passive: true });
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('wheel', cancel, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [targetIdentity]);

  useEffect(() => {
    const awareness = systemProvider?.awareness;
    if (!targetIdentity || !awareness) return;
    const refresh = () => {
      const currentTarget = targetRef.current;
      if (!currentTarget) return;
      const connection = selectFollowConnection(
        awareness.getStates() as Map<number, Record<string, unknown>>,
        currentTarget,
      );
      if (!connection) {
        if (missingConnectionTimerRef.current === null) {
          missingConnectionTimerRef.current = setTimeout(() => {
            missingConnectionTimerRef.current = null;
            pendingDocRef.current = null;
            setTarget(null);
          }, FOLLOW_CONNECTION_GRACE_MS);
        }
        return;
      }
      clearMissingConnectionTimer(missingConnectionTimerRef);
      setTarget((current) => {
        if (!current) return null;
        if (
          current.clientId === connection.clientId &&
          current.user.tabId === connection.user.tabId &&
          current.currentDoc === connection.currentDoc &&
          current.lastActiveAt === connection.lastActiveAt
        ) {
          return current;
        }
        return connection;
      });
      const nextDoc = connection.currentDoc;
      if (nextDoc && nextDoc !== activeDocName) {
        if (pendingDocRef.current !== nextDoc) {
          pendingDocRef.current = nextDoc;
          if (pendingNavigationTimerRef.current !== null) {
            clearTimeout(pendingNavigationTimerRef.current);
          }
          pendingNavigationTimerRef.current = setTimeout(() => {
            pendingNavigationTimerRef.current = null;
            if (pendingDocRef.current === nextDoc && targetRef.current) {
              openDocumentRef.current(nextDoc);
            }
          }, 0);
        }
      } else {
        if (pendingNavigationTimerRef.current !== null) {
          clearTimeout(pendingNavigationTimerRef.current);
          pendingNavigationTimerRef.current = null;
        }
        pendingDocRef.current = null;
      }
    };
    refresh();
    awareness.on('change', refresh);
    return () => awareness.off('change', refresh);
  }, [activeDocName, systemProvider, targetIdentity]);

  const targetTabId = target?.user.tabId ?? null;
  const targetDoc = target?.currentDoc ?? null;
  useEffect(() => {
    const awareness = activeProvider?.awareness;
    if (
      !awareness ||
      !activeProvider ||
      !targetTabId ||
      !targetDoc ||
      targetDoc !== activeDocName
    ) {
      return;
    }
    let disposed = false;
    let force = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let frame: number | null = null;
    const attempt = () => {
      frame = null;
      if (disposed) return;
      if (scrollToFollowTarget(activeProvider, targetDoc, targetTabId, force)) force = false;
    };
    const schedule = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(attempt);
    };
    const retry = (delay: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        schedule();
      }, delay);
      timers.add(timer);
    };
    schedule();
    retry(100);
    retry(300);
    retry(700);
    awareness.on('change', schedule);
    activeProvider.on('synced', schedule);
    const unsubscribeEditors = subscribeEditorRegistry(schedule);
    return () => {
      disposed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      awareness.off('change', schedule);
      activeProvider.off('synced', schedule);
      unsubscribeEditors();
    };
  }, [activeDocName, activeProvider, targetDoc, targetTabId]);

  return { target, startFollowing, stopFollowing };
}
