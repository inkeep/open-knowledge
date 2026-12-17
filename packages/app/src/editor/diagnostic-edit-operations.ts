import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import {
  AddMarkStep,
  RemoveMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
} from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { EditOperation } from '@/lib/local-diagnostics/diagnostic-entry';
import { rememberScrollWrite } from '@/lib/local-diagnostics/interaction-recorder';
import {
  documentNames,
  isLocalDiagnosticRecording,
  recordLocalDiagnostic,
} from '@/lib/local-diagnostics/recorder';
import { isCatchUpApply } from './binding-staleness-guard';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports';
import { isUserIntentOrigin } from './extensions/autonomous-fragment-edit';
import { getEditorView } from './utils/get-editor-view';

export interface OperationShape {
  readonly op: EditOperation;
  readonly pos: number;
  readonly length: number;
  readonly inserted: number;
}

export function replacement(pos: number, length: number, inserted: number): OperationShape {
  const op: EditOperation =
    inserted === 0 ? (length === 0 ? 'other' : 'delete') : length === 0 ? 'insert' : 'replace';
  return { op, pos, length, inserted };
}

function stepShape(step: Step): OperationShape | null {
  if (step instanceof ReplaceStep)
    return replacement(step.from, step.to - step.from, step.slice.size);
  if (step instanceof ReplaceAroundStep)
    return replacement(
      step.from,
      step.gapFrom - step.from + (step.to - step.gapTo),
      step.slice.size,
    );
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep)
    return { op: 'format', pos: step.from, length: step.to - step.from, inserted: 0 };
  return null;
}

const UNKNOWN_SHAPE: OperationShape = { op: 'other', pos: 0, length: 0, inserted: 0 };

export function combined(shapes: readonly OperationShape[]): OperationShape {
  const [first, ...rest] = shapes;
  if (first === undefined) return UNKNOWN_SHAPE;
  return rest.reduce<OperationShape>(
    (sum, shape) => ({
      op: sum.op === shape.op ? sum.op : 'other',
      pos: Math.min(sum.pos, shape.pos),
      length: sum.length + shape.length,
      inserted: sum.inserted + shape.inserted,
    }),
    first,
  );
}

export interface ChangedRange {
  readonly from: number;
  readonly to: number;
}

export function changedRange(before: ProseMirrorNode, after: ProseMirrorNode): ChangedRange | null {
  const from = before.content.findDiffStart(after.content);
  if (from === null) return null;
  const end = before.content.findDiffEnd(after.content);
  return { from, to: end === null ? after.content.size : Math.max(from, end.b) };
}

function scrollHostOf(view: EditorView): HTMLElement | null {
  return view.dom.closest<HTMLElement>(`.${DOCUMENT_SCROLL_HOST_CLASS}`);
}

function isRemoteApply(transaction: Transaction): boolean {
  return transaction.docChanged && isCatchUpApply(transaction.getMeta(ySyncPluginKey));
}

function recordRemoteChange(
  view: EditorView,
  documentPath: string,
  transaction: Transaction,
  scrollBefore: number,
): void {
  const range = changedRange(transaction.before, transaction.doc);
  if (range === null) return;
  const host = scrollHostOf(view);
  const start =
    host === null
      ? null
      : view.coordsAtPos(range.from).top - host.getBoundingClientRect().top + host.scrollTop;
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'remote-change',
    doc: documentNames.id(documentPath),
    sizeBefore: transaction.before.content.size,
    sizeAfter: transaction.doc.content.size,
    from: range.from,
    to: range.to,
    aboveViewport: start !== null && start < scrollBefore,
    scrollBefore,
    scrollAfter: host?.scrollTop ?? 0,
  });
}

function recordRemoteChanges(editor: Editor, documentPath: string): () => void {
  const scrollBefore = new WeakMap<Transaction, number>();
  let measureFailureReported = false;
  const onBeforeTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (!isLocalDiagnosticRecording() || !isRemoteApply(transaction)) return;
    const view = getEditorView(editor);
    const host = view === undefined ? null : scrollHostOf(view);
    scrollBefore.set(transaction, host?.scrollTop ?? 0);
  };
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    const before = scrollBefore.get(transaction);
    const view = getEditorView(editor);
    if (before === undefined || view === undefined) return;
    try {
      recordRemoteChange(view, documentPath, transaction, before);
    } catch (error) {
      if (measureFailureReported) return;
      measureFailureReported = true;
      console.warn('[local-diagnostics] a remote change could not be measured', error);
    }
  };
  editor.on('beforeTransaction', onBeforeTransaction);
  editor.on('transaction', onTransaction);
  return () => {
    editor.off('beforeTransaction', onBeforeTransaction);
    editor.off('transaction', onTransaction);
  };
}

function recordSelectionScrolls(editor: Editor): () => void {
  const scrollBefore = new WeakMap<Transaction, { host: HTMLElement; top: number }>();
  const onBeforeTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (!transaction.scrolledIntoView || !isLocalDiagnosticRecording()) return;
    const view = getEditorView(editor);
    const host = view === undefined ? null : scrollHostOf(view);
    if (host !== null) scrollBefore.set(transaction, { host, top: host.scrollTop });
  };
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    const before = scrollBefore.get(transaction);
    if (before !== undefined && before.host.scrollTop < before.top)
      rememberScrollWrite(before.host, 'editor-selection', new Error('editor-selection'));
  };
  editor.on('beforeTransaction', onBeforeTransaction);
  editor.on('transaction', onTransaction);
  return () => {
    editor.off('beforeTransaction', onBeforeTransaction);
    editor.off('transaction', onTransaction);
  };
}

export function recordWysiwygEditOperations(editor: Editor, documentPath: string): () => void {
  const stopRemote = recordRemoteChanges(editor, documentPath);
  const stopSelectionScrolls = recordSelectionScrolls(editor);
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    if (!transaction.docChanged || !isLocalDiagnosticRecording()) return;
    const shapes = transaction.steps.flatMap((step) => stepShape(step) ?? []);
    const shape = combined(shapes);
    recordLocalDiagnostic({
      at: Date.now(),
      kind: 'edit',
      editor: 'wysiwyg',
      doc: documentNames.id(documentPath),
      origin: isUserIntentOrigin(transaction) ? 'user' : 'other',
      steps: transaction.steps.length,
      ...shape,
      ...(shapes.length < transaction.steps.length ? { op: 'other' as const } : {}),
    });
  };
  editor.on('transaction', onTransaction);
  return () => {
    editor.off('transaction', onTransaction);
    stopSelectionScrolls();
    stopRemote();
  };
}
