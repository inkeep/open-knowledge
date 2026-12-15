import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import { baseWithTail, localItemsWithBase } from '@/lib/browser-storage/scoped-names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope } from '@/lib/storage-scope';
import { getAgentThreadClient } from './thread-client';
import { threadHasUserMessage } from './thread-event-model';

const THREAD_DRAFTS_BASE = 'agent-chat-drafts-v1';
const SAVE_DELAY_MS = 400;
export const KEPT_THREAD_DRAFTS = 50;
export const THREAD_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const storedThreadDraftSchema = z.object({
  savedAt: z.number(),
  leftInUnsentChat: z.literal(true).optional(),
  doc: z.looseObject({ type: z.literal('doc') }),
});
type StoredThreadDraft = z.infer<typeof storedThreadDraftSchema>;

export interface ThreadDraftPlace {
  readonly scope: ScopedStorageScope;
  readonly threadId: string;
}

export function threadDraftPlace(threadId: string): ThreadDraftPlace | null {
  const scope = brainStorageScope();
  return scope === undefined ? null : { scope, threadId };
}

function itemAt(place: ThreadDraftPlace): StoredItem | undefined {
  return localItem(baseWithTail(THREAD_DRAFTS_BASE, [place.threadId]), place.scope);
}

function readStored(item: StoredItem): StoredThreadDraft | null {
  const raw = item.read();
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = storedThreadDraftSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isFresh(draft: StoredThreadDraft, now: number): boolean {
  return now - draft.savedAt < THREAD_DRAFT_MAX_AGE_MS;
}

function pruneThreadDrafts(scope: ScopedStorageScope, now: number): void {
  const kept: { item: StoredItem; savedAt: number }[] = [];
  for (const { item } of localItemsWithBase(THREAD_DRAFTS_BASE, scope)) {
    const draft = readStored(item);
    if (draft === null || !isFresh(draft, now)) item.remove();
    else kept.push({ item, savedAt: draft.savedAt });
  }
  kept.sort((left, right) => right.savedAt - left.savedAt);
  for (const { item } of kept.slice(KEPT_THREAD_DRAFTS - 1)) item.remove();
}

export function saveStoredThreadDraft(
  place: ThreadDraftPlace,
  doc: JSONContent,
  options: { readonly leftInUnsentChat?: true; readonly now?: number } = {},
): void {
  const item = itemAt(place);
  if (item === undefined) return;
  if (!composerDocHasContent(doc)) {
    item.remove();
    return;
  }
  const now = options.now ?? Date.now();
  const record: StoredThreadDraft = storedThreadDraftSchema.parse({
    savedAt: now,
    ...(options.leftInUnsentChat === undefined ? {} : { leftInUnsentChat: true }),
    doc,
  });
  if (item.read() === null) pruneThreadDrafts(place.scope, now);
  if (!item.write(JSON.stringify(record)))
    console.warn('[thread-draft-storage] the browser refused to save a chat draft', {
      threadId: place.threadId,
    });
}

export function loadStoredThreadDraft(threadId: string, now = Date.now()): JSONContent | null {
  const place = threadDraftPlace(threadId);
  const item = place === null ? undefined : itemAt(place);
  if (item === undefined) return null;
  const draft = readStored(item);
  if (draft === null) return null;
  if (isFresh(draft, now)) return draft.doc;
  item.remove();
  return null;
}

export function adoptDraftLeftInUnsentChat(threadId: string): JSONContent | null {
  const place = threadDraftPlace(threadId);
  if (place === null) return null;
  const client = getAgentThreadClient();
  const now = Date.now();
  let newest: { item: StoredItem; draft: StoredThreadDraft } | null = null;
  for (const { item, tail } of localItemsWithBase(THREAD_DRAFTS_BASE, place.scope)) {
    const draft = readStored(item);
    const leftThreadId = tail[0];
    if (draft?.leftInUnsentChat !== true || !isFresh(draft, now)) continue;
    if (
      leftThreadId === undefined ||
      leftThreadId === threadId ||
      client.getThread(leftThreadId) !== null
    )
      continue;
    if (newest === null || draft.savedAt > newest.draft.savedAt) newest = { item, draft };
  }
  if (newest === null) return null;
  newest.item.remove();
  saveStoredThreadDraft(place, newest.draft.doc, { now });
  return newest.draft.doc;
}

export function forgetStoredThreadDraft(threadId: string): void {
  const place = threadDraftPlace(threadId);
  if (place !== null) itemAt(place)?.remove();
}

interface ComposerDraftSeen {
  readonly place: ThreadDraftPlace;
  readonly doc: JSONContent;
}

export function useThreadDraftAutosave(threadId: string): (doc: JSONContent) => void {
  const latest = useRef<ComposerDraftSeen | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const saveUnsaved = () => {
      if (timer.current === null) return;
      clearTimeout(timer.current);
      timer.current = null;
      if (latest.current !== null) saveStoredThreadDraft(latest.current.place, latest.current.doc);
    };
    const saveAsPageLeaves = () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const seen = latest.current;
      if (seen === null) return;
      const model = getAgentThreadClient().getThreadModel(seen.place.threadId);
      const unsent = model === null || !threadHasUserMessage(model);
      saveStoredThreadDraft(seen.place, seen.doc, unsent ? { leftInUnsentChat: true } : {});
    };
    window.addEventListener('pagehide', saveAsPageLeaves);
    return () => {
      window.removeEventListener('pagehide', saveAsPageLeaves);
      saveUnsaved();
    };
  }, []);
  return (doc) => {
    const place = threadDraftPlace(threadId);
    if (place === null) return;
    latest.current = { place, doc };
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      saveStoredThreadDraft(place, doc);
    }, SAVE_DELAY_MS);
  };
}
