import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Project } from 'ts-morph';
import { beforeAll, describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';
import {
  CLOUD_RUNTIME_API_MODULES,
  DOCS_ROOT,
  FOREIGN_API_ORIGINS,
  LOCAL_CALLER_FLOORS,
  SCAN_ROOTS,
} from './api-callers.reads.ts';
import {
  type ApiCallerComparison,
  type ApiLiteral,
  compareApiLiterals,
  countApiLiteralSites,
  extractApiLiterals,
  extractDocsApiPaths,
  foreignApiEntries,
  pathNamesEntry,
} from './api-literals.test-helper.ts';
import { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
import { API_EXCEPTIONS, readPendingMigration } from './http/api-exceptions.test-helper.ts';

const OK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function repoPath(path: string): string {
  return relative(OK_ROOT, path).split(sep).join('/');
}

const TABLE_MODULE = repoPath(fileURLToPath(new URL('./api-callers.reads.ts', import.meta.url)));

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const DOCS_EXTENSIONS = ['.md', '.mdx'];

function walk(root: string, accept: (path: string) => boolean): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (accept(path)) files.push(repoPath(path));
    }
  };
  visit(join(OK_ROOT, root));
  return files.sort();
}

function isScannedSource(path: string): boolean {
  return (
    SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension)) &&
    !path.endsWith('.d.ts') &&
    !isTestOnlySourceFile(path) &&
    !path.split('/').some((segment) => segment === 'tests' || segment === 'locales')
  );
}

function newBrain(): Project {
  return new Project({
    useInMemoryFileSystem: true,
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    compilerOptions: { noLib: true, allowJs: false, jsx: 4 },
  });
}

function literalsOf(project: Project, file: string, text: string): readonly ApiLiteral[] {
  return extractApiLiterals(project.createSourceFile(file, text, { overwrite: true }), file);
}

const known = [
  ...API_EXCEPTIONS.map(({ path }) => path),
  ...readPendingMigration().paths,
  ...RETIRING_BRAIN_ROUTES.map(({ path }) => path),
];

function describeSite({ file, line, text }: { file: string; line: number; text: string }): string {
  return `${file}:${line}  ${text.length > 90 ? `${text.slice(0, 87)}...` : text}`;
}

interface Scan {
  readonly byRoot: ReadonlyMap<string, ApiCallerComparison>;
  readonly notOwnLiteralCounts: ReadonlyMap<string, number>;
}

function scanRepository(): Scan {
  const project = newBrain();
  const byRoot = new Map<string, ApiCallerComparison>();
  const notOwnLiteralCounts = new Map<string, number>();
  for (const root of SCAN_ROOTS) {
    const literals: ApiLiteral[] = [];
    for (const file of walk(root, isScannedSource)) {
      if (file === TABLE_MODULE) continue;
      const text = readFileSync(join(OK_ROOT, file), 'utf-8');
      if (!text.includes('/api')) continue;
      const sourceFile = project.createSourceFile(file, text, { overwrite: true });
      if (Object.hasOwn(CLOUD_RUNTIME_API_MODULES, file)) {
        notOwnLiteralCounts.set(file, countApiLiteralSites(sourceFile));
        continue;
      }
      literals.push(...extractApiLiterals(sourceFile, file));
    }
    byRoot.set(root, compareApiLiterals(literals, known, FOREIGN_API_ORIGINS));
  }
  const docs = walk(DOCS_ROOT, (path) =>
    DOCS_EXTENSIONS.some((extension) => path.endsWith(extension)),
  ).flatMap((file) => extractDocsApiPaths(file, readFileSync(join(OK_ROOT, file), 'utf-8')));
  byRoot.set(DOCS_ROOT, compareApiLiterals(docs, known, FOREIGN_API_ORIGINS));
  return { byRoot, notOwnLiteralCounts };
}

const RETIRED_FILE_LINKS = 'retired Cloud file links: /api/asset';

