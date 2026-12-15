interface KeyboardNode {
  readonly id: string;
  readonly label: string;
}

export function graphKeyboardOrder<Node extends KeyboardNode>(nodes: readonly Node[]): Node[] {
  return nodes.toSorted((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function graphNodeAfter<Node extends KeyboardNode>(
  ordered: readonly Node[],
  currentId: string | null,
  step: 1 | -1,
): Node | undefined {
  const at = ordered.findIndex((node) => node.id === currentId);
  if (at === -1) return step === 1 ? ordered[0] : ordered.at(-1);
  return ordered[(at + step + ordered.length) % ordered.length];
}

const STEP_OF_KEY: Readonly<Record<string, 1 | -1>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

export function graphKeyStep(key: string): 1 | -1 | undefined {
  return Object.hasOwn(STEP_OF_KEY, key) ? STEP_OF_KEY[key] : undefined;
}
