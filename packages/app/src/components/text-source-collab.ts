import {
  Annotation,
  type ChangeSet,
  type ChangeSpec,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  type Range,
  type SelectionRange,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  type PluginValue,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { yRemoteSelectionsTheme } from 'y-codemirror.next';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { readRelativePosition } from '@/editor/peer-relative-position';

type SourceFormat = 'text' | 'markdown';

type LineEnding = '\n' | '\r\n' | '\r';

const LINE_BREAK = /\r\n|\r|\n/g;
const BYTE_ORDER_MARK = '\uFEFF';

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function countBelow(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const item = sorted[middle];
    if (item !== undefined && item < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lineEndingOf(match: string): LineEnding {
  if (match === '\r\n') return '\r\n';
  return match === '\r' ? '\r' : '\n';
}

class SourceText {
  readonly text: string;
  readonly bomWidth: 0 | 1;
  readonly lineEnding: LineEnding;
  readonly #crlfEditorPositions: number[] = [];
  readonly #crlfSourceIndices: number[] = [];

  constructor(text: string, format: SourceFormat = 'text') {
    this.text = text;
    this.bomWidth = format === 'text' && text.startsWith(BYTE_ORDER_MARK) ? 1 : 0;
    if (!text.includes('\r')) {
      this.lineEnding = '\n';
      return;
    }
    const counts = new Map<LineEnding, number>();
    for (const match of text.matchAll(format === 'text' ? LINE_BREAK : /\r\n/g)) {
      const ending = lineEndingOf(match[0]);
      if (format === 'text') counts.set(ending, (counts.get(ending) ?? 0) + 1);
      if (ending === '\r\n') {
        this.#crlfEditorPositions.push(
          match.index - this.bomWidth - this.#crlfSourceIndices.length,
        );
        this.#crlfSourceIndices.push(match.index);
      }
    }
    let dominant: LineEnding = '\n';
    let dominantCount = 0;
    for (const [ending, count] of counts) {
      if (count > dominantCount) {
        dominant = ending;
        dominantCount = count;
      }
    }
    this.lineEnding = dominant;
  }

  sourceIndex(editorPosition: number): number {
    return this.bomWidth + editorPosition + countBelow(this.#crlfEditorPositions, editorPosition);
  }

  editorPosition(sourceIndex: number, insideLineBreak: 'before' | 'after' = 'after'): number {
    const joined = insideLineBreak === 'before' ? sourceIndex : sourceIndex - 1;
    return Math.max(0, sourceIndex - this.bomWidth - countBelow(this.#crlfSourceIndices, joined));
  }

  editorSlice(sourceFrom: number, sourceTo: number): string {
    return this.text.slice(Math.max(sourceFrom, this.bomWidth), Math.max(sourceTo, this.bomWidth));
  }
}

export function editorTextForSource(text: string): string {
  const visible = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
  return visible.replace(LINE_BREAK, '\n');
}

export interface EditorTextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SourceTextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface RelativeRange {
  readonly anchor: Y.RelativePosition;
  readonly head: Y.RelativePosition;
}

class TextSourceBinding {
  readonly ytext: Y.Text;
  readonly undoManager: Y.UndoManager;
  #source: SourceText;
  readonly format: SourceFormat;
  beforeMarkdownEdit: RelativeRange | null = null;

  constructor(ytext: Y.Text, undoManager: Y.UndoManager, format: SourceFormat = 'text') {
    this.format = format;
    this.ytext = ytext;
    this.undoManager = undoManager;
    this.#source = new SourceText(ytext.toString(), format);
  }

  get source(): SourceText {
    return this.#source;
  }

  resync(): SourceText {
    this.#source = new SourceText(this.ytext.toString(), this.format);
    return this.#source;
  }

  relativePosition(editorPosition: number, assoc = 0): Y.RelativePosition {
    return Y.createRelativePositionFromTypeIndex(
      this.ytext,
      this.#source.sourceIndex(editorPosition),
      assoc,
    );
  }

  relativeRange(range: SelectionRange): RelativeRange {
    if (range.empty || this.format !== 'markdown') {
      return {
        anchor: this.relativePosition(range.anchor, range.assoc),
        head: this.relativePosition(range.head, range.assoc),
      };
    }
    const from = this.relativePosition(range.from, 1);
    const to = this.relativePosition(range.to, -1);
    return range.head < range.anchor ? { anchor: to, head: from } : { anchor: from, head: to };
  }

  #sourcePositionOf(relative: Y.RelativePosition): { index: number; assoc: number } | null {
    const doc = this.ytext.doc;
    if (!doc) return null;
    const absolute = Y.createAbsolutePositionFromRelativePosition(relative, doc);
    if (!absolute || absolute.type !== this.ytext) return null;
    return { index: absolute.index, assoc: absolute.assoc };
  }

  #rangeEdgeEditorPosition(index: number, otherIndex: number): number {
    const isStart = this.format === 'markdown' && index < otherIndex;
    return this.#source.editorPosition(index, isStart ? 'before' : 'after');
  }

  editorRangeOf(range: RelativeRange): { anchor: number; head: number; assoc: number } | null {
    const anchor = this.#sourcePositionOf(range.anchor);
    const head = this.#sourcePositionOf(range.head);
    if (!anchor || !head) return null;
    return {
      anchor: this.#rangeEdgeEditorPosition(anchor.index, head.index),
      head: this.#rangeEdgeEditorPosition(head.index, anchor.index),
      assoc: head.assoc,
    };
  }
}

const sourceSyncAnnotation = Annotation.define<TextSourceBinding>();

interface Splice {
  readonly rawFrom: number;
  readonly rawTo: number;
  readonly insert: string;
}

function planSplice(
  text: string,
  editorFrom: number,
  editorTo: number,
  editorInsert: string,
  format: SourceFormat = 'text',
): Splice {
  let from = editorFrom;
  let to = editorTo;
  let insert = editorInsert;
  while (from > 0 && isHighSurrogate(text.charCodeAt(from - 1))) {
    from -= 1;
    insert = text.charAt(from) + insert;
  }
  while (to < text.length && isHighSurrogate(text.charCodeAt(to - 1))) {
    insert += text.charAt(to);
    to += 1;
  }
  if (format === 'markdown') return { rawFrom: from, rawTo: to, insert };
  const before = text.charAt(from - 1);
  const after = text.charAt(to);
  if (insert.length === 0) {
    return before === '\r' && after === '\n'
      ? { rawFrom: from, rawTo: to + 1, insert: '\r\n' }
      : { rawFrom: from, rawTo: to, insert };
  }
  if (before === '\r' && insert.startsWith('\n')) insert = `\r${insert}`;
  if (insert.endsWith('\r') && after === '\n') {
    insert = `${insert}\r\n`;
    to += 1;
  }
  return { rawFrom: from, rawTo: to, insert };
}

export function sourceEditsForEditorChange(
  sourceText: string,
  nextEditorText: string,
  edits: readonly EditorTextEdit[],
): SourceTextEdit[] | null {
  const source = new SourceText(sourceText);
  const editorText = editorTextForSource(sourceText);
  let editorPosition = 0;
  let sourcePosition = 0;
  let result = '';
  const sourceEdits: SourceTextEdit[] = [];
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    if (
      !Number.isInteger(edit.start) ||
      !Number.isInteger(edit.end) ||
      edit.start < editorPosition ||
      edit.end < edit.start ||
      edit.end > editorText.length ||
      (edit.start > 0 && isHighSurrogate(editorText.charCodeAt(edit.start - 1))) ||
      (edit.end > 0 && isHighSurrogate(editorText.charCodeAt(edit.end - 1)))
    ) {
      return null;
    }
    result += editorText.slice(editorPosition, edit.start) + edit.text;
    editorPosition = edit.end;
    const splice = planSplice(
      sourceText,
      source.sourceIndex(edit.start),
      source.sourceIndex(edit.end),
      edit.text.replace(LINE_BREAK, source.lineEnding),
    );
    if (splice.rawFrom < sourcePosition) return null;
    sourceEdits.push({ start: splice.rawFrom, end: splice.rawTo, text: splice.insert });
    sourcePosition = splice.rawTo;
  }
  result += editorText.slice(editorPosition);
  return result === nextEditorText ? sourceEdits : null;
}

function writeEditorChanges(binding: TextSourceBinding, changes: ChangeSet): void {
  const source = binding.source;
  const splices: Splice[] = [];
  let text = source.text;
  let shift = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const splice = planSplice(
      text,
      source.sourceIndex(fromA) + shift,
      source.sourceIndex(toA) + shift,
      inserted.sliceString(0, inserted.length, source.lineEnding),
      binding.format,
    );
    text = text.slice(0, splice.rawFrom) + splice.insert + text.slice(splice.rawTo);
    shift += splice.insert.length - (splice.rawTo - splice.rawFrom);
    splices.push(splice);
  });
  const { ytext } = binding;
  const apply = (): void => {
    for (const splice of splices) {
      if (splice.rawTo > splice.rawFrom)
        ytext.delete(splice.rawFrom, splice.rawTo - splice.rawFrom);
      if (splice.insert.length > 0) ytext.insert(splice.rawFrom, splice.insert);
    }
  };
  if (ytext.doc) ytext.doc.transact(apply, binding);
  else apply();
}

