/**
 * Mirrors precedent #activity-suspense-use-promise(module-promise-cache) (`sync-promise.ts`) shape — one Suspense-async substrate for "wait for
 * one-shot lifecycle event" across the codebase, not two.
 */

import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { mark } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';
import { emitColdMountChild, finalizeColdMountSpan } from '@/lib/perf/otel-spans';
import '@/lib/perf/scheduler-polyfill-shim';
import {
  mountTiptapEditor,
  peekTiptap,
  readEditorUndoManager,
  type TiptapCacheEntry,
} from './editor-cache';

interface ConstructedTiptapBundle {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}

interface MountTiptapEditorPromiseParams {
  documentPath: string;
  mountId: string;
  construct: () => ConstructedTiptapBundle;
  sizeStats?: { viewCount: number; bytes: number };
}

export class MountAbortError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Mount aborted for "${documentPath}"`);
    this.name = 'MountAbortError';
    this.documentPath = documentPath;
  }
}

function getStalledThresholdMs(): number {
  return readNumericOverride('MOUNT_STALLED_THRESHOLD_MS', 10_000);
}

interface MountPromiseEntry {
  promise: Promise<TiptapCacheEntry>;
  rejectFn: (error: Error) => void;
  controller: AbortController;
  mountId: string;
  createdAt: number;
  settled: boolean;
  resolved: boolean;
  preMountEditor: Editor | null;
  stalledHandle: ReturnType<typeof setTimeout> | null;
  stalledMarkEmitted: boolean;
}

function clearStalledTimer(entry: MountPromiseEntry): void {
  if (entry.stalledHandle !== null) {
    clearTimeout(entry.stalledHandle);
    entry.stalledHandle = null;
  }
}

function emitStalledOnce(entry: MountPromiseEntry, documentPath: string, now: number): void {
  if (entry.stalledMarkEmitted) return;
  entry.stalledMarkEmitted = true;
  const elapsed = now - entry.createdAt;
  mark('ok/mount/stalled', {
    documentPath,
    mountId: entry.mountId,
    elapsedMs: elapsed,
  });
}

const cache = new Map<string, MountPromiseEntry>();

type StalledSubscriber = (documentPath: string, mountId: string) => void;
const stalledSubscribers = new Set<StalledSubscriber>();

export function subscribeMountStalled(callback: StalledSubscriber): () => void {
  stalledSubscribers.add(callback);
  for (const [documentPath, entry] of cache) {
    if (entry.stalledMarkEmitted && !entry.settled) {
      try {
        callback(documentPath, entry.mountId);
      } catch {}
    }
  }
  return () => {
    stalledSubscribers.delete(callback);
  };
}

function fanOutStalled(documentPath: string, entry: MountPromiseEntry): void {
  for (const sub of stalledSubscribers) {
    try {
      sub(documentPath, entry.mountId);
    } catch {}
  }
}

let visibilityHandlerInstalled = false;

function visibilityHandler(): void {
  if (typeof document === 'undefined') return;
  if (document.visibilityState !== 'visible') return;
  __reapStalledOnVisible(Date.now());
}

function installVisibilityHandler(): void {
  if (visibilityHandlerInstalled) return;
  if (typeof document === 'undefined') return;
  if (typeof document.addEventListener !== 'function') return;
  document.addEventListener('visibilitychange', visibilityHandler);
  visibilityHandlerInstalled = true;
}

function uninstallVisibilityHandler(): void {
  if (!visibilityHandlerInstalled) return;
  if (typeof document === 'undefined') return;
  if (typeof document.removeEventListener !== 'function') return;
  document.removeEventListener('visibilitychange', visibilityHandler);
  visibilityHandlerInstalled = false;
}

export function __reapStalledOnVisible(now: number): void {
  const threshold = getStalledThresholdMs();
  for (const [documentPath, entry] of cache) {
    if (entry.settled) continue;
    if (entry.stalledMarkEmitted) continue;
    if (now - entry.createdAt < threshold) continue;
    emitStalledOnce(entry, documentPath, now);
    fanOutStalled(documentPath, entry);
  }
}

export function mountTiptapEditorPromise(
  params: MountTiptapEditorPromiseParams,
): Promise<TiptapCacheEntry> {
  const { documentPath, mountId, construct, sizeStats } = params;

  const existing = cache.get(documentPath);
  if (existing) return existing.promise;

  const controller = new AbortController();
  const createdAt = Date.now();
  const {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
  } = Promise.withResolvers<TiptapCacheEntry>();

  const entry: MountPromiseEntry = {
    promise,
    rejectFn,
    controller,
    mountId,
    createdAt,
    settled: false,
    resolved: false,
    preMountEditor: null,
    stalledHandle: null,
    stalledMarkEmitted: false,
  };

  entry.stalledHandle = setTimeout(() => {
    if (entry.settled) return;
    emitStalledOnce(entry, documentPath, Date.now());
    fanOutStalled(documentPath, entry);
  }, getStalledThresholdMs());

  controller.signal.addEventListener('abort', () => {
    if (entry.settled) return;
    entry.settled = true;
    clearStalledTimer(entry);
    if (entry.preMountEditor) {
      destroyPreMountEditor(documentPath, entry.preMountEditor, 'aborted');
      entry.preMountEditor = null;
    }
    cache.delete(documentPath);
    if (cache.size === 0) uninstallVisibilityHandler();
    mark('ok/mount/reject', { documentPath, mountId: entry.mountId, reason: 'aborted' });
    rejectFn(new MountAbortError(documentPath));
    finalizeColdMountSpan(entry.mountId);
  });

  cache.set(documentPath, entry);
  installVisibilityHandler();
  mark('ok/mount/create', { documentPath, mountId: entry.mountId });

  runMountBody({
    documentPath,
    construct,
    sizeStats,
    entry,
    resolveFn,
    rejectFn,
  }).catch((err) => {
    if (entry.preMountEditor) {
      destroyPreMountEditor(documentPath, entry.preMountEditor, 'backstop');
      entry.preMountEditor = null;
    }
    if (entry.settled) {
      mark('ok/mount/post-settle-throw', {
        documentPath,
        mountId: entry.mountId,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    entry.settled = true;
    clearStalledTimer(entry);
    const wrapped = err instanceof Error ? err : new Error(String(err));
    mark('ok/mount/reject', {
      documentPath,
      mountId: entry.mountId,
      reason: 'unhandled-body-throw',
      message: wrapped.message,
    });
    rejectFn(wrapped);
    finalizeColdMountSpan(entry.mountId);
  });

  return promise;
}

export function mountPromiseHasResolved(documentPath: string): boolean {
  return cache.get(documentPath)?.resolved === true;
}

export function getMountAbortController(documentPath: string): AbortController | null {
  return cache.get(documentPath)?.controller ?? null;
}

export function invalidateMountPromise(documentPath: string): void {
  const entry = cache.get(documentPath);
  if (!entry) return;
  entry.settled = true;
  clearStalledTimer(entry);
  if (entry.preMountEditor) {
    destroyPreMountEditor(documentPath, entry.preMountEditor, 'aborted');
    entry.preMountEditor = null;
  }
  cache.delete(documentPath);
  if (cache.size === 0) uninstallVisibilityHandler();
  mark('ok/mount/invalidate', { documentPath, mountId: entry.mountId });
  finalizeColdMountSpan(entry.mountId);
  entry.controller.abort();
}

interface MountBodyParams {
  documentPath: string;
  construct: () => ConstructedTiptapBundle;
  sizeStats?: { viewCount: number; bytes: number };
  entry: MountPromiseEntry;
  resolveFn: (entry: TiptapCacheEntry) => void;
  rejectFn: (error: Error) => void;
}

/**
 * Destroy a pre-mount editor with the same UndoManager-restore cleanup that `editor-cache.ts`
 * applies at park / evict (precedent #activity-suspense-use-promise(bounded-activity-mounts) leak-cleanup).
 */
function destroyPreMountEditor(
  documentPath: string,
  editor: Editor,
  stage: 'aborted' | 'mount-failed' | 'v2-register-failed' | 'backstop',
): void {
  const undoManager = readEditorUndoManager(editor);
  try {
    editor.destroy();
  } catch (err) {
    mark('ok/mount/destroy-failed', {
      documentPath,
      stage,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  if (undoManager) {
    undoManager.restore = undefined;
  }
}

async function runMountBody(params: MountBodyParams): Promise<void> {
  const { documentPath, construct, sizeStats, entry, resolveFn, rejectFn } = params;

  const transient = document.createElement('div');

  if (peekTiptap(documentPath) !== undefined) {
    const v2HitEntry = mountTiptapEditor({
      documentPath,
      container: transient as unknown as HTMLElement,
      factory: () => {
        throw new Error(
          `mount-promise: V2 cache contract violation — factory invoked on HIT for "${documentPath}"`,
        );
      },
    });
    entry.settled = true;
    entry.resolved = true;
    clearStalledTimer(entry);
    resolveFn(v2HitEntry);
    return;
  }

  await scheduler.yield();

  if (entry.controller.signal.aborted) {
    return;
  }

  let constructed: ConstructedTiptapBundle | null = null;
  try {
    constructed = construct();
  } catch (err) {
    entry.settled = true;
    clearStalledTimer(entry);
    const wrapped = err instanceof Error ? err : new Error(String(err));
    mark('ok/mount/reject', {
      documentPath,
      mountId: entry.mountId,
      reason: 'construct-failed',
      message: wrapped.message,
    });
    rejectFn(wrapped);
    finalizeColdMountSpan(entry.mountId);
    return;
  }
  entry.preMountEditor = constructed.editor;

  await scheduler.yield();

  if (entry.controller.signal.aborted) {
    entry.preMountEditor = null;
    return;
  }

  try {
    constructed.editor.mount(transient);
  } catch (err) {
    destroyPreMountEditor(documentPath, constructed.editor, 'mount-failed');
    entry.preMountEditor = null;
    entry.settled = true;
    clearStalledTimer(entry);
    const wrapped = err instanceof Error ? err : new Error(String(err));
    mark('ok/mount/reject', {
      documentPath,
      mountId: entry.mountId,
      reason: 'mount-failed',
      message: wrapped.message,
    });
    rejectFn(wrapped);
    finalizeColdMountSpan(entry.mountId);
    return;
  }

  let v2MissEntry: TiptapCacheEntry;
  try {
    v2MissEntry = mountTiptapEditor({
      documentPath,
      container: transient as unknown as HTMLElement,
      sizeStats,
      factory: () => constructed,
    });
  } catch (err) {
    destroyPreMountEditor(documentPath, constructed.editor, 'v2-register-failed');
    entry.preMountEditor = null;
    entry.settled = true;
    clearStalledTimer(entry);
    const wrapped = err instanceof Error ? err : new Error(String(err));
    mark('ok/mount/reject', {
      documentPath,
      mountId: entry.mountId,
      reason: 'v2-register-failed',
      message: wrapped.message,
    });
    rejectFn(wrapped);
    finalizeColdMountSpan(entry.mountId);
    return;
  }

  entry.preMountEditor = null;
  entry.settled = true;
  entry.resolved = true;
  clearStalledTimer(entry);
  const elapsed = Date.now() - entry.createdAt;
  mark('ok/mount/resolve', {
    documentPath,
    mountId: entry.mountId,
    elapsedMs: elapsed,
  });
  mark.histogram('ok/mount/resolve-elapsed-ms', { documentPath, mountId: entry.mountId }, elapsed);
  resolveFn(v2MissEntry);
  const nowMs = Date.now();
  emitColdMountChild(
    entry.mountId,
    'ok.mount-promise',
    { 'doc.name': documentPath, elapsed_ms: elapsed },
    entry.createdAt,
    nowMs,
  );
  finalizeColdMountSpan(entry.mountId, nowMs);
}

export function __resetMountPromiseCache(): void {
  for (const entry of cache.values()) {
    entry.settled = true;
    clearStalledTimer(entry);
    entry.controller.abort();
  }
  cache.clear();
  stalledSubscribers.clear();
  uninstallVisibilityHandler();
}

export function __mountPromiseSettled(documentPath: string): boolean {
  return cache.get(documentPath)?.settled ?? false;
}

export function __mountPromiseCacheSize(): number {
  return cache.size;
}

export function __mountPromiseStalledEmitted(documentPath: string): boolean {
  return cache.get(documentPath)?.stalledMarkEmitted ?? false;
}

export function __mountPromiseVisibilityHandlerInstalled(): boolean {
  return visibilityHandlerInstalled;
}