describe('G1: every own-origin /api caller names a registered path', () => {
  let scan: Scan;

  beforeAll(() => {
    scan = scanRepository();
  }, 180_000);

  test('no own-origin call site names a path outside the exception set, the pending list and the retiring brain routes', () => {
    const comparisons = [...scan.byRoot.values()];
    const unnamed = comparisons.flatMap(({ unnamed }) => unnamed);
    const unresolvable = comparisons.flatMap(({ unresolvable }) => unresolvable);
    const lines = [
      ...unnamed.map(
        ({ site, path, prefixOnly }) =>
          `  ${describeSite(site)}  ->  ${path}${prefixOnly ? ' (as a prefix)' : ''}`,
      ),
      ...unresolvable.map(
        (site) => `  ${describeSite(site)}  ->  a computed route name the scanner cannot resolve`,
      ),
    ];
    const report =
      lines.length === 0
        ? ''
        : [
            `G1: ${lines.length} own-origin call site(s) name no registered /api path`,
            ...lines,
            'Name a path in packages/server/src/http/api-pending-migration.txt or API_EXCEPTIONS, or bind a computed route name to a same-file string literal union.',
            'A route deleted in this change needs every caller migrated in this change (D4).',
          ].join('\n');
    expect(report).toBe('');
  });

  test('every FOREIGN_API_ORIGINS entry is still called, so the table cannot go stale', () => {
    const hits = new Set(
      [...scan.byRoot.values()].flatMap(({ foreignHits }) => [...foreignHits.keys()]),
    );
    const stale = foreignApiEntries(FOREIGN_API_ORIGINS)
      .filter(({ key }) => !hits.has(key))
      .map(({ key }) => key);
    expect(stale).toEqual([]);
  });

  test('the link builder names the retired file route at one site, the constant it matches stored links against', () => {
    expect(scan.byRoot.get('packages/core/src')?.foreignHits.get(RETIRED_FILE_LINKS)).toBe(1);
  });

  test('no FOREIGN_API_ORIGINS entry can mask a local route', () => {
    const masking = foreignApiEntries(FOREIGN_API_ORIGINS).flatMap(({ key, path }) =>
      known
        .filter(
          (local) =>
            pathNamesEntry(local, false, path) ||
            pathNamesEntry(path.replace(/\/\*$/, ''), path.endsWith('/*'), local),
        )
        .map((local) => `${key} matches the local path ${local}`),
    );
    expect(masking).toEqual([]);
  });

  test('every CLOUD_RUNTIME_API_MODULES entry exists and still holds an /api literal', () => {
    const stale = Object.keys(CLOUD_RUNTIME_API_MODULES).filter(
      (file) => !existsSync(join(OK_ROOT, file)) || (scan.notOwnLiteralCounts.get(file) ?? 0) === 0,
    );
    expect(stale).toEqual([]);
  });

  test('each scanned root still yields its floor of named own-origin callers', () => {
    const measured = Object.fromEntries(
      [...scan.byRoot.entries()].map(([root, { ownHits }]) => [root, ownHits]),
    );
    const below = Object.entries(LOCAL_CALLER_FLOORS)
      .filter(([root, floor]) => (measured[root] ?? 0) < floor)
      .map(
        ([root, floor]) =>
          `${root}: ${measured[root] ?? 0} named own-origin path(s), floor ${floor}. A scanner that stops seeing callers passes vacuously; lower the floor in api-callers.reads.ts only when this change migrated those callers.`,
      );
    expect(below).toEqual([]);
  });
});

const FIXTURE_KNOWN = [
  '/api/local-op/sample-mutation',
  '/api/audit',
  '/api/pages',
  '/api/sync/conflict-content',
  '/api/tags/:name',
  '/api/upload',
];

const FIXTURE_FOREIGN = {
  'hosted intake': { reason: 'a planted foreign origin', paths: ['/api/feedback'] },
};