interface SourceRegion {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

function changedRegions(delta: Y.YTextEvent['delta']): SourceRegion[] {
  const regions: SourceRegion[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  for (const operation of delta) {
    if (operation.retain !== undefined) {
      oldIndex += operation.retain;
      newIndex += operation.retain;
      continue;
    }
    const deleted = operation.delete ?? 0;
    const inserted = typeof operation.insert === 'string' ? operation.insert.length : 0;
    const last = regions.at(-1);
    if (last && last.oldTo === oldIndex && last.newTo === newIndex) {
      last.oldTo += deleted;
      last.newTo += inserted;
    } else {
      regions.push({
        oldFrom: oldIndex,
        oldTo: oldIndex + deleted,
        newFrom: newIndex,
        newTo: newIndex + inserted,
      });
    }
    oldIndex += deleted;
    newIndex += inserted;
  }
  return regions;
}

function editorChangesFor(
  regions: SourceRegion[],
  before: SourceText,
  after: SourceText,
): ChangeSpec[] {
  const merged: SourceRegion[] = [];
  for (const region of regions) {
    const widened = { ...region };
    if (
      before.text.charAt(widened.oldTo) === BYTE_ORDER_MARK &&
      after.text.charAt(widened.newTo) === BYTE_ORDER_MARK &&
      (widened.oldTo === 0) !== (widened.newTo === 0)
    ) {
      widened.oldTo += 1;
      widened.newTo += 1;
    }
    if (before.text.charAt(widened.oldFrom - 1) === '\r') {
      widened.oldFrom -= 1;
      widened.newFrom -= 1;
    }
    if (before.text.charAt(widened.oldTo) === '\n') {
      widened.oldTo += 1;
      widened.newTo += 1;
    }
    const last = merged.at(-1);
    if (last && last.oldTo >= widened.oldFrom) {
      last.oldTo = widened.oldTo;
      last.newTo = widened.newTo;
    } else {
      merged.push(widened);
    }
  }
  return merged.map((region) => ({
    from: before.editorPosition(region.oldFrom),
    to: before.editorPosition(region.oldTo),
    insert: after.editorSlice(region.newFrom, region.newTo),
  }));
}

const markdownEdit = Annotation.define<ChangeSet>();

export function hasRawMarkdownEdit(transaction: Transaction): boolean {
  return transaction.annotation(markdownEdit) !== undefined;
}

function editedMarkdown(source: SourceText, changes: ChangeSet): SourceText {
  const parts: string[] = [];
  let end = 0;
  changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    parts.push(source.text.slice(end, source.sourceIndex(from)), inserted.toString());
    end = source.sourceIndex(to);
  });
  parts.push(source.text.slice(end));
  return new SourceText(parts.join(''), 'markdown');
}

