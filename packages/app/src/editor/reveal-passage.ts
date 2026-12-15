import type { EditorView } from '@codemirror/view';
import { findQuoteRange } from '@inkeep/openknowledge-core/comments/anchor-search';
import type { ComposeSelection } from '@inkeep/openknowledge-core/handoff';
import type { Editor } from '@tiptap/core';
import { findScrollContainer, scrollAnchorIntoView } from '@/comments/scroll-to-anchor';
import { getVisibleEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import {
  type FullPageCmCommands,
  getFullPageCmEntryForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { passageTextRange } from '@/editor/passage-text-range';
import { runScrollNavigation } from '@/editor/scroll-restore-coordination';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { hashFromListedDoc, navigateToHash } from '@/lib/doc-hash';

export interface PassageLocation {
  readonly docName: string;
  readonly selection: ComposeSelection;
  readonly text: string;
}

type TextRange = { readonly from: number; readonly to: number };

const REVEAL_WAIT_MS = 10_000;

const RETRY_MS = 80;

const INTENT_EVENTS = ['wheel', 'touchstart', 'mousedown', 'keydown'] as const;

type SourceSurface = { view: EditorView; commands: FullPageCmCommands };

function visibleSourceSurface(docName: string): SourceSurface | null {
  const entry = getFullPageCmEntryForDoc(docName);
  if (entry?.host !== 'sourceEditor' || entry.commands === null) return null;
  const { dom } = entry.view;
  if (!dom.isConnected || dom.getClientRects().length === 0) return null;
  return { view: entry.view, commands: entry.commands };
}

function sourceRange(view: EditorView, passage: PassageLocation): TextRange | null {
  const doc = view.state.doc;
  if (passage.selection.kind === 'lines') {
    const { startLine, endLine } = passage.selection;
    if (startLine > doc.lines) return null;
    return { from: doc.line(startLine).from, to: doc.line(Math.min(endLine, doc.lines)).to };
  }
  return passageTextRange(doc.toString(), passage.text);
}

function revealInSource(source: SourceSurface, docName: string, range: TextRange | null): void {
  runScrollNavigation(docName, 'passage-card', () => {
    source.commands.revealRange(source.view, range);
  });
}

function revealInRichText(editor: Editor, docName: string, range: TextRange | null): void {
  if (range !== null) {
    scrollAnchorIntoView(editor, range, docName, { seam: 'passage-card' });
    return;
  }
  const container = findScrollContainer(getEditorView(editor)?.dom ?? null);
  if (container === null) return;
  runScrollNavigation(docName, 'passage-card', () => container.scrollTo({ top: 0 }));
}

function land(passage: PassageLocation, settleAtTop: boolean): boolean {
  const source = visibleSourceSurface(passage.docName);
  if (source !== null) {
    const range = sourceRange(source.view, passage);
    if (range === null && !settleAtTop) return false;
    revealInSource(source, passage.docName, range);
    return true;
  }
  const editor = getVisibleEditorForDoc(passage.docName);
  if (editor === null) return false;
  const range = findQuoteRange(editor.state.doc, passage.text);
  if (range === null && !settleAtTop) return false;
  revealInRichText(editor, passage.docName, range);
  return true;
}

export function revealPassage(passage: PassageLocation): void {
  if (land(passage, true)) return;
  const hash = hashFromListedDoc(currentDocumentIndex(), passage.docName);
  if (hash === null) return;
  navigateToHash(hash);

  let settled = false;
  const stop = (): void => {
    if (settled) return;
    settled = true;
    unsubscribeEditors();
    unsubscribeSourceViews();
    window.clearInterval(ticker);
    window.clearTimeout(deadline);
    for (const event of INTENT_EVENTS) window.removeEventListener(event, stop, true);
  };
  const tick = (): void => {
    if (!settled && land(passage, false)) stop();
  };
  const unsubscribeEditors = subscribeEditorRegistry(tick);
  const unsubscribeSourceViews = subscribeFullPageCmViewRegistry(tick);
  const ticker = window.setInterval(tick, RETRY_MS);
  const deadline = window.setTimeout(() => {
    land(passage, true);
    stop();
  }, REVEAL_WAIT_MS);
  for (const event of INTENT_EVENTS) window.addEventListener(event, stop, true);
}