describe('the /api literal reducer', () => {
  const project = newBrain();
  const reduce = (text: string) => literalsOf(project, 'packages/app/src/planted.ts', text);
  const compare = (text: string) =>
    compareApiLiterals(reduce(text), FIXTURE_KNOWN, FIXTURE_FOREIGN);

  test('a caller of a deleted route is a finding (the PRD-9469 class)', () => {
    const { unnamed } = compare(
      `export const url = (param: string) => \`/api/comment-counts?docNames=\${param}\`;`,
    );
    expect(unnamed.map(({ path }) => path)).toEqual(['/api/comment-counts']);
  });

  test('an unresolvable computed route name is a finding, never a pass', () => {
    const { unresolvable, unnamed } = compare(
      `export function call(name: string) { return fetch(\`/api/\${name}\`); }`,
    );
    expect(unresolvable.map(({ line }) => line)).toEqual([1]);
    expect(unnamed).toEqual([]);
  });

  test('a registration literal outside every route group is a finding', () => {
    const { unnamed } = compare(
      "export const routes = { '/api/new-thing': async () => {}, '/api/pages': async () => {} };",
    );
    expect(unnamed.map(({ path }) => path)).toEqual(['/api/new-thing']);
  });

  test('a hole bound to a same-file literal union expands to each member', () => {
    const literals = reduce(
      [
        "type Route = 'rename-path' | 'delete-path';",
        `export const post = (route: Route) => \`/api/\${route}\`;`,
        "const fixed = 'audit' as const;",
        `export const audit = \`/api/\${fixed}\`;`,
      ].join('\n'),
    );
    expect(
      literals.flatMap((literal) => (literal.kind === 'own-origin' ? literal.paths : [])),
    ).toEqual(['/api/rename-path', '/api/delete-path', '/api/audit']);
  });

  test('origin is read from the host text', () => {
    const literals = reduce(
      [
        `export const a = (base: string) => \`\${base}/api/pages\`;`,
        `export const b = (port: number) => \`http://127.0.0.1:\${port}/api/pages\`;`,
        "export const c = 'http://localhost/api/upload';",
        "export const d = 'https://openknowledge.ai/api/subscribe';",
        `export const e = (host: string) => \`https://\${host}/api/v3\`;`,
        "export const f = 'GET /api/pages is a sentence, not a call';",
      ].join('\n'),
    );
    expect(
      literals.map((literal) =>
        literal.kind === 'own-origin'
          ? literal.paths.join(',')
          : literal.kind === 'foreign-origin'
            ? `foreign ${literal.host}`
            : 'unresolvable',
      ),
    ).toEqual([
      '/api/pages',
      '/api/pages',
      '/api/upload',
      'foreign openknowledge.ai',
      'foreign <hole>',
    ]);
  });

  test('query suffixes are cut, whole-segment holes are parameters, prefixes must prefix', () => {
    const literals = reduce(
      [
        `export const a = (q: string) => \`/api/audit\${q}\`;`,
        `export const b = (name: string) => \`/api/tags/\${encodeURIComponent(name)}\`;`,
        "export const c = '/api/local-op/';",
        "export const d = '/api/';",
        "export const e = '/api';",
        "export const f = '/api/nowhere/';",
      ].join('\n'),
    );
    expect(
      literals.map((literal) =>
        literal.kind === 'own-origin' ? `${literal.paths.join(',')} ${literal.prefixOnly}` : '',
      ),
    ).toEqual([
      '/api/audit false',
      '/api/tags/:param false',
      '/api/local-op true',
      '/api/nowhere true',
    ]);
    const { unnamed, ownHits } = compareApiLiterals(literals, FIXTURE_KNOWN, FIXTURE_FOREIGN);
    expect(unnamed.map(({ path }) => path)).toEqual(['/api/nowhere']);
    expect(ownHits).toBe(3);
  });

  test('literals in type position are not callers', () => {
    expect(
      reduce(`type ApiPath = \`/api/\${string}\`;\ntype Known = '/api/nowhere';\nexport {};`),
    ).toEqual([]);
  });

  test('a bare path in the foreign-origin table is a foreign hit, not a finding', () => {
    const { unnamed, foreignHits } = compare(
      "export const u = new URL('/api/feedback', 'https://openknowledge.ai');",
    );
    expect(unnamed).toEqual([]);
    expect([...foreignHits.keys()]).toEqual(['hosted intake: /api/feedback']);
  });

  test('the retired file route is excused only in the files that recognise or document it', () => {
    const planted = "export const read = (path: string) => fetch('/api/asset?path=' + path);";
    const elsewhere = compareApiLiterals(
      literalsOf(project, 'packages/app/src/planted.ts', planted),
      known,
      FOREIGN_API_ORIGINS,
    );
    expect(elsewhere.unnamed.map(({ site, path }) => `${site.file} ${path}`)).toEqual([
      'packages/app/src/planted.ts /api/asset',
    ]);
    const matcher = "const RETIRED_ASSET_QUERY_ROUTE = '/api/asset';";
    const linkBuilderSites = (source: string) =>
      compareApiLiterals(
        literalsOf(project, 'packages/core/src/utils/asset-href.ts', source),
        known,
        FOREIGN_API_ORIGINS,
      ).foreignHits.get(RETIRED_FILE_LINKS);
    expect(linkBuilderSites(matcher)).toBe(1);
    expect(linkBuilderSites(`${matcher}\n${planted}`)).toBe(2);
    const docsLine = 'Read files from `GET /api/asset?path=<path>` instead.';
    const otherPage = compareApiLiterals(
      extractDocsApiPaths('docs/content/reference/planted.mdx', docsLine),
      known,
      FOREIGN_API_ORIGINS,
    );
    expect(otherPage.unnamed.map(({ path }) => path)).toEqual(['/api/asset']);
    const retirementPage = compareApiLiterals(
      extractDocsApiPaths('docs/content/reference/local-host-upgrade.mdx', docsLine),
      known,
      FOREIGN_API_ORIGINS,
    );
    expect(retirementPage.unnamed).toEqual([]);
  });

  test('docs tokens: placeholders become parameters and hosted paths are skipped', () => {
    const literals = extractDocsApiPaths(
      'docs/content/planted.mdx',
      [
        'Call `GET /api/sync/conflict-content?file=<path>` first.',
        'Then `GET /api/tags/{name}` and `POST /api/comment-counts`.',
        'Feedback goes to `openknowledge.ai/api/feedback`; `/api` alone names nothing.',
        'A placeholder route name such as `POST /api/<route>` names no path.',
      ].join('\n'),
    );
    expect(literals.map((literal) => (literal.kind === 'own-origin' ? literal.paths : []))).toEqual(
      [['/api/sync/conflict-content'], ['/api/tags/:param'], ['/api/comment-counts'], []],
    );
    const { unnamed, unresolvable } = compareApiLiterals(literals, FIXTURE_KNOWN, FIXTURE_FOREIGN);
    expect(unnamed.map(({ site, path }) => `${site.line} ${path}`)).toEqual([
      '2 /api/comment-counts',
    ]);
    expect(unresolvable.map(({ line, text }) => `${line} ${text}`)).toEqual(['4 /api/<route>']);
  });
});
