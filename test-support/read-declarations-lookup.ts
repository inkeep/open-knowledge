import childProcess from 'node:child_process';
import { type Dirent, existsSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReadDeclaration } from './read-declarations-match.ts';
import {
  READ_SCOPE_EXPORT,
  READ_SCOPE_MODULE,
  type ReadScope,
  readScopeFrom,
  scopeBoundsReadsOf,
} from './read-scopes.ts';

const runGit = childProcess.spawnSync;
const requireModule = createRequire(import.meta.url);
export const OK_ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const DECLARATION_MODULE = /\.reads\.(?:ts|mjs)$/;
export const LISTING_BUFFER_BYTES = 256 * 1024 * 1024;
const PUBLIC_TREE_OMITS = '*.private.*';
const PUBLIC_TREE_OMITTED_INFIX = PUBLIC_TREE_OMITS.slice(1, -1);
const UNWALKED_DIRECTORIES = new Set(['.git', 'node_modules']);

export type Declared = { module: string; declaration: ReadDeclaration; roots: string[] };

export type DeclaredReads = { declared: Declared | null; scopes: ReadScope[] };

type DirectoryListings = Map<string, Dirent[]>;

function isGlobList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((glob) => typeof glob === 'string');
}

export function display(path: string): string {
  const within = relative(OK_ROOT, path);
  return within.startsWith('..') || isAbsolute(within) ? path : within.split(sep).join('/');
}

function listingOf(dir: string, listings?: DirectoryListings): Dirent[] {
  const listed = listings?.get(dir);
  if (listed !== undefined) return listed;
  const entries = readdirSync(dir, { withFileTypes: true });
  listings?.set(dir, entries);
  return entries;
}

