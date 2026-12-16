import type { Nodes, Parents } from 'mdast';
import { CONTINUE, EXIT, SKIP } from 'unist-util-visit';

export { CONTINUE, EXIT, SKIP };

type Action = typeof CONTINUE | typeof EXIT | typeof SKIP;

export type VisitResult =
  | Action
  | number
  | readonly [action?: Action | null | undefined, index?: number | null | undefined]
  | null
  | undefined;

type NodeOfType<Type extends Nodes['type']> = Extract<Nodes, { type: Type }>;

export type MdastVisitor<Node extends Nodes = Nodes> = (
  node: Node,
  index: number | undefined,
  parent: Parents | undefined,
) => VisitResult;

export type MdastNodeVisitor<Node extends Nodes = Nodes> = (node: Node) => VisitResult;

const EXITED: unique symbol = Symbol('exited');

type Step = number | undefined | typeof EXITED;

function walk(
  node: Nodes,
  position: number | undefined,
  parent: Parents | undefined,
  type: string | undefined,
  visitor: MdastVisitor,
): Step {
  let action: unknown;
  let index: unknown;
  if (type === undefined || node.type === type) {
    const result = visitor(node, position, parent);
    if (Array.isArray(result)) {
      action = result[0];
      index = result[1];
    } else if (typeof result === 'number') {
      action = CONTINUE;
      index = result;
    } else {
      action = result;
    }
    if (action === EXIT) return EXITED;
  }
  if ('children' in node && node.children && action !== SKIP) {
    const container = node as Parents;
    let offset = 0;
    while (offset > -1 && offset < container.children.length) {
      const next = walk(container.children[offset] as Nodes, offset, container, type, visitor);
      if (next === EXITED) return EXITED;
      offset = typeof next === 'number' ? next : offset + 1;
    }
  }
  return typeof index === 'number' ? index : undefined;
}

export function visitMdast(tree: Nodes, visitor: MdastVisitor): void;
export function visitMdast<Type extends Nodes['type']>(
  tree: Nodes,
  type: Type,
  visitor: MdastVisitor<NodeOfType<Type>>,
): void;
export function visitMdast(
  tree: Nodes,
  typeOrVisitor: string | MdastVisitor,
  maybeVisitor?: MdastVisitor,
): void {
  const type = typeof typeOrVisitor === 'string' ? typeOrVisitor : undefined;
  const visitor = (
    typeof typeOrVisitor === 'string' ? maybeVisitor : typeOrVisitor
  ) as MdastVisitor;
  walk(tree, undefined, undefined, type, visitor);
}

export function visitMdastNodes(tree: Nodes, visitor: MdastNodeVisitor): void;
export function visitMdastNodes<Type extends Nodes['type']>(
  tree: Nodes,
  type: Type,
  visitor: MdastNodeVisitor<NodeOfType<Type>>,
): void;
export function visitMdastNodes(
  tree: Nodes,
  typeOrVisitor: string | MdastNodeVisitor,
  maybeVisitor?: MdastNodeVisitor,
): void {
  const type = typeof typeOrVisitor === 'string' ? typeOrVisitor : undefined;
  const visitor = (
    typeof typeOrVisitor === 'string' ? maybeVisitor : typeOrVisitor
  ) as MdastNodeVisitor;
  walk(tree, undefined, undefined, type, visitor);
}