function markdownProjection(binding: TextSourceBinding): Extension {
  const snapshot = StateField.define<SourceText>({
    create: () => binding.source,
    update(source, transaction) {
      if (transaction.annotation(sourceSyncAnnotation) === binding) return binding.source;
      const changes = transaction.annotation(markdownEdit) ?? transaction.changes;
      return changes.empty ? source : editedMarkdown(source, changes);
    },
  });
  return [
    snapshot,
    Prec.highest(
      EditorState.transactionFilter.of((transaction) => {
        if (!transaction.docChanged || transaction.annotation(sourceSyncAnnotation) === binding)
          return transaction;
        const source = transaction.startState.field(snapshot);
        if (!source.text.includes('\r')) return transaction;
        const joins: ChangeSpec[] = [];
        transaction.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
          const left = source.text.charAt(source.sourceIndex(fromA) - 1);
          const right = source.text.charAt(source.sourceIndex(toA));
          const first = inserted.length ? inserted.sliceString(0, 1) : right;
          if (left === '\r' && first === '\n') joins.push({ from: fromB, to: fromB + 1 });
        });
        if (!joins.length) return transaction;
        return [
          transaction,
          { changes: joins, sequential: true, annotations: markdownEdit.of(transaction.changes) },
        ];
      }),
    ),
  ];
}

