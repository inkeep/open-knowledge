import { isAllowedLinkUri } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import {
  type MarkdownLinkMatch,
  matchMarkdownLinks,
} from '@inkeep/openknowledge-core/markdown/inline-link';
import { Extension } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const LINK_MARK = 'link';

interface TypedLink {
  start: number;
  fullMatch: string;
  label: string;
  href: string;
}

interface ComposedRange {
  from: number;
  to: number;
  replaced: string;
  open: boolean;
  lost: boolean;
}

function endsInsideUnfinishedDestination(text: string): boolean {
  return ['>)', ')'.repeat(text.length)].some((closers) =>
    matchMarkdownLinks(text + closers).some(
      ({ end, titleSuffix }) => end > text.length && !titleSuffix,
    ),
  );
}

function plainTextBefore(parent: PmNode, to: number): string {
  let text = '';
  parent.forEach((node, offset) => {
    if (offset >= to) return;
    const isPlain = node.isText && !node.marks.some(({ type }) => type.spec.code);
    text = isPlain ? text + (node.text ?? '').slice(0, to - offset) : '';
  });
  return text;
}

function isInCode($pos: ResolvedPos): boolean {
  if ($pos.parent.type.spec.code) return true;
  const node = $pos.nodeBefore ?? $pos.nodeAfter;
  return !!node?.marks.some(({ type }) => type.spec.code);
}

function findTypedLink(text: string): MarkdownLinkMatch | null {
  const link = matchMarkdownLinks(text).at(-1);
  if (link?.end !== text.length) return null;
  const isImage = link.image || link.label.startsWith('![');
  if (isImage || link.label.includes(']') || link.titleSuffix) return null;
  if (!link.label || !link.href) return null;
  if (link.href.startsWith('<') && link.href.endsWith('>')) return null;
  if (!isAllowedLinkUri(link.href)) return null;
  if (endsInsideUnfinishedDestination(text)) return null;
  return link;
}

function typedLinkEndingAt($end: ResolvedPos, inserted: string): TypedLink | null {
  if (isInCode($end)) return null;
  const run = plainTextBefore($end.parent, $end.parentOffset) + inserted;
  const link = findTypedLink(run);
  if (!link) return null;
  const fullMatch = run.slice(link.start);
  return {
    start: $end.pos + inserted.length - fullMatch.length,
    fullMatch,
    label: link.label,
    href: link.href,
  };
}

function collapseToLink(view: EditorView, { start, fullMatch, label, href }: TypedLink): void {
  if (view.isDestroyed || view.composing) return;
  const { state } = view;
  const markType = state.schema.marks[LINK_MARK];
  if (!markType) return;

  const end = start + fullMatch.length;
  if (start < 0 || end > state.doc.content.size) return;
  if (state.doc.textBetween(start, end) !== fullMatch) return;
  if (state.doc.rangeHasMark(start, end, markType)) return;

  const sourceUrlForm = href.startsWith('<') ? 'angle-bracketed' : null;
  const linked = state.schema.text(label, [markType.create({ href, sourceUrlForm })]);
  try {
    dispatchAsOwnUndoStep(view, state.tr.replaceRangeWith(start, end, linked));
  } catch (err) {
    console.warn('[inline-link-rule] collapse dispatch failed', { start, label, href }, err);
  }
}

function mapComposedRange(range: ComposedRange, transactions: readonly Transaction[]): void {
  for (const { mapping } of transactions) {
    const from = mapping.mapResult(range.from, -1);
    const to = mapping.mapResult(range.to, range.open ? 1 : -1);
    range.lost ||= from.deleted || (!range.open && to.deleted);
    range.from = from.pos;
    range.to = to.pos;
  }
}

function widenComposedRange(range: ComposedRange, doc: PmNode, from: number, to: number): void {
  const before = from < range.from ? doc.textBetween(from, range.from) : '';
  const after = to > range.to ? doc.textBetween(range.to, to) : '';
  range.replaced = before + range.replaced + after;
  range.from = Math.min(range.from, from);
  range.to = Math.max(range.to, to);
}

function sharedSuffixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a.at(-1 - length) === b.at(-1 - length)) {
    length++;
  }
  return length;
}

function linkComposedText(view: EditorView, { from, to, replaced, lost }: ComposedRange): void {
  if (lost || to <= from || view.isDestroyed || view.composing) return;
  const { doc } = view.state;
  const composed = doc.textBetween(from, to);
  if (!composed.endsWith(')') || composed === replaced) return;
  const typed = typedLinkEndingAt(doc.resolve(to), '');
  if (!typed || typed.fullMatch.length <= sharedSuffixLength(composed, replaced)) return;
  collapseToLink(view, typed);
}

export const InlineLinkInputRule = Extension.create({
  name: 'inlineLinkInputRule',

  addProseMirrorPlugins() {
    const tracked = new Set<ComposedRange>();
    let current: ComposedRange | null = null;
    return [
      new Plugin({
        appendTransaction(transactions) {
          for (const range of tracked) mapComposedRange(range, transactions);
          return null;
        },
        props: {
          handleTextInput(view, from, to, text) {
            if (view.composing) {
              if (current) widenComposedRange(current, view.state.doc, from, to);
              return false;
            }
            if (!text.endsWith(')')) return false;
            const typed = typedLinkEndingAt(view.state.doc.resolve(from), text);
            if (typed) queueMicrotask(() => collapseToLink(view, typed));
            return false;
          },
          handleDOMEvents: {
            compositionstart(view) {
              if (current) tracked.delete(current);
              current = null;
              queueMicrotask(() => {
                if (current || view.isDestroyed) return;
                const { from, to } = view.state.selection;
                const replaced = view.state.doc.textBetween(from, to);
                current = { from, to, replaced, open: true, lost: false };
                tracked.add(current);
              });
              return false;
            },
            compositionend(view) {
              const ended = current;
              current = null;
              if (!ended) return false;
              ended.open = false;
              setTimeout(() => {
                tracked.delete(ended);
                linkComposedText(view, ended);
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
