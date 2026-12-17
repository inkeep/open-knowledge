/**
 * Module-level editor cache that survives React unmount, SPA navigation, Activity mode flips,
 * StrictMode double-invoke and HMR, per precedent #editor-cache-and-chunked-render(editor-cache-reparent): mount reparents, park detaches without
 * destroying, and evict is the only path that destroys the provider and Y.Doc.
 */

/**
 * STOP: this module must not call `editor.mount()` or `editor.unmount()`.
 * `@tiptap/extension-drag-handle` captures the editor ref in a plugin closure and reads
 * `editor.view.dom.parentElement` from its `view()` callback, which hits TipTap's throwing proxy
 * while the replacement `EditorView` is mid-construction. Reparent `editor.editorView.dom`.
 */

import type { Compartment } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import type { Editor } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { listedDocumentEditorKind } from '@/components/document-editor-kind';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { collaborationSessionFor } from '@/lib/collaboration-session';
import { registerEditorCountsForDiagnostics } from '@/lib/local-diagnostics/page-lifecycle';
import { mark } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';
import {
  destroyEditor,
  type EditorTeardownCause,
  recordEditorTeardownCause,
} from './editor-teardown';
import { unregisterFullPageCmView } from './full-page-cm-views';
import { getMountId } from './mount-id-registry';
import { invalidateMountPromise } from './mount-promise';
import { scrollSuppressionHolder } from './scroll-restore-coordination';

