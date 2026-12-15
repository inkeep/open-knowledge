import { syntaxTree } from '@codemirror/language';
import {
  type EditorState,
  type Extension,
  type Range,
  RangeSet,
  RangeValue,
  StateField,
  type Text,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';

const brokenRefMark = Decoration.mark({ class: 'cm-link-ref-broken' });
const LINK_DEF_RE = /^\s{0,3}\[([^\]]+)\]:\s/;
const INLINE_REF_RE = /\[([^\]]*)\]\[([^\]]*)\]/g;
const CODE_NODE_NAMES = new Set(['FencedCode', 'CodeBlock', 'InlineCode']);

class Candidate extends RangeValue {
  readonly kind: 'definition' | 'reference';
  readonly label: string;
  readonly column: number;

  constructor(kind: 'definition' | 'reference', label: string, column: number) {
    super();
    this.kind = kind;
    this.label = label;
    this.column = column;
  }
}

function scanLines(doc: Text, first: number, last: number, found: Range<Candidate>[]) {
  let start = doc.line(first).from;
  for (const line of doc.iterLines(first, last + 1)) {
    if (line.includes('[')) {
      const definition = LINK_DEF_RE.exec(line);
      if (definition) {
        found.push(
          new Candidate('definition', definition[1].toLowerCase(), 0).range(
            start,
            start + line.length,
          ),
        );
      } else {
        for (const match of line.matchAll(INLINE_REF_RE)) {
          const from = start + match.index;
          const label = (match[2] || match[1]).toLowerCase();
          found.push(
            new Candidate('reference', label, match.index).range(from, from + match[0].length),
          );
        }
      }
    }
    start += line.length + 1;
  }
}

function referenceMarks(state: EditorState, candidates: RangeSet<Candidate>): DecorationSet {
  if (!candidates.size) return Decoration.none;
  const tree = syntaxTree(state);
  function inCode(pos: number) {
    const cursor = tree.resolve(pos, 1).cursor();
    do {
      if (CODE_NODE_NAMES.has(cursor.name) && pos < cursor.to) return true;
    } while (cursor.parent());
    return false;
  }

  const definitions = new Set<string>();
  const references: Range<Candidate>[] = [];
  for (const cursor = candidates.iter(); cursor.value; cursor.next()) {
    const { value, from, to } = cursor;
    if (inCode(from - value.column)) continue;
    if (value.kind === 'definition') definitions.add(value.label);
    else if (!value.column || !inCode(from)) references.push(value.range(from, to));
  }
  return Decoration.set(
    references
      .filter((ref) => !definitions.has(ref.value.label))
      .map((ref) => brokenRefMark.range(ref.from, ref.to)),
  );
}

function initialReferences(state: EditorState) {
  const found: Range<Candidate>[] = [];
  scanLines(state.doc, 1, state.doc.lines, found);
  const candidates = RangeSet.of(found);
  return { candidates, marks: referenceMarks(state, candidates) };
}

export function scanBrokenRefs(state: EditorState): DecorationSet {
  return initialReferences(state).marks;
}

function inChangedLines(starts: number[], ends: number[], pos: number) {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= pos) low = mid + 1;
    else high = mid;
  }
  return low > 0 && pos <= ends[low - 1];
}

export const brokenRefField: Extension = StateField.define({
  create: initialReferences,
  update(previous, tr) {
    if (!tr.docChanged) return previous;
    const starts: number[] = [];
    const ends: number[] = [];
    const found: Range<Candidate>[] = [];
    let scannedThrough = 0;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      starts.push(tr.startState.doc.lineAt(fromA).from);
      ends.push(tr.startState.doc.lineAt(toA).to);
      const first = Math.max(scannedThrough + 1, tr.newDoc.lineAt(fromB).number);
      const last = tr.newDoc.lineAt(toB).number;
      if (first <= last) scanLines(tr.newDoc, first, last, found);
      scannedThrough = last;
    });
    const candidates = previous.candidates
      .update({
        filterFrom: starts[0],
        filterTo: ends[ends.length - 1],
        filter: (from) => !inChangedLines(starts, ends, from),
      })
      .map(tr.changes)
      .update({ add: found });
    return { candidates, marks: referenceMarks(tr.state, candidates) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.marks),
});
