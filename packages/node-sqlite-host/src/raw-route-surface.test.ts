import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RETIRING_BRAIN_ROUTES } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { isTestOnlySourceFile } from '../../../test-support/test-only-source-file.mjs';
import {
  API_EXCEPTIONS,
  type ApiException,
  exceptionSetProblems,
  parsePendingMigration,
  readPendingMigration,
  readPendingMigrationFloor,
} from '../../server/src/http/api-exceptions.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import {
  PENDING_FILE,
  REGISTRATION_ROOTS,
  SKIPPED_DIRECTORIES,
  SOURCE_EXTENSIONS,
} from './raw-route-surface.reads.ts';
import { UNMATCHED_API_TITLE } from './unmatched-api.ts';

const OK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SOURCE_FILE = new RegExp(`\\.(?:${SOURCE_EXTENSIONS.join('|')})$`);
const PROBE_DEADLINE_MS = 10_000;
const PROBE_CONCURRENCY = 8;
const API_PROBE_METHOD = 'PROPFIND';
const PARAM = 'g2-param';
const CHILD = 'g2-child';

type HttpAnswer = 'route' | 'unmatched-api' | 'no-route';
type UpgradeAnswer = 'upgraded' | 'answered' | 'dropped';

interface Candidate {
  readonly path: string;
  readonly prefix: boolean;
}

interface MeasuredSurfaces {
  readonly default: readonly string[];
  readonly test: readonly string[];
}

interface Classification {
  readonly exceptions: readonly ApiException[];
  readonly retiring: readonly string[];
  readonly pending: readonly string[];
}

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIPPED_DIRECTORIES.includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (
        SOURCE_FILE.test(entry.name) &&
        !entry.name.endsWith('.d.ts') &&
        !isTestOnlySourceFile(entry.name)
      )
        files.push(path);
    }
  };
  visit(join(OK_ROOT, root));
  return files;
}

const QUOTED_ROOT_PATH = /['"`](\/[A-Za-z0-9_.~:@/-]*)(\$\{)?/g;

function candidate(raw: string, hole: boolean): Candidate | undefined {
  if (raw === '/' || raw.startsWith('//') || raw === '/v1' || raw.startsWith('/v1/')) return;
  const trailing = raw.endsWith('/');
  const path = trailing ? raw.replace(/\/+$/, '') : raw;
  if (path === '') return;
  if (path.endsWith('/*')) return { path: path.slice(0, -2), prefix: true };
  return { path, prefix: trailing || hole };
}

function registrationCandidates(): Candidate[] {
  return REGISTRATION_ROOTS.flatMap(sourceFiles).flatMap((file) =>
    [...readFileSync(file, 'utf-8').matchAll(QUOTED_ROOT_PATH)].flatMap((match) => {
      const found = candidate(match[1] ?? '', match[2] !== undefined);
      return found === undefined ? [] : [found];
    }),
  );
}

function listedCandidates(classification: Classification): Candidate[] {
  return [
    ...classification.exceptions.map(({ path }) => path),
    ...classification.retiring,
    ...classification.pending,
  ].flatMap((path) => {
    const found = candidate(path, false);
    return found === undefined ? [] : [found];
  });
}

function concrete(template: string): string {
  return template
    .split('/')
    .map((segment) => (segment.startsWith(':') ? PARAM : segment))
    .join('/');
}

async function httpAnswer(base: string, path: string): Promise<HttpAnswer> {
  const response = await fetch(new URL(path, base), {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: path.startsWith('/api/') ? API_PROBE_METHOD : 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(PROBE_DEADLINE_MS),
  });
  if (response.status !== 404) {
    await response.body?.cancel();
    return 'route';
  }
  const text = await response.text();
  if (text === '') return 'no-route';
  let problem: { readonly type?: unknown; readonly title?: unknown } = {};
  try {
    problem = JSON.parse(text);
  } catch {
    return 'route';
  }
  if (problem.type === 'urn:openknowledge:error:not-found' && problem.title === UNMATCHED_API_TITLE)
    return 'unmatched-api';
  return 'route';
}

function upgradeAnswer(port: number, path: string): Promise<UpgradeAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let head = '';
    let settled = false;
    const settle = (answer: UpgradeAnswer | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      if (answer instanceof Error) reject(answer);
      else resolve(answer);
    };
    const deadline = setTimeout(
      () =>
        settle(
          new Error(`an upgrade to ${path} got neither an answer nor a close within the deadline`),
        ),
      PROBE_DEADLINE_MS,
    );
    socket.on('error', () => undefined);
    socket.once('connect', () =>
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          '',
          '',
        ].join('\r\n'),
      ),
    );
    socket.on('data', (chunk: Buffer) => {
      head += chunk.toString('latin1');
      if (head.includes('\r\n')) settle(head.startsWith('HTTP/1.1 101') ? 'upgraded' : 'answered');
    });
    socket.once('close', () => settle(head === '' ? 'dropped' : 'answered'));
  });
}

