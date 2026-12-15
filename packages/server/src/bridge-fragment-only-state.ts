import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import { Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { type ChangeObject, diffArrays } from 'diff';
import * as Y from 'yjs';
import { withPreservedCommentThreadMarks } from './comments/mark-bridge.ts';
import { mdManager } from './md-manager.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';

const CARRIABLE_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading']);
const MAX_MIDDLE_EDITS = 64;

type WhitespaceDropReason = 'budget-exceeded' | 'raw-rejected';

function recordWhitespaceDropReason(reason: WhitespaceDropReason): void {
  setActiveSpanAttributes({ 'derive.whitespace.drop_reason': reason });
}

interface TextDeltaOp {
  readonly insert?: unknown;
  readonly attributes?: Record<string, unknown>;
}

function endsInUnmarkedRun(text: Y.XmlText): boolean {
  const last = (text.toDelta() as TextDeltaOp[]).at(-1);
  return (
    last !== undefined &&
    last.attributes === undefined &&
    typeof last.insert === 'string' &&
    trimTrailingSpacesAndTabs(last.insert) !== last.insert
  );
}

function fragmentHoldsCarriableRun(node: Y.XmlFragment | Y.XmlElement): boolean {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (CARRIABLE_BLOCKS.has(child.nodeName)) {
      const last = child.length > 0 ? child.get(child.length - 1) : undefined;
      if (last instanceof Y.XmlText && endsInUnmarkedRun(last)) return true;
    } else if (fragmentHoldsCarriableRun(child)) {
      return true;
    }
  }
  return false;
}

function childrenOf(node: PMNode): PMNode[] {
  const children: PMNode[] = [];
  node.content.forEach((child) => {
    children.push(child);
  });
  return children;
}

function isBlankText(node: PMNode): boolean {
  return (
    node.isText && node.marks.length === 0 && trimTrailingSpacesAndTabs(node.textContent) === ''
  );
}

function withoutCarriableRun(block: PMNode): PMNode {
  if (!CARRIABLE_BLOCKS.has(block.type.name)) return block;
  const last = block.lastChild;
  if (last === null || !last.isText || last.marks.length > 0) return block;
  const kept = trimTrailingSpacesAndTabs(last.textContent);
  if (kept === last.textContent) return block;
  const children = childrenOf(block).slice(0, -1);
  if (kept !== '') children.push(block.type.schema.text(kept));
  else if (children.every(isBlankText)) return block;
  return block.copy(Fragment.from(children));
}

function withoutCarriableRuns(node: PMNode): PMNode {
  if (node.isTextblock) return withoutCarriableRun(node);
  if (node.isLeaf) return node;
  const children = childrenOf(node).map(withoutCarriableRuns);
  return children.every((child, i) => child === node.child(i))
    ? node
    : node.copy(Fragment.from(children));
}

function isRawPreserving(node: PMNode): boolean {
  return typeof node.attrs.sourceRaw === 'string' && node.attrs.sourceRaw !== '';
}

function serializeBlock(node: PMNode): string {
  return mdManager.serialize({ type: 'doc', content: [node.toJSON()] });
}

function sameBytesOrDerived(candidate: PMNode, derived: PMNode): PMNode {
  if (serializeBlock(candidate) === serializeBlock(derived)) return candidate;
  recordWhitespaceDropReason('raw-rejected');
  return derived;
}

function adopt(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean): PMNode {
  if (own === stripped) return own;
  if (isRawPreserving(derived)) {
    if (insideRaw) return own;
    return sameBytesOrDerived(own, derived);
  }
  if (derived.isTextblock || derived.isLeaf) return own;
  const children = childrenOf(own).map((child, i) =>
    adopt(child, stripped.child(i), derived.child(i), insideRaw),
  );
  return children.every((child, i) => child === own.child(i))
    ? own
    : derived.copy(Fragment.from(children));
}

function pairsAcross(part: ChangeObject<PMNode[]>, next: ChangeObject<PMNode[]> | undefined) {
  if (next === undefined || next.count !== part.count) return false;
  return (part.removed && next.added) || (part.added && next.removed);
}

