import { beforeAll, describe, expect, test } from 'vitest';
import {
  describeSite,
  known,
  literalsOf,
  newBrain,
  type Scan,
  scanRepository,
} from './api-caller-scan.test-helper.ts';
import { FOREIGN_API_ORIGINS, SCAN_ROOTS } from './api-callers.reads.ts';
import {
  compareApiLiterals,
  extractDocsApiPaths,
  foreignApiEntries,
  pathNamesEntry,
} from './api-literals.test-helper.ts';

const RETIRED_FILE_LINKS = 'retired Cloud file links: /api/asset';

describe('G1: every own-origin /api caller names a registered path', () => {
  let scan: Scan;

  beforeAll(() => {
    scan = scanRepository();
  }, 180_000);

  test('no own-origin call site names a path outside the protocol and test-hook routes', () => {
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
            'JSON routes belong under /v1. Bind computed route names to same-file string literal unions.',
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

  test('every governed source root is scanned', () => {
    expect([...scan.scannedSources.keys()]).toEqual(SCAN_ROOTS);
    for (const files of scan.scannedSources.values()) expect(files.length).toBeGreaterThan(0);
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
