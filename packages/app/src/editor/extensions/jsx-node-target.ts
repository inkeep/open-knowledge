import type { NodeViewProps } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';

type JsxNodeTarget =
  | { kind: 'current' | 'changed'; pos: number; node: PmNode }
  | { kind: 'removed' };

export type JsxTargetLoss = 'removed' | 'changed';

export interface JsxElementTarget {
  readonly pos: number;
  readonly node: PmNode;
}

export function resolveJsxNodeTarget(
  doc: PmNode,
  getPos: NodeViewProps['getPos'],
  expected: PmNode,
): JsxNodeTarget {
  const pos = getPos();
  if (pos === undefined) return { kind: 'removed' };
  const node = doc.nodeAt(pos);
  if (!node) return { kind: 'removed' };
  return { kind: node.eq(expected) ? 'current' : 'changed', pos, node };
}

export function isSameJsxElement(current: PmNode, expected: PmNode): boolean {
  return (
    current.type === expected.type &&
    current.attrs.kind === 'element' &&
    current.attrs.componentName === expected.attrs.componentName
  );
}

export function resolveJsxElement(
  doc: PmNode,
  getPos: NodeViewProps['getPos'],
  expected: PmNode,
): JsxElementTarget | JsxTargetLoss {
  const pos = getPos();
  const node = pos === undefined ? null : doc.nodeAt(pos);
  if (pos === undefined || !node) return 'removed';
  return isSameJsxElement(node, expected) ? { pos, node } : 'changed';
}