function carryMiddle(
  own: PMNode[],
  stripped: PMNode[],
  derived: PMNode[],
  insideRaw: boolean,
): PMNode[] {
  if (own.length === 1 && derived.length === 1) {
    return [carry(own[0], stripped[0], derived[0], insideRaw)];
  }
  if (own.length === 0 || derived.length === 0) return derived;
  const parts = diffArrays(stripped, derived, {
    comparator: (left, right) => left.eq(right),
    maxEditLength: MAX_MIDDLE_EDITS,
  });
  if (parts === undefined) {
    if (own.some((node, i) => node !== stripped[i])) recordWhitespaceDropReason('budget-exceeded');
    return derived;
  }
  const out: PMNode[] = [];
  let o = 0;
  let d = 0;
  for (let k = 0; k < parts.length; k += 1) {
    const part = parts[k];
    if (!part.added && !part.removed) {
      for (let j = 0; j < part.count; j += 1, o += 1, d += 1) {
        out.push(adopt(own[o], stripped[o], derived[d], insideRaw));
      }
    } else if (pairsAcross(part, parts[k + 1])) {
      for (let j = 0; j < part.count; j += 1, o += 1, d += 1) {
        out.push(carry(own[o], stripped[o], derived[d], insideRaw));
      }
      k += 1;
    } else if (part.removed) {
      o += part.count;
    } else {
      for (let j = 0; j < part.count; j += 1, d += 1) out.push(derived[d]);
    }
  }
  return out;
}

function carryChildren(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean) {
  const ownKids = childrenOf(own);
  const strippedKids = childrenOf(stripped);
  const derivedKids = childrenOf(derived);
  const shared = Math.min(ownKids.length, derivedKids.length);
  let head = 0;
  while (head < shared && strippedKids[head].eq(derivedKids[head])) head += 1;
  let tail = 0;
  while (
    tail < shared - head &&
    strippedKids[strippedKids.length - 1 - tail].eq(derivedKids[derivedKids.length - 1 - tail])
  ) {
    tail += 1;
  }
  const out: PMNode[] = [];
  for (let i = 0; i < head; i += 1) {
    out.push(adopt(ownKids[i], strippedKids[i], derivedKids[i], insideRaw));
  }
  out.push(
    ...carryMiddle(
      ownKids.slice(head, ownKids.length - tail),
      strippedKids.slice(head, strippedKids.length - tail),
      derivedKids.slice(head, derivedKids.length - tail),
      insideRaw,
    ),
  );
  for (let i = tail; i > 0; i -= 1) {
    out.push(
      adopt(
        ownKids[ownKids.length - i],
        strippedKids[strippedKids.length - i],
        derivedKids[derivedKids.length - i],
        insideRaw,
      ),
    );
  }
  return out;
}

function carry(own: PMNode, stripped: PMNode, derived: PMNode, insideRaw: boolean): PMNode {
  if (stripped.eq(derived)) return adopt(own, stripped, derived, insideRaw);
  if (own.type !== derived.type || derived.isTextblock || derived.isLeaf) return derived;
  const outermostRaw = !insideRaw && isRawPreserving(derived);
  const children = carryChildren(own, stripped, derived, insideRaw || isRawPreserving(derived));
  if (
    children.length === derived.childCount &&
    children.every((child, i) => child === derived.child(i))
  ) {
    return derived;
  }
  const candidate = derived.copy(Fragment.from(children));
  if (!outermostRaw) return candidate;
  return sameBytesOrDerived(candidate, derived);
}

function withPreservedTrailingWhitespace(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  derived: PMNode,
): PMNode {
  if (!fragmentHoldsCarriableRun(xmlFragment)) return derived;
  const current = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema);
  const target = carry(current, withoutCarriableRuns(current), derived, false);
  if (!target.eq(derived)) setActiveSpanAttributes({ 'derive.whitespace.carried': true });
  return target;
}

export function withPreservedFragmentOnlyState(
  xmlFragment: Y.XmlFragment,
  schema: Schema,
  pmNode: PMNode,
): PMNode {
  return withPreservedTrailingWhitespace(
    xmlFragment,
    schema,
    withPreservedCommentThreadMarks(xmlFragment, schema, pmNode),
  );
}
