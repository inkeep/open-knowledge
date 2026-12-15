import { posix } from 'node:path';

const NAMESPACED_INPUT = /^([a-z][a-z0-9-]*):/;
const STDIN_INPUT = '<stdin>';
const PACKAGE_WIDE_INPUTS = new Set(['package.json', 'tsconfig.json']);
const GLOB_SYNTAX = /[*?{}[\]!]/;
const TREE_GLOB = /^(.+)\/\*\*$/;
const SUFFIX_GLOB = /^(?:(.+)\/)?\*\*\/\*([^/]+)$/;

export type BundleReadDeclaration = {
  readonly include: readonly string[];
  readonly exclude?: readonly string[];
};

type PathTest = (path: string) => boolean;

function literal(text: string, glob: string): string {
  if (GLOB_SYNTAX.test(text))
    throw new Error(
      `${glob} is a glob this check cannot evaluate the way the planner does; write it as <dir>/**, <dir>/**/*<suffix> or an exact path`,
    );
  return text;
}

function includeTest(glob: string): PathTest {
  const tree = TREE_GLOB.exec(glob);
  if (tree !== null) {
    const dir = literal(tree[1] ?? '', glob);
    return (path) => path.startsWith(`${dir}/`);
  }
  const exact = literal(glob, glob);
  return (path) => path === exact;
}

function excludeTest(glob: string): PathTest {
  const suffixed = SUFFIX_GLOB.exec(glob);
  if (suffixed === null) return includeTest(glob);
  const dir = suffixed[1] === undefined ? null : literal(suffixed[1], glob);
  const suffix = literal(suffixed[2] ?? '', glob);
  return (path) => (dir === null || path.startsWith(`${dir}/`)) && path.endsWith(suffix);
}

export function undeclaredBundleInputs(
  inputs: readonly string[],
  declaration: BundleReadDeclaration,
  {
    packageDir,
    inputsFromPackage = false,
    inertNamespaces = [],
  }: {
    readonly packageDir: string;
    readonly inputsFromPackage?: boolean;
    readonly inertNamespaces?: readonly string[];
  },
): string[] {
  const included = declaration.include.map(includeTest);
  const excluded = (declaration.exclude ?? []).map(excludeTest);
  return inputs.filter((input) => {
    if (input === STDIN_INPUT) return false;
    const namespace = NAMESPACED_INPUT.exec(input)?.[1];
    if (namespace !== undefined) return !inertNamespaces.includes(namespace);
    const fromRoot = inputsFromPackage ? posix.join(packageDir, input) : posix.normalize(input);
    const within = posix.relative(packageDir, fromRoot);
    if (within.startsWith('../') || within.startsWith('node_modules/')) return false;
    if (PACKAGE_WIDE_INPUTS.has(within)) return false;
    const selected =
      included.some((test) => test(fromRoot)) && !excluded.some((test) => test(fromRoot));
    return !selected;
  });
}