function entriesOf(dir: string, listings?: DirectoryListings): Dirent[] {
  try {
    return listingOf(dir, listings);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

function holdsOnDiskAFileThePublicTreeOmits(): boolean {
  const pending = [OK_ROOT];
  for (const dir of pending) {
    for (const entry of entriesOf(dir)) {
      if (entry.isFile() && matchesGlob(entry.name, PUBLIC_TREE_OMITS)) return true;
      if (entry.isDirectory() && !UNWALKED_DIRECTORIES.has(entry.name)) {
        pending.push(join(dir, entry.name));
      }
    }
  }
  return false;
}

let publicTreeOmitsAPath: boolean | null = null;

function holdsAPathThePublicTreeOmits(): boolean {
  publicTreeOmitsAPath ??= listsAPathThePublicTreeOmits();
  return publicTreeOmitsAPath;
}

function listsAPathThePublicTreeOmits(): boolean {
  const listed = runGit('git', ['ls-files', '-z', '--', PUBLIC_TREE_OMITS], {
    cwd: OK_ROOT,
    encoding: 'utf8',
    maxBuffer: LISTING_BUFFER_BYTES,
  });
  if (listed.error === undefined && listed.status === 0) return listed.stdout !== '';
  return holdsOnDiskAFileThePublicTreeOmits();
}

function declarationCandidatesAmong(testName: string, siblings: readonly string[]): string[] {
  return siblings
    .filter(
      (entry) =>
        DECLARATION_MODULE.test(entry) &&
        testName.startsWith(`${entry.replace(DECLARATION_MODULE, '')}.`),
    )
    .sort();
}

function declarationCandidatesFor(
  testPath: string,
  listings?: DirectoryListings,
  inAPrivateTree = holdsAPathThePublicTreeOmits,
): string[] {
  const candidates = declarationCandidatesAmong(
    basename(testPath),
    listingOf(dirname(testPath), listings).map((entry) => entry.name),
  );
  if (candidates.length === 0 || !inAPrivateTree()) return [];
  return candidates;
}

async function declarationFor(testPath: string): Promise<Declared | null> {
  const dir = dirname(testPath);
  for (const name of declarationCandidatesFor(testPath)) {
    const module = join(dir, name);
    const loaded = (await import(module)) as {
      ROUND_READS?: { test?: unknown; include?: unknown; exclude?: unknown; roots?: unknown };
    };
    const declared = loaded.ROUND_READS;
    if (typeof declared?.test !== 'string' || resolve(dir, declared.test) !== testPath) continue;
    const { include = [], exclude = [], roots = [] } = declared;
    if (!isGlobList(include) || !isGlobList(exclude) || !isGlobList(roots)) {
      throw new Error(
        `The read declaration ${display(module)} names ${display(testPath)} but its include, exclude or roots is not a list of globs.`,
      );
    }
    return { module, declaration: { include, exclude }, roots };
  }
  return null;
}

function scopeModulesFor(testPath: string, listings?: DirectoryListings): string[] {
  const modules: string[] = [];
  let dir = dirname(testPath);
  for (;;) {
    for (const entry of entriesOf(dir, listings)) {
      if (entry.isFile() && READ_SCOPE_MODULE.test(entry.name)) modules.push(join(dir, entry.name));
    }
    const parent = dirname(dir);
    if (existsSync(join(dir, 'package.json')) || parent === dir) return modules.sort();
    dir = parent;
  }
}

function boundingScope(
  module: string,
  loaded: Record<string, unknown>,
  testPath: string,
): ReadScope | null {
  const scope = readScopeFrom(display(module), loaded[READ_SCOPE_EXPORT]);
  if (typeof scope === 'string') {
    throw new Error(
      `The read scope ${display(module)} ${scope}, so the files ${display(testPath)} reads cannot be checked against it.`,
    );
  }
  return scopeBoundsReadsOf(scope, display(testPath)) ? scope : null;
}

async function scopesFor(testPath: string): Promise<ReadScope[]> {
  const modules = scopeModulesFor(testPath);
  if (modules.length === 0 || !holdsAPathThePublicTreeOmits()) return [];
  const scopes: ReadScope[] = [];
  for (const module of modules) {
    const scope = boundingScope(
      module,
      (await import(module)) as Record<string, unknown>,
      testPath,
    );
    if (scope !== null) scopes.push(scope);
  }
  return scopes;
}

export async function declaredReadsOf(testPath: string): Promise<DeclaredReads | null> {
  const declared = await declarationFor(testPath);
  const scopes = await scopesFor(testPath);
  return declared === null && scopes.length === 0 ? null : { declared, scopes };
}

function declaresVia(declared: unknown): boolean {
  return (
    typeof declared === 'object' &&
    declared !== null &&
    'via' in declared &&
    Array.isArray(declared.via) &&
    declared.via.length > 0
  );
}

function scopeModuleThatMayPlace(module: string): Record<string, unknown> | null {
  const loaded = requireModule(module) as Record<string, unknown>;
  return declaresVia(loaded[READ_SCOPE_EXPORT]) ? null : loaded;
}

function readScopesThatMayPlace(
  root: string,
  files: readonly string[],
  inAPrivateTree: () => boolean,
): ReadScope[] {
  const modules = files.filter((file) => READ_SCOPE_MODULE.test(basename(file)));
  if (modules.length === 0 || !inAPrivateTree()) return [];
  return modules.flatMap((file) => {
    const module = join(root, file);
    const loaded = scopeModuleThatMayPlace(module);
    if (loaded === null) return [];
    const scope = readScopeFrom(display(module), loaded[READ_SCOPE_EXPORT]);
    if (typeof scope === 'string') {
      throw new Error(
        `The read scope ${display(module)} ${scope}, so the tests it covers cannot be placed in a worker of their own.`,
      );
    }
    return [scope];
  });
}

function mayBeCheckedForReads(
  testPath: string,
  listings: DirectoryListings,
  inAPrivateTree: () => boolean,
): boolean {
  const named = declarationCandidatesFor(testPath, listings, inAPrivateTree).length > 0;
  const modules = scopeModulesFor(testPath, listings);
  if (modules.length === 0 || !inAPrivateTree()) return named;
  const bounded = modules.filter((module) => {
    const loaded = scopeModuleThatMayPlace(module);
    return loaded !== null && boundingScope(module, loaded, testPath) !== null;
  });
  return named || bounded.length > 0;
}

export function testsTheReadCheckMayCheck(
  root: string,
  files: readonly string[],
  tests: readonly string[],
  integration: readonly string[],
): { named: string[]; scopeGlobs: string[] } {
  let privateTree: boolean | null = null;
  const inAPrivateTree = () => {
    privateTree ??=
      files.some(
        (file) =>
          file.includes(PUBLIC_TREE_OMITTED_INFIX) &&
          matchesGlob(basename(file), PUBLIC_TREE_OMITS),
      ) ||
      readdirSync(join(OK_ROOT, 'test-support')).some(
        (name) => name.includes(PUBLIC_TREE_OMITTED_INFIX) && matchesGlob(name, PUBLIC_TREE_OMITS),
      ) ||
      holdsAPathThePublicTreeOmits();
    return privateTree;
  };
  const declarationsByDir = new Map<string, string[]>();
  for (const file of files) {
    if (!DECLARATION_MODULE.test(file)) continue;
    const dir = dirname(file);
    declarationsByDir.set(dir, [...(declarationsByDir.get(dir) ?? []), basename(file)]);
  }
  const named = tests.filter((test) => {
    const siblings = declarationsByDir.get(dirname(test));
    return (
      siblings !== undefined && declarationCandidatesAmong(basename(test), siblings).length > 0
    );
  });
  const scopes = readScopesThatMayPlace(root, files, inAPrivateTree);
  const listings: DirectoryListings = new Map();
  return {
    named: [
      ...(named.length > 0 && inAPrivateTree()
        ? named.filter(
            (test) => !scopes.some((scope) => scopeBoundsReadsOf(scope, display(join(root, test)))),
          )
        : []),
      ...integration.filter((file) =>
        mayBeCheckedForReads(join(root, file), listings, inAPrivateTree),
      ),
    ],
    scopeGlobs: scopes.flatMap((scope) => {
      const dir = relative(root, join(OK_ROOT, scope.dir)).split(sep).join('/');
      return scope.tests.map((glob) => (dir === '' ? glob : `${dir}/${glob}`));
    }),
  };
}
