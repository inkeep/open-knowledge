import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';

const SERVER_STACK = [
  '@inkeep/openknowledge-server',
  '@inkeep/openknowledge-daemon',
  '@inkeep/openknowledge-native-config',
  '@inkeep/openknowledge-sqlite-storage/db',
  'better-sqlite3',
];

const reachesServerStack = (specifier: string) =>
  SERVER_STACK.some((name) => specifier === name || specifier.startsWith(`${name}/`));

let scratch: string;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-check-graph-')));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function text(stream: Readable): Promise<string> {
  let read = '';
  for await (const chunk of stream) read += chunk;
  return read;
}

async function loadWorker(entry: URL, signal: AbortSignal) {
  const child = spawn(
    process.execPath,
    [
      '--no-wasm-code-gc',
      '--import',
      new URL('./imported-folder-check-worker-graph.test-helper.ts', import.meta.url).href,
      fileURLToPath(
        new URL('./imported-folder-check-worker-driver.test-helper.ts', import.meta.url),
      ),
      entry.href,
      scratch,
    ],
    {
      cwd: scratch,
      env: testHomeEnvironment({
        home: scratch,
        environment: {
          OTEL_SDK_DISABLED: 'true',
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
        },
      }),
      stdio: ['ignore', 'pipe', 'inherit', 'pipe'],
      signal,
    },
  );
  const closed = once(child, 'close');
  const graph = child.stdio[3];
  if (!child.stdout || !graph)
    throw new Error('The worker driver needs its answer and graph pipes');
  const [answer, resolved] = await Promise.all([text(child.stdout), text(graph as Readable)]);
  const [code] = await closed;
  expect(code, 'the worker driver exits after its worker answers').toBe(0);
  return {
    answer: JSON.parse(answer) as unknown,
    specifiers: [...new Set(resolved.split('\n').filter((line) => line.length > 0))],
  };
}

test('the imported folder check worker answers without loading the server, daemon, native config or SQLite database packages', async ({
  signal,
}) => {
  const { answer, specifiers } = await loadWorker(
    new URL('./imported-folder-check-worker.ts', import.meta.url),
    signal,
  );

  expect(answer).toMatchObject({ kind: 'active', folder: { kind: 'missing' } });
  expect(specifiers).toEqual(
    expect.arrayContaining([
      './imported-folder-check.ts',
      '@inkeep/openknowledge-sqlite-storage/brain-id',
    ]),
  );
  expect(specifiers.filter(reachesServerStack)).toEqual([]);
});

test('the worker graph check sees the server package an import of the full locator module brings in', async ({
  signal,
}) => {
  const { answer, specifiers } = await loadWorker(
    new URL('./imported-folder-check-worker-planted.test-helper.ts', import.meta.url),
    signal,
  );

  expect(answer).toMatchObject({ kind: 'active', folder: { kind: 'missing' } });
  expect(specifiers.filter(reachesServerStack)).toContain('@inkeep/openknowledge-server');
});
