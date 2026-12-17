/**
 * Source-view clipboard extension — `EditorView.domEventHandlers` for copy, cut, and paste per
 * precedent #mdast-canonical-clipboard(source-dom-event-handlers).
 */

import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { projectToLf } from '@inkeep/openknowledge-core/bridge';
import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import {
  ChunkedInsertError,
  chunkedYTextInsert,
} from '@inkeep/openknowledge-core/utils/chunked-insert';
import { t } from '@lingui/core/macro';
import * as Y from 'yjs';
import { toast } from '@/lib/toast';
import { requestPreviewTabPromotion } from '../preview-tab-promotion.ts';
import { type ClipboardSource, detectSource } from './detect-source.ts';
import {
  classifyError,
  logChunkedInsertFail,
  logConversionFail,
  logIfSlow,
  logSerializeFail,
  logSourceDetected,
} from './instrument.ts';
import { isMarkdown } from './is-markdown.ts';
import { refuseLocalRenderUrls, transferCarriesLocalRenderUrl } from './local-render-transfer.ts';
import { installShiftTracker, pasteShiftHeld } from './shift-tracker.ts';

const SOURCE_PASTE_ORIGIN = Object.freeze({
  source: 'local' as const,
  skipStoreHooks: false,
  context: Object.freeze({ origin: 'source-paste' as const }),
});

const UNDO_TRACKED_LOCAL_ORIGIN = null;

export interface SourceClipboardDeps {
  ydoc: Y.Doc;
  ytext: Y.Text;
  documentPath: string;
}

export function createSourceClipboardExtension(deps: SourceClipboardDeps): Extension {
  installShiftTracker();
  return EditorView.domEventHandlers({
    copy: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'copy'),
    cut: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'cut'),
    paste: (event: ClipboardEvent, view: EditorView) => handlePaste(event, view, deps),
    drop: (event: DragEvent) => handleDrop(event),
  });
}

export function buildSourceModeHtml(markdown: string): string {
  const pre = document.createElement('pre');
  pre.className = 'mdx-component';
  const code = document.createElement('code');
  code.textContent = markdown;
  pre.appendChild(code);
  return pre.outerHTML;
}

export function handleCopyOrCut(
  event: ClipboardEvent,
  view: EditorView,
  kind: 'copy' | 'cut',
): boolean {
  const { from, to } = view.state.selection.main;
  if (from === to) {
    event.preventDefault();
    return true;
  }

  const dt = event.clipboardData;
  if (!dt) return false;

  const start = performance.now();
  try {
    const markdown = view.state.sliceDoc(from, to);
    dt.setData('text/plain', markdown);
    try {
      dt.setData('text/html', buildSourceModeHtml(markdown));
    } catch (err) {
      logSerializeFail({
        view: 'source',
        kind: 'html',
        reason: (err as Error)?.message ?? 'unknown',
      });
    }
    event.preventDefault();
    if (kind === 'cut') {
      view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'delete.cut' });
    }
    logIfSlow(start, { op: kind, view: 'source', branch: 'serialize', source: 'local' });
    return true;
  } catch (err) {
    logSerializeFail({
      view: 'source',
      kind: 'text',
      reason: (err as Error)?.message ?? 'unknown',
    });
    return false;
  }
}