function receiveMarkdownChanges(
  view: EditorView,
  regions: SourceRegion[],
  before: SourceText,
  after: SourceText,
  annotations: readonly Annotation<unknown>[],
): void {
  let state = view.state;
  const transactions: Transaction[] = [];
  for (const { oldFrom, oldTo, newFrom, newTo } of regions) {
    const rightLF = before.text.charAt(oldTo) === '\n';
    const end = rightLF ? 1 : 0;
    const from = after.editorPosition(newFrom);
    let removed = before.editorPosition(oldTo + end) - before.editorPosition(oldFrom);
    let inserted = after.text.slice(newFrom, newTo + end);
    if (after.text.charAt(newFrom - 1) === '\r' && inserted.startsWith('\n'))
      inserted = inserted.slice(1);
    inserted = inserted.replace(LINE_BREAK, '\n');
    if (rightLF && removed && inserted.length) {
      removed -= 1;
      inserted = inserted.slice(0, -1);
    }
    if (!removed && !inserted) continue;
    const transaction = state.update({
      changes: { from, to: from + removed, insert: inserted },
      annotations,
    });
    transactions.push(transaction);
    state = transaction.state;
  }
  if (!transactions.length) transactions.push(state.update({ annotations }));
  view.dispatch(transactions);
}

class TextSourceSync implements PluginValue {
  readonly #binding: TextSourceBinding;
  readonly #observer: (event: Y.YTextEvent, transaction: Y.Transaction) => void;

  constructor(view: EditorView, binding: TextSourceBinding) {
    this.#binding = binding;
    binding.resync();
    this.#observer = (event, transaction) => {
      const before = binding.source;
      const after = binding.resync();
      if (transaction.origin === binding) return;
      const annotations = [
        sourceSyncAnnotation.of(binding),
        Transaction.remote.of(true),
        Transaction.addToHistory.of(false),
      ];
      const regions = changedRegions(event.delta);
      if (binding.format === 'markdown') {
        receiveMarkdownChanges(view, regions, before, after, annotations);
        return;
      }
      const changes = editorChangesFor(regions, before, after);
      if (changes.length > 0) view.dispatch({ changes, annotations });
    };
    binding.ytext.observe(this.#observer);
  }

  update(update: ViewUpdate): void {
    for (const transaction of update.transactions) {
      if (transaction.annotation(sourceSyncAnnotation) === this.#binding) continue;
      const changes = transaction.annotation(markdownEdit) ?? transaction.changes;
      if (changes.empty) continue;
      if (this.#binding.format === 'markdown') {
        this.#binding.beforeMarkdownEdit = this.#binding.relativeRange(
          transaction.startState.selection.main,
        );
      }
      writeEditorChanges(this.#binding, changes);
    }
  }

  destroy(): void {
    this.#binding.ytext.unobserve(this.#observer);
  }
}

class RemoteCaretWidget extends WidgetType {
  readonly color: string;
  readonly name: string;

  constructor(color: string, name: string) {
    super();
    this.color = color;
    this.name = name;
  }

  toDOM(view: EditorView): HTMLElement {
    const document = view.dom.ownerDocument;
    const caret = document.createElement('span');
    caret.className = 'cm-ySelectionCaret';
    caret.style.backgroundColor = this.color;
    caret.style.borderColor = this.color;
    const dot = document.createElement('div');
    dot.className = 'cm-ySelectionCaretDot';
    const info = document.createElement('div');
    info.className = 'cm-ySelectionInfo';
    info.textContent = this.name;
    caret.append('⁠', dot, '⁠', info, '⁠');
    return caret;
  }

  override eq(widget: WidgetType): boolean {
    return (
      widget instanceof RemoteCaretWidget &&
      widget.color === this.color &&
      widget.name === this.name
    );
  }

