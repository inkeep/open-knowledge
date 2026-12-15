export type ReadDeclaration = {
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
};

const GLOB_PATTERNS = new Map<string, RegExp>();
const GLOB_VARIANTS = new Map<string, readonly string[] | null>();

type PreparedGlobs = {
  readonly paths: ReadonlySet<string>;
  readonly patterns: readonly string[];
};

const PREPARED_GLOBS = new WeakMap<readonly string[], PreparedGlobs | null>();

function segmentPattern(segment: string): string {
  let pattern = '';
  for (const character of segment) {
    if (character === '*') pattern += '[^/]*';
    else if (character === '?') pattern += '[^/]';
    else pattern += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return pattern;
}

function globMatches(glob: string, path: string): boolean {
  let pattern = GLOB_PATTERNS.get(glob);
  if (pattern === undefined) {
    const segments = glob.split('/');
    let source = '^';
    for (const [index, segment] of segments.entries()) {
      const last = index === segments.length - 1;
      if (segment === '**') source += last ? '.*' : '(?:[^/]+/)*';
      else source += segmentPattern(segment) + (last ? '' : '/');
    }
    pattern = new RegExp(`${source}$`);
    GLOB_PATTERNS.set(glob, pattern);
  }
  return pattern.test(path);
}

function expandBraces(glob: string): string[] | null {
  const open = glob.indexOf('{');
  if (open === -1) return [glob];
  const close = glob.indexOf('}', open);
  if (close === -1) return null;
  const body = glob.slice(open + 1, close);
  if (body.includes('{')) return null;
  const rest = expandBraces(glob.slice(close + 1));
  if (rest === null) return null;
  return body
    .split(',')
    .flatMap((option) => rest.map((tail) => glob.slice(0, open) + option + tail));
}

function globVariants(glob: string): readonly string[] | null {
  let variants = GLOB_VARIANTS.get(glob);
  if (variants === undefined) {
    variants = expandBraces(glob);
    GLOB_VARIANTS.set(glob, variants);
  }
  return variants;
}

function prepareGlobs(globs: readonly string[]): PreparedGlobs | null {
  const paths = new Set<string>();
  const patterns: string[] = [];
  for (const glob of globs) {
    const variants = globVariants(glob);
    if (variants === null) return null;
    for (const variant of variants) {
      if (variant.includes('*') || variant.includes('?')) patterns.push(variant);
      else paths.add(variant);
    }
  }
  return { paths, patterns };
}

function unexpandableGlob(glob: string): Error {
  return new Error(
    `The read declaration glob ${JSON.stringify(glob)} has a nested or unterminated brace alternation.`,
  );
}

function matchesAny(globs: readonly string[], path: string): boolean {
  let prepared = PREPARED_GLOBS.get(globs);
  if (prepared === undefined && Object.isFrozen(globs)) {
    prepared = prepareGlobs(globs);
    PREPARED_GLOBS.set(globs, prepared);
  }
  if (prepared !== undefined && prepared !== null) {
    return prepared.paths.has(path) || prepared.patterns.some((glob) => globMatches(glob, path));
  }
  return globs.some((glob) => {
    const variants = globVariants(glob);
    if (variants === null) throw unexpandableGlob(glob);
    return variants.some((variant) => globMatches(variant, path));
  });
}

export function matchingPaths(glob: string, listed: ReadonlySet<string>): string[] {
  const prepared = prepareGlobs([glob]);
  if (prepared === null) throw unexpandableGlob(glob);
  const matched = [...prepared.paths].filter((path) => listed.has(path));
  if (prepared.patterns.length === 0) return matched;
  for (const path of listed) {
    if (
      !prepared.paths.has(path) &&
      prepared.patterns.some((pattern) => globMatches(pattern, path))
    )
      matched.push(path);
  }
  return matched;
}

export function withDerivedReads(
  declaration: ReadDeclaration,
  derived: readonly string[],
): ReadDeclaration {
  return {
    ...declaration,
    include: Object.freeze([...new Set([...declaration.include, ...derived])]),
  };
}

export function declares(declaration: ReadDeclaration, path: string): boolean {
  return matchesAny(declaration.include, path) && !matchesAny(declaration.exclude ?? [], path);
}