export function handlePaste(
  event: ClipboardEvent,
  view: EditorView,
  deps: SourceClipboardDeps,
): boolean {
  const dt = event.clipboardData;
  if (!dt || dt.types.length === 0) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;

  const start = performance.now();
  const source = detectSource(dt);
  const plain = dt.getData('text/plain');
  const html = dt.getData('text/html');
  const vscodeData = dt.getData('vscode-editor-data');

  if (pasteShiftHeld(event)) {
    logSourceDetected({ view: 'source', branch: 'shift', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'shift', source });
    return false;
  }

  if (vscodeData && plain) {
    logSourceDetected({ view: 'source', branch: 'A', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'A', source });
    return false;
  }

  if (plain && html && isSourceModeHtmlWrapper(html)) {
    logSourceDetected({ view: 'source', branch: 'B-wrapper', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B-wrapper', source });
    return false;
  }

  if (plain && html && isMarkdown(plain)) {
    logSourceDetected({ view: 'source', branch: 'B', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B', source });
    return false;
  }

  if (html && /data-pm-slice/i.test(html)) {
    logSourceDetected({
      view: 'source',
      branch: 'C',
      source,
    });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'C', source });
    return false;
  }

  if (html) {
    const handled = tryBranchDHtml(view, html, deps, source);
    if (handled) {
      event.preventDefault();
      logSourceDetected({
        view: 'source',
        branch: 'D',
        source,
      });
      logIfSlow(start, {
        op: 'paste',
        view: 'source',
        branch: 'D',
        source,
        htmlBytes: html.length,
      });
      return true;
    }
  }

  logSourceDetected({ view: 'source', branch: 'E', source });
  logIfSlow(start, { op: 'paste', view: 'source', branch: 'E', source });
  return false;
}

export function handleDrop(event: DragEvent): boolean {
  return event.dataTransfer !== null && refusedForLocalRenderUrl(event, event.dataTransfer);
}

function refusedForLocalRenderUrl(event: Event, transfer: DataTransfer): boolean {
  if (!transferCarriesLocalRenderUrl(transfer)) return false;
  event.preventDefault();
  refuseLocalRenderUrls();
  return true;
}

const SOURCE_MODE_HTML_WRAPPER_RE =
  /<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b/i;

function isSourceModeHtmlWrapper(html: string): boolean {
  return SOURCE_MODE_HTML_WRAPPER_RE.test(html);
}

function tryBranchDHtml(
  view: EditorView,
  html: string,
  deps: SourceClipboardDeps,
  source: ClipboardSource,
): boolean {
  let mdast: ReturnType<typeof htmlToMdast>;
  try {
    mdast = htmlToMdast(html);
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'htmlToMdast',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  let markdown: string;
  try {
    markdown = mdastToMarkdown(mdast);
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'mdastToMarkdown',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  const { from, to } = view.state.selection.main;
  const shouldChunk = markdown.length > 500 * 1024;
  if (!shouldChunk) {
    view.dispatch({
      changes: { from, to, insert: markdown },
      selection: { anchor: from + markdown.length },
      userEvent: 'input.paste',
    });
    return true;
  }

  void pasteChunkedIntoSource({ view, deps, from, to, markdown, html, source });
  return true;
}

export interface SourcePasteView {
  readonly state: {
    readonly doc: { readonly length: number };
    sliceDoc(from?: number, to?: number): string;
  };
  dispatch(spec: {
    changes: { from: number; to: number; insert: string };
    userEvent?: string;
  }): void;
}

export interface ChunkedSourcePasteChunking {
  thresholdBytes?: number;
  chunkSizeBytes?: number;
  yieldFn?: () => Promise<void>;
}

export interface ChunkedSourcePaste {
  view: SourcePasteView;
  deps: SourceClipboardDeps;
  from: number;
  to: number;
  markdown: string;
  html: string;
  source: ClipboardSource;
  chunking?: ChunkedSourcePasteChunking;
}

export function pasteChunkedIntoSource(paste: ChunkedSourcePaste): Promise<void> {
  const { view, deps, from, to, markdown, html, source, chunking } = paste;
  const raw = deps.ytext.toString();
  const projection = projectToLf(raw);
  const rawStart = projection.toRawOffset(from);
  const restoreText = from === to ? '' : view.state.sliceDoc(from, to);
  const restoreRaw = from === to ? '' : raw.slice(rawStart, projection.toRawOffset(to));
  if (from !== to) {
    view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'input.paste' });
  }
  requestPreviewTabPromotion(deps.documentPath);
  const start = Y.createRelativePositionFromTypeIndex(deps.ytext, rawStart, -1);
  const runs: WrittenRun[] = [];
  let pending: { client: number; clock: number; logical: number } | null = null;

  const resolveOffset = (logical: number): number => {
    if (pending) {
      runs.push({
        client: pending.client,
        clock: pending.clock,
        length: logical - pending.logical,
      });
    }
    const last = runs.at(-1);
    const after = last
      ? new Y.RelativePosition(
          null,
          null,
          Y.createID(last.client, last.clock + last.length - 1),
          -1,
        )
      : start;
    const index = resolvePasteIndex(after, deps.ydoc);
    pending = {
      client: deps.ydoc.clientID,
      clock: Y.getState(deps.ydoc.store, deps.ydoc.clientID),
      logical,
    };
    return index;
  };

  return chunkedYTextInsert(deps.ydoc, deps.ytext, rawStart, markdown, {
    ...chunking,
    resolveOffset,
    origin: SOURCE_PASTE_ORIGIN,
  }).catch((err) => {
    handleChunkedInsertFailure({
      view,
      source,
      html,
      restoreText,
      anchorIndex: from,
      writes: { ydoc: deps.ydoc, ytext: deps.ytext, start, runs, restoreRaw },
      err,
    });
  });
}

interface WrittenRun {
  readonly client: number;
  readonly clock: number;
  readonly length: number;
}

interface ChunkedPasteWrites {
  readonly ydoc: Y.Doc;
  readonly ytext: Y.Text;
  readonly start: Y.RelativePosition;
  readonly runs: readonly WrittenRun[];
  readonly restoreRaw: string;
}

export interface ChunkedInsertFailureContext {
  view: SourcePasteView;
  source: ClipboardSource;
  html: string;
  restoreText: string;
  anchorIndex: number;
  writes?: ChunkedPasteWrites;
  err: unknown;
}

interface RawRange {
  from: number;
  to: number;
}

function survivingRawRanges(writes: ChunkedPasteWrites): RawRange[] {
  const ranges: RawRange[] = [];
  let index = 0;
  for (let item = writes.ytext._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const { client, clock } = item.id;
    for (const run of writes.runs) {
      if (run.client !== client) continue;
      const lo = Math.max(clock, run.clock);
      const hi = Math.min(clock + item.length, run.clock + run.length);
      if (lo >= hi) continue;
      const from = index + lo - clock;
      const to = index + hi - clock;
      const previous = ranges.at(-1);
      if (previous && previous.to === from) previous.to = to;
      else ranges.push({ from, to });
    }
    index += item.length;
  }
  return ranges;
}

function resolvePasteIndex(position: Y.RelativePosition, ydoc: Y.Doc): number {
  const abs = Y.createAbsolutePositionFromRelativePosition(position, ydoc);
  if (abs == null) throw new Error('chunked paste lost its write position');
  return abs.index;
}

function rollBackWrites(writes: ChunkedPasteWrites): void {
  const { ydoc, ytext, restoreRaw } = writes;
  const pasted = survivingRawRanges(writes).reverse();
  ydoc.transact(() => {
    for (const range of pasted) ytext.delete(range.from, range.to - range.from);
  }, SOURCE_PASTE_ORIGIN);
  if (restoreRaw.length > 0) {
    ydoc.transact(() => {
      ytext.insert(resolvePasteIndex(writes.start, ydoc), restoreRaw);
    }, UNDO_TRACKED_LOCAL_ORIGIN);
  }
}

export function handleChunkedInsertFailure(ctx: ChunkedInsertFailureContext): void {
  const { view, source, html, restoreText, anchorIndex, writes, err } = ctx;

  type RestoreOutcome = 'restored' | 'restore-failed' | 'no-restore-needed';
  let restoreOutcome: RestoreOutcome = 'no-restore-needed';
  if (err instanceof ChunkedInsertError && err.bytesWritten > 0) {
    try {
      if (writes) {
        rollBackWrites(writes);
      } else {
        view.dispatch({
          changes: {
            from: anchorIndex,
            to: Math.min(anchorIndex + err.bytesWritten, view.state.doc.length),
            insert: restoreText,
          },
        });
      }
      restoreOutcome = restoreText.length > 0 ? 'restored' : 'no-restore-needed';
    } catch (restoreErr) {
      console.warn('[clipboard] partial-chunk rollback dispatch failed', restoreErr);
      restoreOutcome = restoreText.length > 0 ? 'restore-failed' : 'no-restore-needed';
    }
  } else if (restoreText.length > 0) {
    try {
      view.dispatch({ changes: { from: anchorIndex, to: anchorIndex, insert: restoreText } });
      restoreOutcome = 'restored';
    } catch (restoreErr) {
      console.warn('[clipboard] selection-restore dispatch failed', restoreErr);
      restoreOutcome = 'restore-failed';
    }
  }

  const restoreSuffix =
    restoreOutcome === 'restored'
      ? t` Your selection has been restored.`
      : restoreOutcome === 'restore-failed'
        ? t` Your selection could not be restored.`
        : '';

  if (err instanceof ChunkedInsertError) {
    logChunkedInsertFail({
      view: 'source',
      chunksCompleted: err.chunksCompleted,
      totalChunks: err.totalChunks,
      bytesWritten: err.bytesWritten,
      bytesRemaining: err.bytesRemaining,
      reason: err.message,
    });
    const chunksCompleted = err.chunksCompleted;
    const totalChunks = err.totalChunks;
    toast.show({
      title: t`Paste was incomplete — ${chunksCompleted} of ${totalChunks} chunks landed.${restoreSuffix}`,
      tone: 'error',
    });
    return;
  }
  logConversionFail({
    view: 'source',
    stage: 'chunkedYTextInsert',
    source,
    branch: 'D',
    reason: (err as Error)?.message ?? 'unknown',
    errorClass: classifyError(err),
    htmlBytes: html.length,
  });
  toast.show({ title: t`Paste failed.${restoreSuffix}`, tone: 'error' });
}
