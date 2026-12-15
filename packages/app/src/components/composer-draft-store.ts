import { storageName } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import {
  type BrowserStorageScope,
  localItem,
  type StoredItem,
} from '@/lib/browser-storage/web-storage';
import { brainStorageScope, pageAccountForStorage, subscribePageBrain } from '@/lib/storage-scope';

const DRAFT_BASE = 'ask-ai-draft-v2';
const SIGNED_OUT_DRAFT_NAME = 'ok-ask-ai-draft-v2';

interface ComposerDraftState {
  readonly doc: JSONContent | null;
  readonly dismissed: boolean;
}

const EMPTY: ComposerDraftState = { doc: null, dismissed: false };

interface DraftPlace {
  readonly owner: string;
  readonly item: StoredItem;
}

function draftScope(): { base: string; scope: BrowserStorageScope } | undefined {
  const page = pageAccountForStorage();
  if (page === undefined) return undefined;
  const brain = brainStorageScope();
  if (brain !== undefined) return { base: DRAFT_BASE, scope: brain };
  if (page.signedIn) return { base: DRAFT_BASE, scope: { per: 'account', account: page.account } };
  return {
    base: SIGNED_OUT_DRAFT_NAME,
    scope: { per: 'app', because: 'a draft typed while signed out belongs to no account' },
  };
}

function draftPlace(): DraftPlace | null {
  const at = draftScope();
  if (at === undefined) return null;
  const owner = storageName(at.base, at.scope);
  const item = localItem(at.base, at.scope);
  return owner === undefined || item === undefined ? null : { owner, item };
}

interface LoadedDraft {
  readonly place: DraftPlace | null;
  readonly state: ComposerDraftState;
}

// precedent #project-scope-as-one-unit app-wide: mirrors the stored Ask AI draft of whichever brain is shown, re-read when the brain changes.
let loaded: LoadedDraft | null = null;
const listeners = new Set<() => void>();

function load(place: DraftPlace | null): ComposerDraftState {
  const raw = place?.item.read() ?? null;
  if (!raw) return EMPTY;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY;
    return { doc: parsed as JSONContent, dismissed: false };
  } catch (err) {
    console.warn('failed to parse stored draft — clearing', err);
    return EMPTY;
  }
}

function ensureLoaded(): LoadedDraft {
  const place = draftPlace();
  if (loaded === null || loaded.place?.owner !== place?.owner)
    loaded = { place, state: load(place) };
  return loaded;
}

function persistDoc(place: DraftPlace | null, doc: JSONContent | null): void {
  if (composerDocHasContent(doc)) place?.item.write(JSON.stringify(doc));
  else place?.item.remove();
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function getComposerDraft(): ComposerDraftState {
  return ensureLoaded().state;
}

export function setComposerDraftDoc(doc: JSONContent | null): void {
  const next = composerDocHasContent(doc) ? doc : null;
  const { place, state } = ensureLoaded();
  loaded = { place, state: { ...state, doc: next } };
  persistDoc(place, next);
  notify();
}

export function setComposerDismissed(dismissed: boolean): void {
  const { place, state } = ensureLoaded();
  if (state.dismissed === dismissed) return;
  loaded = { place, state: { ...state, dismissed } };
  notify();
}

export function clearComposerDraft(): void {
  setComposerDraftDoc(null);
}

export function subscribeComposerDraft(listener: () => void): () => void {
  listeners.add(listener);
  const stopBrain = subscribePageBrain(listener);
  return () => {
    listeners.delete(listener);
    stopBrain();
  };
}

export function __resetComposerDraftForTests(): void {
  loaded = null;
}