  override get estimatedHeight(): number {
    return -1;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

interface AwarenessCursor {
  readonly anchor: Y.RelativePosition;
  readonly head: Y.RelativePosition;
}

function cursorOf(state: Record<string, unknown> | null | undefined): AwarenessCursor | null {
  const cursor: unknown = state?.cursor;
  if (typeof cursor !== 'object' || cursor === null) return null;
  if (!('anchor' in cursor) || !('head' in cursor)) return null;
  const anchor = readRelativePosition(cursor.anchor);
  const head = readRelativePosition(cursor.head);
  return anchor && head ? { anchor, head } : null;
}

function userOf(state: Record<string, unknown>): {
  color: string;
  colorLight: string;
  name: string;
} {
  const user: unknown = state.user;
  const field = (key: string): string | null => {
    if (typeof user !== 'object' || user === null || !(key in user)) return null;
    const value: unknown = Reflect.get(user, key);
    return typeof value === 'string' ? value : null;
  };
  const color = field('color') ?? '#30bced';
  return {
    color,
    colorLight: field('colorLight') ?? `${color}33`,
    name: field('name') ?? 'Anonymous',
  };
}

const remoteSelectionsChanged = Annotation.define<null>();

class RemoteSelections implements PluginValue {
  decorations: DecorationSet = Decoration.none;
  readonly #binding: TextSourceBinding;
  readonly #awareness: Awareness;
  readonly #listener: (changes: { added: number[]; updated: number[]; removed: number[] }) => void;

  constructor(view: EditorView, binding: TextSourceBinding, awareness: Awareness) {
    this.#binding = binding;
    this.#awareness = awareness;
    this.#listener = ({ added, updated, removed }) => {
      const clients = [...added, ...updated, ...removed];
      if (clients.some((client) => client !== awareness.doc.clientID)) {
        view.dispatch({ annotations: remoteSelectionsChanged.of(null) });
      }
    };
    awareness.on('change', this.#listener);
  }

  update(update: ViewUpdate): void {
    this.#publishLocalCursor(update);
    this.decorations = this.#remoteSelections(update);
  }

  destroy(): void {
    this.#awareness.off('change', this.#listener);
  }

  #publishLocalCursor(update: ViewUpdate): void {
    const local = this.#awareness.getLocalState();
    if (local == null) return;
    if (!update.view.hasFocus || !update.view.dom.ownerDocument.hasFocus()) return;
    const selection = update.state.selection.main;
    const anchor = this.#binding.relativePosition(selection.anchor);
    const head = this.#binding.relativePosition(selection.head);
    const current = cursorOf(local);
    if (
      current === null ||
      !Y.compareRelativePositions(current.anchor, anchor) ||
      !Y.compareRelativePositions(current.head, head)
    ) {
      this.#awareness.setLocalStateField('cursor', { anchor, head });
    }
  }

  #remoteSelections(update: ViewUpdate): DecorationSet {
    const doc = update.state.doc;
    const decorations: Range<Decoration>[] = [];
    for (const [client, state] of this.#awareness.getStates()) {
      if (client === this.#awareness.doc.clientID) continue;
      const cursor = cursorOf(state);
      if (!cursor) continue;
      const range = this.#binding.editorRangeOf(cursor);
      if (!range) continue;
      const { color, colorLight, name } = userOf(state);
      const start = Math.min(range.anchor, range.head);
      const end = Math.max(range.anchor, range.head);
      const startLine = doc.lineAt(start);
      const endLine = doc.lineAt(end);
      const selectionMark = Decoration.mark({
        attributes: { style: `background-color: ${colorLight}` },
        class: 'cm-ySelection',
      });
      if (startLine.number === endLine.number) {
        if (end > start) decorations.push(selectionMark.range(start, end));
      } else {
        if (startLine.to > start) decorations.push(selectionMark.range(start, startLine.to));
        if (end > endLine.from) decorations.push(selectionMark.range(endLine.from, end));
        for (let line = startLine.number + 1; line < endLine.number; line += 1) {
          decorations.push(
            Decoration.line({
              attributes: { style: `background-color: ${colorLight}`, class: 'cm-yLineSelection' },
            }).range(doc.line(line).from),
          );
        }
      }
      decorations.push(
        Decoration.widget({
          side: range.head - range.anchor > 0 ? -1 : 1,
          block: false,
          widget: new RemoteCaretWidget(color, name),
        }).range(range.head),
      );
    }
    return Decoration.set(decorations, true);
  }
}

interface UndoStackEvent {
  readonly stackItem: { readonly meta: Map<unknown, unknown> };
  readonly origin?: unknown;
  readonly changedParentTypes?: Map<unknown, unknown>;
}

function isRelativeRange(value: unknown): value is RelativeRange {
  return typeof value === 'object' && value !== null && 'anchor' in value && 'head' in value;
}

class UndoSelections implements PluginValue {
  readonly #binding: TextSourceBinding;
  readonly #onAdded: (event: UndoStackEvent) => void;
  readonly #onPopped: (event: UndoStackEvent) => void;
  #beforeChange: RelativeRange | null = null;

