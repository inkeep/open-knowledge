import { declares, type ReadDeclaration } from './read-declarations-match.ts';
import { isUncachedTestFile } from './uncached-tier.ts';

export const READ_SCOPE_EXPORT = 'READ_SCOPE';
export const READ_SCOPE_MODULE = /\.read-scope\.(?:ts|mjs)$/;
const READ_SCOPE_KEYS = ['within', 'tests', 'except', 'reads', 'include', 'exclude', 'via'];

export type ReadScope = {
  readonly module: string;
  readonly dir: string;
  readonly within: string;
  readonly tests: readonly string[];
  readonly except: readonly string[];
  readonly reads: string;
  readonly via: readonly string[];
  readonly declaration: ReadDeclaration;
};

function isGlobList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((glob) => typeof glob === 'string' && glob !== '');
}

function isTreeDirectory(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    !value.startsWith('/') &&
    value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

export function readScopeFrom(module: string, declared: unknown): ReadScope | string {
  if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) {
    return `exports no \`${READ_SCOPE_EXPORT}\` object`;
  }
  const fields = declared as Record<string, unknown>;
  const unknown = Object.keys(fields).filter((key) => !READ_SCOPE_KEYS.includes(key));
  if (unknown.length > 0) {
    return `declares ${unknown.map((key) => `\`${key}\``).join(', ')}, which \`${READ_SCOPE_EXPORT}\` does not take (it takes ${READ_SCOPE_KEYS.map((key) => `\`${key}\``).join(', ')})`;
  }
  const { within, tests, except = [], reads, include, exclude = [], via = [] } = fields;
  if (!isTreeDirectory(within)) {
    return 'names no `within` directory relative to the OpenKnowledge root';
  }
  if (!isGlobList(tests) || tests.length === 0) return 'declares no `tests` glob';
  if (!isGlobList(except)) return 'declares `except` as something other than a list of globs';
  if (typeof reads !== 'string' || reads.trim() === '') {
    return 'says nothing in `reads` about what the tests it covers read';
  }
  if (include === undefined) return 'declares no `include` list';
  if (!isGlobList(include)) return 'declares `include` as something other than a list of globs';
  if (!isGlobList(exclude)) return 'declares `exclude` as something other than a list of globs';
  if (!isGlobList(via) || ('via' in fields && via.length === 0)) {
    return 'declares `via` as something other than a non-empty list of module paths';
  }
  if (via.some((path) => !isTreeDirectory(path) || /[*?{}[\]!]/.test(path))) {
    return 'names a `via` module that is not an exact path relative to the OpenKnowledge root';
  }
  const outside = [...include, ...exclude, ...via].find((glob) => !glob.startsWith(`${within}/`));
  if (outside !== undefined) {
    return `declares the glob ${JSON.stringify(outside)}, which is outside ${within}, the directory whose reads it bounds`;
  }
  if (!module.startsWith(`${within}/`)) {
    return `lies outside ${within}, the directory whose reads it bounds, where the tests of that package do not load it`;
  }
  return {
    module,
    dir: module.slice(0, module.lastIndexOf('/')),
    within,
    tests,
    except,
    reads,
    via,
    declaration: { include, exclude },
  };
}

function matchesTest(scope: ReadScope, testPath: string): boolean {
  const prefix = `${scope.dir}/`;
  if (isUncachedTestFile(testPath) || !testPath.startsWith(prefix)) return false;
  return declares({ include: scope.tests, exclude: scope.except }, testPath.slice(prefix.length));
}

export function scopeCovers(
  scope: ReadScope,
  testPath: string,
  modules: readonly string[],
): boolean {
  return (
    matchesTest(scope, testPath) &&
    (scope.via.length === 0 || scope.via.some((module) => modules.includes(module)))
  );
}

export function scopeBoundsReadsOf(scope: ReadScope, testPath: string): boolean {
  return scope.via.length === 0 && matchesTest(scope, testPath);
}

export function scopeBounds(scope: ReadScope, path: string): boolean {
  return scope.via.length === 0 && path.startsWith(`${scope.within}/`);
}

export function scopeDeclares(scope: ReadScope, path: string): boolean {
  return declares(scope.declaration, path);
}