export function readEditorUndoManager(editor: Editor): { restore?: unknown } | null {
  try {
    const state = editor.state;
    const pluginState = yUndoPluginKey.getState(state) as
      | { undoManager?: { restore?: unknown } }
      | null
      | undefined;
    return pluginState?.undoManager ?? null;
  } catch (err) {
    mark('ok/cache/undo-manager-read-failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

const CACHE_ENABLED = true;

export const MAX_CACHE = readNumericOverride('MAX_CACHE', 10);

const VIEW_COUNT_CACHE_THRESHOLD = readNumericOverride('VIEW_COUNT_CACHE_THRESHOLD', 50);

const BYTES_CACHE_THRESHOLD = readNumericOverride('BYTES_CACHE_THRESHOLD', 8_000_000);

interface SizeStats {
  viewCount: number;
  bytes: number;
}

export function shouldCacheEditor(stats: SizeStats): boolean {
  if (stats.viewCount > 0 && stats.viewCount >= VIEW_COUNT_CACHE_THRESHOLD) return false;
  if (stats.bytes > BYTES_CACHE_THRESHOLD) return false;
  return true;
}

export interface TiptapCacheEntry {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
  scrollTop: number;
  hadFocus: boolean;
  activeMountKey: string | null;
  parkingNode: HTMLElement | null;
  __uncached?: boolean;
}

export interface CmCacheEntry {
  view: EditorView;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
  /**
   * Stored on the entry — NOT held per React component — because the view is cached and reparented
   * across Activity flips while its consuming `SourceEditor` component remounts (precedent #editor-cache-and-chunked-render(editor-cache-reparent)).
   */
  themeCompartment: Compartment;
  wordWrapCompartment: Compartment;
  placeholderCompartment: Compartment;
  undoManager?: Y.UndoManager;
  scrollTop: number;
  hadFocus: boolean;
  activeMountKey: string | null;
  parkingNode: HTMLElement | null;
  __uncached?: boolean;
}

interface TiptapFactoryResult {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}

type TiptapFactory = (container: HTMLElement) => TiptapFactoryResult;

interface CmFactoryResult {
  view: EditorView;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
  undoManager?: Y.UndoManager;
  themeCompartment: Compartment;
  wordWrapCompartment: Compartment;
  placeholderCompartment: Compartment;
}

type CmFactory = (container: HTMLElement) => CmFactoryResult;

interface MountTiptapParams {
  documentPath: string;
  container: HTMLElement;
  factory: TiptapFactory;
  sizeStats?: SizeStats;
}

interface MountCmParams {
  documentPath: string;
  container: HTMLElement;
  factory: CmFactory;
  sizeStats?: SizeStats;
}

const tiptapCache = new Map<string, TiptapCacheEntry>();
const cmCache = new Map<string, CmCacheEntry>();

registerEditorCountsForDiagnostics(() => ({ visual: tiptapCache.size, source: cmCache.size }));

export type RenameSelectionJSON =
  | { type: 'text'; anchor: number; head: number }
  | { type: 'node'; from: number };

export interface RenameSnapshot {
  html: string;
  scrollTop: number;
  selection: RenameSelectionJSON | null;
}

const renameSnapshotStore = new Map<string, RenameSnapshot>();

export function storeRenameSnapshot(toDocumentPath: string, snapshot: RenameSnapshot): void {
  if (renameSnapshotStore.size >= MAX_CACHE) {
    const oldest = renameSnapshotStore.keys().next().value;
    if (oldest !== undefined) renameSnapshotStore.delete(oldest);
  }
  renameSnapshotStore.set(toDocumentPath, snapshot);
  mark('ok/cache/snapshot-stored', {
    toDocumentPath,
    htmlBytes: snapshot.html.length,
    hasScroll: snapshot.scrollTop > 0,
    hasSelection: snapshot.selection !== null,
  });
}

export function peekRenameSnapshot(documentPath: string): RenameSnapshot | null {
  return renameSnapshotStore.get(documentPath) ?? null;
}

export function __consumeRenameSnapshot(documentPath: string): RenameSnapshot | null {
  const snapshot = renameSnapshotStore.get(documentPath) ?? null;
  renameSnapshotStore.delete(documentPath);
  mark('ok/cache/snapshot-consumed', {
    documentPath,
    hit: snapshot !== null,
    hasScroll: snapshot !== null && snapshot.scrollTop > 0,
    hasSelection: snapshot !== null && snapshot.selection !== null,
  });
  return snapshot;
}

export function clearRenameSnapshot(documentPath: string): void {
  const hadEntry = renameSnapshotStore.has(documentPath);
  if (!hadEntry) return;
  const snapshot = renameSnapshotStore.get(documentPath) ?? null;
  renameSnapshotStore.delete(documentPath);
  mark('ok/cache/snapshot-consumed', {
    documentPath,
    hit: snapshot !== null,
    hasScroll: snapshot !== null && snapshot.scrollTop > 0,
    hasSelection: snapshot !== null && snapshot.selection !== null,
  });
}

export function __resetRenameSnapshotStore(): void {
  renameSnapshotStore.clear();
}

registerBrainScopeReset(() => renameSnapshotStore.clear());

export function visibleEditorScrollContainer(): HTMLDivElement | null {
  if (typeof document === 'undefined') return null;
  const containers = document.querySelectorAll<HTMLDivElement>(EDITOR_SCROLL_CONTAINER_SELECTOR);
  for (const el of containers) {
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}

const EDITOR_SCROLL_CONTAINER_SELECTOR = '[data-testid="editor-scroll-container"]';

export function editorScrollContainerOf(el: Element): HTMLDivElement | null {
  return el.closest<HTMLDivElement>(EDITOR_SCROLL_CONTAINER_SELECTOR);
}

function readActiveScrollTop(): number {
  try {
    return visibleEditorScrollContainer()?.scrollTop ?? 0;
  } catch (err) {
    mark('ok/cache/snapshot-scroll-read-failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

function captureSelection(editor: Editor): RenameSelectionJSON | null {
  try {
    const sel = editor.state.selection;
    if (sel instanceof TextSelection) {
      return { type: 'text', anchor: sel.anchor, head: sel.head };
    }
    if (sel instanceof NodeSelection) {
      return { type: 'node', from: sel.from };
    }
    return null;
  } catch (err) {
    mark('ok/cache/snapshot-selection-read-failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function captureRenameSnapshots(renamed: readonly RenamedDocMapping[]): void {
  for (const renamedDoc of renamed) {
    try {
      const cachedEntry = peekTiptap(renamedDoc.fromPath);
      if (cachedEntry && !cachedEntry.editor.isDestroyed) {
        if (cachedEntry.ytext.length === 0) {
          mark('ok/cache/snapshot-skipped-empty', {
            fromDocumentPath: renamedDoc.fromPath,
          });
          continue;
        }
        if (listedDocumentEditorKind(renamedDoc.toPath) !== 'markdown') {
          mark('ok/cache/snapshot-skipped-class-change', {
            fromDocumentPath: renamedDoc.fromPath,
            toDocumentPath: renamedDoc.toPath,
          });
          continue;
        }
        storeRenameSnapshot(renamedDoc.toPath, {
          html: cachedEntry.editor.getHTML(),
          scrollTop: readActiveScrollTop(),
          selection: captureSelection(cachedEntry.editor),
        });
      } else {
        mark('ok/cache/snapshot-skipped', { fromDocumentPath: renamedDoc.fromPath });
      }
    } catch (err) {
      mark('ok/cache/snapshot-capture-failed', {
        fromDocumentPath: renamedDoc.fromPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

const tiptapLru: string[] = [];
const cmLru: string[] = [];
const liveUncachedTiptap = new Set<TiptapCacheEntry>();
registerBrainScopeReset(() => liveUncachedTiptap.clear());

let activityMountList: ReadonlySet<string> = new Set();

function tryCreateParkingNode(): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const el = document.createElement('div');
  el.setAttribute('data-ok-editor-parking', '');
  el.style.display = 'none';
  el.style.position = 'absolute';
  el.style.left = '-99999px';
  return el;
}

export function mountTiptapEditor(params: MountTiptapParams): TiptapCacheEntry {
  const { documentPath, container, factory, sizeStats } = params;

  const gateRefuses = sizeStats ? !shouldCacheEditor(sizeStats) : false;
  if (!CACHE_ENABLED || gateRefuses) {
    const fresh = factory(container);
    mark('ok/cache/miss', {
      documentPath,
      mountId: getMountId(documentPath),
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
      reason: !CACHE_ENABLED ? 'kill-switch' : 'size-gate',
    });
    const uncached: TiptapCacheEntry = {
      editor: fresh.editor,
      ydoc: fresh.ydoc,
      ytext: fresh.ytext,
      provider: fresh.provider,
      scrollTop: 0,
      hadFocus: false,
      activeMountKey: documentPath,
      parkingNode: null,
      __uncached: true,
    };
    liveUncachedTiptap.add(uncached);
    return uncached;
  }

  const reuse = tiptapCache.get(documentPath);
  if (reuse) {
    mark('ok/cache/reparent-start', {
      documentPath,
      mountId: getMountId(documentPath),
      kind: 'tiptap',
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
    });
    reparentTiptapDom(reuse, container);
    reuse.activeMountKey = documentPath;
    touchLru(tiptapLru, documentPath);
    if (scrollSuppressionHolder(documentPath) !== 'landing') container.scrollTop = reuse.scrollTop;
    if (reuse.hadFocus) {
      try {
        reuse.editor.commands.focus();
      } catch {}
    }
    mark('ok/cache/reparent-end', {
      documentPath,
      mountId: getMountId(documentPath),
      kind: 'tiptap',
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
    });
    mark('ok/cache/hit', { documentPath, mountId: getMountId(documentPath), kind: 'tiptap' });
    if (sizeStats) {
      mark('ok/cold/editor-mount-stats', {
        documentPath,
        mountId: getMountId(documentPath),
        viewCount: sizeStats.viewCount,
        bytes: sizeStats.bytes,
        cacheHit: true,
        kind: 'tiptap',
      });
    }
    return reuse;
  }

  while (tiptapCache.size >= MAX_CACHE) {
    const oldest = findEvictable(tiptapLru, documentPath);
    if (!oldest) break;
    evictTiptapEditor(oldest, 'closed');
  }

  const fresh = factory(container);
  const entry: TiptapCacheEntry = {
    editor: fresh.editor,
    ydoc: fresh.ydoc,
    ytext: fresh.ytext,
    provider: fresh.provider,
    scrollTop: 0,
    hadFocus: false,
    activeMountKey: documentPath,
    parkingNode: null,
  };
  tiptapCache.set(documentPath, entry);
  touchLru(tiptapLru, documentPath);
  mark('ok/cache/miss', {
    documentPath,
    mountId: getMountId(documentPath),
    viewCount: sizeStats?.viewCount ?? -1,
    bytes: sizeStats?.bytes ?? -1,
    reason: 'cold',
    kind: 'tiptap',
  });
  if (sizeStats) {
    mark('ok/cold/editor-mount-stats', {
      documentPath,
      mountId: getMountId(documentPath),
      viewCount: sizeStats.viewCount,
      bytes: sizeStats.bytes,
      cacheHit: false,
      kind: 'tiptap',
    });
  }
  return entry;
}

const tiptapMountOwners = new WeakMap<TiptapCacheEntry, object>();

export function claimTiptapEditor(entry: TiptapCacheEntry, owner: object): void {
  tiptapMountOwners.set(entry, owner);
}

export function releaseTiptapEditor(entry: TiptapCacheEntry, owner: object): void {
  if (tiptapMountOwners.get(entry) !== owner) return;
  tiptapMountOwners.delete(entry);
  parkTiptapEditor(entry);
}

export function parkTiptapEditor(entry: TiptapCacheEntry): void {
  const documentPath = entry.activeMountKey;
  if (!CACHE_ENABLED || entry.__uncached) {
    if (documentPath) {
      invalidateMountPromise(documentPath);
    }
    liveUncachedTiptap.delete(entry);
    const undoManager = readEditorUndoManager(entry.editor);
    try {
      entry.editor.destroy();
    } catch (err) {
      mark('ok/cache/park-destroy-failed', {
        documentPath: documentPath ?? '',
        kind: 'tiptap',
        stage: 'editor',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (undoManager) {
      undoManager.restore = undefined;
    }
    entry.activeMountKey = null;
    return;
  }

  const view = getTiptapEditorView(entry.editor);
  if (view) {
    entry.hadFocus = computeHadFocus(view.dom);
    const scrollSrc = view.scrollDOM ?? view.dom.parentElement ?? view.dom;
    entry.scrollTop = (scrollSrc as HTMLElement).scrollTop ?? 0;
    const parent = view.dom.parentElement;
    if (parent) {
      parent.removeChild(view.dom);
    }
    entry.parkingNode ||= tryCreateParkingNode();
    if (entry.parkingNode) {
      entry.parkingNode.appendChild(view.dom);
    }
  }

  entry.activeMountKey = null;
}

export function evictTiptapView(documentPath: string, cause: EditorTeardownCause): boolean {
  invalidateMountPromise(documentPath);
  const entry = tiptapCache.get(documentPath);
  if (!entry) {
    for (const uncached of liveUncachedTiptap)
      if (uncached.activeMountKey === documentPath)
        recordEditorTeardownCause(uncached.editor, cause);
    return false;
  }

  const undoManager = readEditorUndoManager(entry.editor);
  try {
    destroyEditor(entry.editor, cause);
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'tiptap',
      stage: 'editor',
      message: err instanceof Error ? err.message : String(err),
    });
  }
  if (undoManager) {
    undoManager.restore = undefined;
  }
  tiptapCache.delete(documentPath);
  const lruIdx = tiptapLru.indexOf(documentPath);
  if (lruIdx !== -1) tiptapLru.splice(lruIdx, 1);
  mark('ok/cache/evict-view', { documentPath, kind: 'tiptap' });
  return true;
}

export function evictTiptapEditor(documentPath: string, cause: EditorTeardownCause): boolean {
  const entry = tiptapCache.get(documentPath);
  if (!evictTiptapView(documentPath, cause) || !entry) return false;
  try {
    entry.provider.destroy();
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'tiptap',
      stage: 'provider',
      message: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    entry.ydoc.destroy();
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'tiptap',
      stage: 'ydoc',
      message: err instanceof Error ? err.message : String(err),
    });
  }

  mark('ok/cache/evict', { documentPath, kind: 'tiptap' });
  return true;
}

export function mountCmEditor(params: MountCmParams): CmCacheEntry {
  const { documentPath, container, factory, sizeStats } = params;

  const gateRefuses = sizeStats ? !shouldCacheEditor(sizeStats) : false;
  if (!CACHE_ENABLED || gateRefuses) {
    const fresh = factory(container);
    mark('ok/cache/miss', {
      documentPath,
      mountId: getMountId(documentPath),
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
      reason: !CACHE_ENABLED ? 'kill-switch' : 'size-gate',
      kind: 'cm',
    });
    return {
      view: fresh.view,
      ydoc: fresh.ydoc,
      ytext: fresh.ytext,
      provider: fresh.provider,
      undoManager: fresh.undoManager,
      themeCompartment: fresh.themeCompartment,
      wordWrapCompartment: fresh.wordWrapCompartment,
      placeholderCompartment: fresh.placeholderCompartment,
      scrollTop: 0,
      hadFocus: false,
      activeMountKey: documentPath,
      parkingNode: null,
      __uncached: true,
    };
  }

  const reuse = cmCache.get(documentPath);
  if (reuse) {
    mark('ok/cache/reparent-start', {
      documentPath,
      mountId: getMountId(documentPath),
      kind: 'cm',
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
    });
    reparentCmDom(reuse, container);
    reuse.activeMountKey = documentPath;
    touchLru(cmLru, documentPath);
    if (scrollSuppressionHolder(documentPath) !== 'landing') container.scrollTop = reuse.scrollTop;
    if (reuse.hadFocus) {
      try {
        reuse.view.focus();
      } catch {}
    }
    mark('ok/cache/reparent-end', {
      documentPath,
      mountId: getMountId(documentPath),
      kind: 'cm',
      viewCount: sizeStats?.viewCount ?? -1,
      bytes: sizeStats?.bytes ?? -1,
    });
    mark('ok/cache/hit', { documentPath, mountId: getMountId(documentPath), kind: 'cm' });
    if (sizeStats) {
      mark('ok/cold/editor-mount-stats', {
        documentPath,
        mountId: getMountId(documentPath),
        viewCount: sizeStats.viewCount,
        bytes: sizeStats.bytes,
        cacheHit: true,
        kind: 'cm',
      });
    }
    return reuse;
  }

  while (cmCache.size >= MAX_CACHE) {
    const oldest = findEvictable(cmLru, documentPath);
    if (!oldest) break;
    evictCmEditor(oldest);
  }

  const fresh = factory(container);
  const entry: CmCacheEntry = {
    view: fresh.view,
    ydoc: fresh.ydoc,
    ytext: fresh.ytext,
    provider: fresh.provider,
    undoManager: fresh.undoManager,
    themeCompartment: fresh.themeCompartment,
    wordWrapCompartment: fresh.wordWrapCompartment,
    placeholderCompartment: fresh.placeholderCompartment,
    scrollTop: 0,
    hadFocus: false,
    activeMountKey: documentPath,
    parkingNode: null,
  };
  cmCache.set(documentPath, entry);
  touchLru(cmLru, documentPath);
  mark('ok/cache/miss', {
    documentPath,
    mountId: getMountId(documentPath),
    viewCount: sizeStats?.viewCount ?? -1,
    bytes: sizeStats?.bytes ?? -1,
    reason: 'cold',
    kind: 'cm',
  });
  if (sizeStats) {
    mark('ok/cold/editor-mount-stats', {
      documentPath,
      mountId: getMountId(documentPath),
      viewCount: sizeStats.viewCount,
      bytes: sizeStats.bytes,
      cacheHit: false,
      kind: 'cm',
    });
  }
  return entry;
}

export function parkCmEditor(entry: CmCacheEntry): void {
  if (!CACHE_ENABLED || entry.__uncached) {
    try {
      entry.view.destroy();
    } catch (err) {
      mark('ok/cache/park-destroy-failed', {
        documentPath: entry.activeMountKey ?? '',
        kind: 'cm',
        stage: 'view',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    destroyCmUndoManager(entry, entry.activeMountKey ?? '', 'park-destroy-failed');
    entry.activeMountKey = null;
    return;
  }

  const dom = entry.view.dom;
  entry.hadFocus = computeHadFocus(dom as HTMLElement);
  const scrollSrc = entry.view.scrollDOM ?? dom;
  entry.scrollTop = (scrollSrc as HTMLElement).scrollTop ?? 0;
  const parent = dom.parentElement;
  if (parent) {
    parent.removeChild(dom);
  }
  entry.parkingNode ||= tryCreateParkingNode();
  if (entry.parkingNode) {
    entry.parkingNode.appendChild(dom);
  }
  entry.activeMountKey = null;
}

function destroyCmUndoManager(
  entry: CmCacheEntry,
  documentPath: string,
  event: 'park-destroy-failed' | 'evict-failed',
): void {
  const undoManager = entry.undoManager;
  if (!undoManager) return;
  entry.undoManager = undefined;
  try {
    undoManager.clear();
    undoManager.destroy();
  } catch (err) {
    mark(`ok/cache/${event}`, {
      documentPath,
      kind: 'cm',
      stage: 'undo-manager',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export function evictCmEditor(documentPath: string): boolean {
  const entry = cmCache.get(documentPath);
  if (!entry) return false;

  unregisterFullPageCmView(documentPath, entry.view);

  try {
    entry.view.destroy();
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'cm',
      stage: 'view',
      message: err instanceof Error ? err.message : String(err),
    });
  }
  destroyCmUndoManager(entry, documentPath, 'evict-failed');
  try {
    entry.provider.destroy();
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'cm',
      stage: 'provider',
      message: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    entry.ydoc.destroy();
  } catch (err) {
    mark('ok/cache/evict-failed', {
      documentPath,
      kind: 'cm',
      stage: 'ydoc',
      message: err instanceof Error ? err.message : String(err),
    });
  }

  cmCache.delete(documentPath);
  const lruIdx = cmLru.indexOf(documentPath);
  if (lruIdx !== -1) cmLru.splice(lruIdx, 1);
  mark('ok/cache/evict', { documentPath, kind: 'cm' });
  return true;
}

function getTiptapEditorView(editor: Editor): { dom: HTMLElement; scrollDOM?: HTMLElement } | null {
  const view = (editor as unknown as { editorView?: { dom: HTMLElement; scrollDOM?: HTMLElement } })
    .editorView;
  return view ?? null;
}

function computeHadFocus(root: HTMLElement): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active) return false;
  if (active === root) return true;
  return root.contains(active);
}

function reparentTiptapDom(entry: TiptapCacheEntry, container: HTMLElement): void {
  const view = getTiptapEditorView(entry.editor);
  if (!view) return;
  const dom = view.dom;
  const prevParent = dom.parentElement;
  if (prevParent && prevParent !== container) {
    prevParent.removeChild(dom);
  }
  if (dom.parentElement !== container) {
    container.appendChild(dom);
  }
}

function reparentCmDom(entry: CmCacheEntry, container: HTMLElement): void {
  const dom = entry.view.dom;
  const prevParent = dom.parentElement;
  if (prevParent && prevParent !== container) {
    prevParent.removeChild(dom);
  }
  if (dom.parentElement !== container) {
    container.appendChild(dom);
  }
}

function touchLru(lru: string[], documentPath: string): void {
  const idx = lru.indexOf(documentPath);
  if (idx !== -1) lru.splice(idx, 1);
  lru.push(documentPath);
}

function findEvictable(lru: string[], mountingPath: string): string | null {
  for (const documentPath of lru) {
    if (documentPath === mountingPath) continue;
    if (activityMountList.has(documentPath)) continue;
    return documentPath;
  }
  mark('ok/cache/evict-fallback-activity-saturated', {
    mountingPath,
    lruLength: lru.length,
    activityMountCount: activityMountList.size,
  });
  for (const documentPath of lru) {
    if (documentPath === mountingPath) continue;
    return documentPath;
  }
  return null;
}

export function setActivityMountList(documentPaths: readonly string[]): void {
  const prev = activityMountList;
  const next = new Set(documentPaths);
  const managed = activeProviderPool?.setActivityPaths?.(next);

  for (const documentPath of prev) {
    if (next.has(documentPath)) continue;
    const provider = findProvider(documentPath);
    if (!provider) continue;
    if (managed && activeProviderPool?.entries.get(documentPath)?.provider === provider) continue;
    try {
      collaborationSessionFor(provider).detach(provider);
      mark('ok/cache/disconnect', { documentPath });
    } catch (err) {
      mark('ok/cache/disconnect-failed', {
        documentPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const documentPath of next) {
    if (prev.has(documentPath)) continue;
    const provider = findProvider(documentPath);
    if (!provider) continue;
    if (managed && activeProviderPool?.entries.get(documentPath)?.provider === provider) continue;
    const emitFailed = (err: unknown): void => {
      mark('ok/cache/connect-failed', {
        documentPath,
        message: err instanceof Error ? err.message : String(err),
      });
    };
    try {
      collaborationSessionFor(provider).attach(provider);
      mark('ok/cache/connect', { documentPath });
    } catch (err) {
      emitFailed(err);
    }
  }

  activityMountList = next;
}

let activeProviderPool: {
  entries: ReadonlyMap<string, { provider: HocuspocusProvider }>;
  setActivityPaths?: (names: ReadonlySet<string>) => boolean;
} | null = null;

function findProvider(documentPath: string): HocuspocusProvider | null {
  const tip = tiptapCache.get(documentPath);
  if (tip) return tip.provider;
  const cm = cmCache.get(documentPath);
  if (cm) return cm.provider;
  if (activeProviderPool) {
    const entry = activeProviderPool.entries.get(documentPath);
    if (entry) return entry.provider;
  }
  return null;
}

export function subscribePoolEviction(pool: {
  onEvict: (cb: (documentPath: string, cause: EditorTeardownCause) => void) => () => void;
  entries: ReadonlyMap<string, { provider: HocuspocusProvider }>;
  setActivityPaths?: (names: ReadonlySet<string>) => boolean;
}): () => void {
  activeProviderPool = pool;
  const unsubscribeEviction = pool.onEvict((documentPath, cause) => {
    evictTiptapEditor(documentPath, cause);
    evictCmEditor(documentPath);
  });
  return () => {
    unsubscribeEviction();
    if (activeProviderPool === pool) {
      activeProviderPool = null;
    }
  };
}

export function __getCacheSize(kind: 'tiptap' | 'cm'): number {
  return kind === 'tiptap' ? tiptapCache.size : cmCache.size;
}

export function __getCacheOrder(kind: 'tiptap' | 'cm'): string[] {
  return kind === 'tiptap' ? [...tiptapLru] : [...cmLru];
}

export function peekTiptap(documentPath: string): TiptapCacheEntry | undefined {
  return tiptapCache.get(documentPath);
}

export function __peekCm(documentPath: string): CmCacheEntry | undefined {
  return cmCache.get(documentPath);
}

export function __getActivityMountList(): string[] {
  return [...activityMountList];
}

export function __resetCacheForTests(): void {
  for (const documentPath of tiptapCache.keys()) evictTiptapEditor(documentPath, 'closed');
  liveUncachedTiptap.clear();
  for (const documentPath of cmCache.keys()) evictCmEditor(documentPath);
  activityMountList = new Set();
  activeProviderPool = null;
  renameSnapshotStore.clear();
}