async function inBatches<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += PROBE_CONCURRENCY)
    await Promise.all(items.slice(start, start + PROBE_CONCURRENCY).map(work));
}

async function measure(
  host: LocalFolderHost,
  candidates: readonly Candidate[],
): Promise<readonly string[]> {
  const served = new Set<string>();
  const exact = [...new Set(candidates.map(({ path }) => path))].sort();
  const prefixes = [
    ...new Set(candidates.filter(({ prefix }) => prefix).map(({ path }) => path)),
  ].sort();
  await inBatches(exact, async (template) => {
    const answer = await httpAnswer(host.url, concrete(template));
    if (answer === 'route') served.add(template);
    else if (!template.startsWith('/api/')) {
      const upgrade = await upgradeAnswer(host.port, concrete(template));
      if (upgrade !== 'dropped') served.add(template);
    }
  });
  await inBatches(prefixes, async (prefix) => {
    if ((await httpAnswer(host.url, `${concrete(prefix)}/${CHILD}`)) === 'route')
      served.add(`${prefix}/*`);
  });
  return [...served].sort();
}

function names(entry: string, recorded: string): boolean {
  if (!entry.endsWith('/*')) return recorded === entry;
  return recorded === entry || recorded.startsWith(entry.slice(0, -1));
}

function surfaceProblems(surfaces: MeasuredSurfaces, classes: Classification): string[] {
  const testHooks = classes.exceptions.filter(({ profile }) => profile === 'test');
  const defaultExceptions = classes.exceptions.filter(({ profile }) => profile !== 'test');
  const retiring = new Set(classes.retiring);
  const pending = new Set(classes.pending);
  const defaults = new Set(surfaces.default);
  const tests = new Set(surfaces.test);
  const named = (entries: readonly ApiException[], path: string) =>
    entries.some((exception) => names(exception.path, path));
  const problems: string[] = [];
  for (const path of surfaces.default) {
    if (named(testHooks, path))
      problems.push(`test hook mounted without enableTestRoutes: ${path}`);
    else if (!named(defaultExceptions, path) && !retiring.has(path) && !pending.has(path))
      problems.push(
        `registered, unclassified: ${path} (serve it as a procedure, or add it to API_EXCEPTIONS with a kind and a reason; ${PENDING_FILE} cannot grow)`,
      );
  }
  for (const path of surfaces.test)
    if (!defaults.has(path) && !named(testHooks, path))
      problems.push(`mounted only with enableTestRoutes, not a test-hook exception: ${path}`);
  for (const path of surfaces.default)
    if (!tests.has(path)) problems.push(`dropped by enableTestRoutes: ${path}`);
  for (const exception of classes.exceptions) {
    const mounted = exception.profile === 'test' ? surfaces.test : surfaces.default;
    if (!mounted.some((path) => names(exception.path, path)))
      problems.push(`exception not registered: ${exception.path}`);
    if (retiring.has(exception.path) || pending.has(exception.path))
      problems.push(`both an exception and a retiring or pending route: ${exception.path}`);
  }
  for (const path of classes.retiring)
    if (!defaults.has(path)) problems.push(`retiring route not registered: ${path}`);
  for (const path of classes.pending)
    if (!defaults.has(path))
      problems.push(`pending and not registered: ${path} (delete this line from ${PENDING_FILE})`);
  return problems;
}

const CLASSIFICATION: Classification = {
  exceptions: API_EXCEPTIONS,
  retiring: [...new Set(RETIRING_BRAIN_ROUTES.map(({ path }) => path))].sort(),
  pending: readPendingMigration().paths,
};

