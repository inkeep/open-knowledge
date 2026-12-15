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

function segments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '' && segment !== '.');
}

export function resolveLinkPath(
  store: LinkStore,
  path: string,
  options: { readonly final?: FinalSegment } = {},
): LinkResolution {
  const final = options.final ?? 'follow';
  const resolved: string[] = [];
  const pending: Pending[] = segments(path);
  let hops = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === TARGET_END) {
      if (!store.exists(resolved.join('/'))) {
        const rest = pending.filter((entry): entry is string => entry !== TARGET_END);
        return { kind: 'dangling', path: [...resolved, ...rest].join('/'), hops };
      }
      continue;
    }
    if (segment === '..') {
      if (resolved.length === 0) return { kind: 'outside-project', hops };
      resolved.pop();
      continue;
    }
    const candidate = [...resolved, segment].join('/');
    const isFinal = !pending.some((entry) => entry !== TARGET_END);
    const target = isFinal && final === 'nofollow' ? undefined : store.linkTarget(candidate);
    if (target === undefined) {
      resolved.push(segment);
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return { kind: 'loop', hops };
    pending.unshift(...segments(target), TARGET_END);
  }
  return { kind: 'resolved', path: resolved.join('/'), viaLink: hops > 0, hops };
}
