export const MAX_LINK_HOPS = 40;

export interface LinkStore {
  readonly linkTarget: (path: string) => string | undefined;
  readonly exists: (path: string) => boolean;
}

export type FinalSegment = 'follow' | 'nofollow';

export type LinkResolution =
  | {
      readonly kind: 'resolved';
      readonly path: string;
      readonly viaLink: boolean;
      readonly hops: number;
    }
  | { readonly kind: 'dangling'; readonly path: string; readonly hops: number }
  | { readonly kind: 'loop'; readonly hops: number }
  | { readonly kind: 'outside-project'; readonly hops: number };

const TARGET_END = Symbol('target-end');

type Pending = string | typeof TARGET_END;

function pushSegments(pending: Pending[], path: string): void {
  const parts = path.split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part !== '' && part !== '.') pending.push(part);
  }
}

export interface LinkTree<Node> {
  readonly root: Node;
  readonly proposedLink?: { readonly path: string; readonly target: string };
  readonly lookupChild: (
    parent: Node,
    name: string,
    ancestors: readonly string[],
  ) => { readonly node: Node } | { readonly target: string } | undefined;
  readonly targetExists: (node: Node | undefined, path: readonly string[]) => boolean;
}

function pathTree(store: LinkStore): LinkTree<string> {
  return {
    root: '',
    lookupChild: (parent, name) => {
      const path = parent === '' ? name : `${parent}/${name}`;
      const target = store.linkTarget(path);
      return target === undefined ? { node: path } : { target };
    },
    targetExists: (_, path) => store.exists(path.join('/')),
  };
}

export function resolveLinkPath<Node>(
  store: LinkStore | LinkTree<Node>,
  path: string,
  options: { readonly final?: FinalSegment } = {},
): LinkResolution {
  const final = options.final ?? 'follow';
  if (!('lookupChild' in store)) return walk(pathTree(store), path, final);
  let previous:
    | { parent: Node; name: string; child: ReturnType<typeof store.lookupChild> }
    | undefined;
  return walk(store, path, final, (parent, name, ancestors) => {
    if (previous !== undefined && previous.parent === parent && previous.name === name)
      return previous.child;
    const child = store.lookupChild(parent, name, ancestors);
    previous = { parent, name, child };
    return child;
  });
}

function walk<Node>(
  tree: LinkTree<Node>,
  path: string,
  final: FinalSegment,
  lookupChild = tree.lookupChild,
): LinkResolution {
  const resolved: string[] = [];
  const nodes: (Node | undefined)[] = [tree.root];
  const pending: Pending[] = [];
  pushSegments(pending, path);
  const proposal = tree.proposedLink;
  const proposedPath = proposal?.path.split('/');
  let matched = 0;
  let hops = 0;
  for (let segment = pending.pop(); segment !== undefined; segment = pending.pop()) {
    const parent = nodes[nodes.length - 1];
    if (segment === TARGET_END) {
      if (!tree.targetExists(parent, resolved)) {
        const rest = pending.reverse().filter((entry) => entry !== TARGET_END);
        return { kind: 'dangling', path: [...resolved, ...rest].join('/'), hops };
      }
      continue;
    }
    if (segment === '..') {
      if (resolved.length === 0) return { kind: 'outside-project', hops };
      resolved.pop();
      nodes.pop();
      matched = Math.min(matched, resolved.length);
      continue;
    }
    if (final === 'nofollow' && pending.length === 0) {
      resolved.push(segment);
      break;
    }
    const matches = matched === resolved.length && proposedPath?.[matched] === segment;
    const child =
      matches && matched + 1 === proposedPath.length
        ? proposal
        : parent === undefined
          ? undefined
          : lookupChild(parent, segment, resolved);
    if (child === undefined || 'node' in child) {
      resolved.push(segment);
      nodes.push(child?.node);
      if (matches) matched++;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return { kind: 'loop', hops };
    pending.push(TARGET_END);
    pushSegments(pending, child.target);
  }
  return { kind: 'resolved', path: resolved.join('/'), viaLink: hops > 0, hops };
}