describe('G2: every non-/v1 path the folder host registers is classified', () => {
  const sandboxes: FolderHostSandbox[] = [];
  let defaultHost: LocalFolderHost;
  let surfaces: MeasuredSurfaces;

  async function boot(enableTestRoutes: boolean): Promise<LocalFolderHost> {
    const sandbox = await makeFolderHostSandbox({}, 'ok-raw-route-surface-');
    sandboxes.push(sandbox);
    return sandbox.start({ onRetireRequested: () => undefined, enableTestRoutes });
  }

  beforeAll(async () => {
    const candidates = [...registrationCandidates(), ...listedCandidates(CLASSIFICATION)];
    defaultHost = await boot(false);
    const testHost = await boot(true);
    surfaces = {
      default: await measure(defaultHost, candidates),
      test: await measure(testHost, candidates),
    };
  }, 180_000);

  afterAll(async () => {
    for (const sandbox of sandboxes.splice(0).reverse()) await sandbox.close();
  });

  test('the probe tells a registered route from the unmatched /api answer', async () => {
    expect(await httpAnswer(defaultHost.url, '/api/g2-unregistered')).toBe('unmatched-api');
    expect(await httpAnswer(defaultHost.url, '/g2-unregistered')).toBe('no-route');
    expect(await upgradeAnswer(defaultHost.port, '/g2-unregistered')).toBe('dropped');
    expect(await httpAnswer(defaultHost.url, '/healthz')).toBe('route');
    expect(await upgradeAnswer(defaultHost.port, '/collab')).toBe('upgraded');
  });

  test('the measured surfaces match API_EXCEPTIONS, the retiring brain routes and the pending list', () => {
    expect(surfaceProblems(surfaces, CLASSIFICATION).join('\n')).toBe('');
  });

  test('API_EXCEPTIONS is sorted, unique and reasoned, and only test hooks are test-only', () => {
    expect(exceptionSetProblems(API_EXCEPTIONS)).toEqual([]);
  });

  test('the pending file is sorted, unique, LF-terminated /api lines', () => {
    expect(readPendingMigration().problems).toEqual([]);
    expect(parsePendingMigration('/api/b\n/api/a\n/api/a\n# note\n\n').problems).toEqual([
      'not sorted at line 2: /api/a follows /api/b',
      'duplicate at line 3: /api/a',
      'line 4 is not one /api path template: "# note"',
      'line 5 is not one /api path template: ""',
    ]);
    expect(parsePendingMigration('/api/a').problems).toEqual(['missing trailing newline']);
  });

  test('the converged floor release stays unset until research/ok-cloud ships from main', () => {
    expect(readPendingMigrationFloor()).toEqual({ convergedFloorNpmVersion: null });
  });
});

describe('the G2 comparator', () => {
  const served = [
    ...API_EXCEPTIONS.filter(({ profile }) => profile !== 'test').map(({ path }) => path),
    ...CLASSIFICATION.retiring,
    ...CLASSIFICATION.pending,
  ];
  const clean: MeasuredSurfaces = {
    default: served,
    test: [
      ...served,
      ...API_EXCEPTIONS.filter(({ profile }) => profile === 'test').map(({ path }) => path),
    ],
  };

  test('finds nothing wrong with a surface that is exactly the classified set', () => {
    expect(surfaceProblems(clean, CLASSIFICATION)).toEqual([]);
  });

  test('a route registered beside the lists is unclassified, never silently pending', () => {
    const drifted = {
      default: [...clean.default, '/api/new-thing'],
      test: [...clean.test, '/api/new-thing'],
    };
    expect(surfaceProblems(drifted, CLASSIFICATION)).toEqual([
      expect.stringMatching(/^registered, unclassified: \/api\/new-thing /),
    ]);
  });

  test('a pending line whose route is gone must be deleted', () => {
    expect(
      surfaceProblems(clean, {
        ...CLASSIFICATION,
        pending: [...CLASSIFICATION.pending, '/api/zz-deleted'],
      }),
    ).toEqual([expect.stringMatching(/^pending and not registered: \/api\/zz-deleted /)]);
  });

  test('a test hook mounted in the default profile is refused', () => {
    const leaked = { ...clean, default: [...clean.default, '/api/test-reset'] };
    expect(surfaceProblems(leaked, CLASSIFICATION)).toEqual([
      'test hook mounted without enableTestRoutes: /api/test-reset',
    ]);
  });

  test('an exception the host no longer registers is stale', () => {
    const shrunk = {
      default: clean.default.filter((path) => path !== '/healthz'),
      test: clean.test.filter((path) => path !== '/healthz'),
    };
    expect(surfaceProblems(shrunk, CLASSIFICATION)).toEqual(['exception not registered: /healthz']);
  });
});