  constructor(view: EditorView, binding: TextSourceBinding) {
    this.#binding = binding;
    this.#onAdded = ({ stackItem, origin, changedParentTypes }) => {
      const selection =
        (origin === binding || origin === binding.undoManager) && binding.format === 'markdown'
          ? binding.beforeMarkdownEdit
          : this.#beforeChange;
      if (!changedParentTypes?.has(binding.ytext) || selection === null) return;
      if (!stackItem.meta.has(this)) stackItem.meta.set(this, selection);
    };
    this.#onPopped = ({ stackItem }) => {
      const stored = stackItem.meta.get(this);
      if (!isRelativeRange(stored)) return;
      const range = binding.editorRangeOf(stored);
      if (!range) return;
      const selection =
        binding.format === 'markdown' && range.anchor === range.head
          ? EditorSelection.cursor(range.head, range.assoc)
          : EditorSelection.range(range.anchor, range.head);
      view.dispatch({
        selection: EditorSelection.create([selection]),
        effects: EditorView.scrollIntoView(selection),
      });
      this.#beforeChange = binding.relativeRange(view.state.selection.main);
    };
    binding.undoManager.on('stack-item-added', this.#onAdded);
    binding.undoManager.on('stack-item-popped', this.#onPopped);
    binding.undoManager.addTrackedOrigin(binding);
  }

  update(update: ViewUpdate): void {
    if (!update.selectionSet) return;
    if (update.transactions[0]?.annotation(sourceSyncAnnotation) === this.#binding) return;
    this.#beforeChange = this.#binding.relativeRange(update.state.selection.main);
  }

  destroy(): void {
    this.#binding.undoManager.off('stack-item-added', this.#onAdded);
    this.#binding.undoManager.off('stack-item-popped', this.#onPopped);
    this.#binding.undoManager.removeTrackedOrigin(this.#binding);
  }
}

export function textSourceCollab(
  ytext: Y.Text,
  awareness: Awareness | null,
  { undoManager }: { undoManager: Y.UndoManager },
): Extension {
  return sourceCollab(new TextSourceBinding(ytext, undoManager), awareness);
}

export function markdownSourceCollab(ytext: Y.Text, undoManager: Y.UndoManager): Extension {
  return sourceCollab(new TextSourceBinding(ytext, undoManager, 'markdown'), null);
}

function sourceCollab(binding: TextSourceBinding, awareness: Awareness | null): Extension {
  const { undoManager } = binding;
  const extensions: Extension[] = [ViewPlugin.define((view) => new TextSourceSync(view, binding))];
  if (binding.format === 'markdown') extensions.push(markdownProjection(binding));
  if (awareness) {
    extensions.push(
      yRemoteSelectionsTheme,
      ViewPlugin.define((view) => new RemoteSelections(view, binding, awareness), {
        decorations: (plugin) => plugin.decorations,
      }),
    );
  }
  const step = (view: EditorView, direction: 'undo' | 'redo'): true => {
    if (binding.format === 'markdown') {
      binding.beforeMarkdownEdit = binding.relativeRange(view.state.selection.main);
    }
    if (direction === 'undo') undoManager.undo();
    else undoManager.redo();
    return true;
  };
  const undo = (view: EditorView): true => step(view, 'undo');
  const redo = (view: EditorView): true => step(view, 'redo');
  const history = [
    keymap.of([
      { key: 'Mod-z', run: undo },
      { key: 'Mod-y', mac: binding.format === 'markdown' ? 'Mod-Shift-z' : 'Mod-y', run: redo },
      { key: 'Mod-Shift-z', run: redo },
    ]),
    EditorView.domEventHandlers({
      beforeinput(event, view) {
        if (event.inputType === 'historyUndo') {
          event.preventDefault();
          return undo(view);
        }
        if (event.inputType === 'historyRedo') {
          event.preventDefault();
          return redo(view);
        }
        return false;
      },
    }),
  ];
  extensions.push(
    ViewPlugin.define((view) => new UndoSelections(view, binding)),
    binding.format === 'markdown' ? history : Prec.highest(history),
  );
  return extensions;
}
