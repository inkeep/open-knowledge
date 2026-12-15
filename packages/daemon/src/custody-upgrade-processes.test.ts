import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  fixtureSql,
  storedRows,
  underCurrentNames,
  userVersion,
  withDatabase,
  writeCustody,
} from './custody-fixtures.test-helper.ts';
import { schemaFacts } from './custody-schema-shape.ts';
import { CustodyStore } from './custody-store.ts';

const OPENER = fileURLToPath(new URL('./custody-open-child.test-helper.ts', import.meta.url));

type Opener = ChildProcessByStdio<Writable, Readable, null>;

let dir: string;
let path: string;
const openers: Opener[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-daemon-custody-processes-'));
  path = join(dir, 'custody.db');
});

afterEach(() => {
  for (const opener of openers.splice(0)) opener.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

async function startOpener(waitBefore = '', release = ''): Promise<Opener> {
  const opener = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=development', OPENER, path, waitBefore, release],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  openers.push(opener);
  await says(opener, 'ready');
  return opener;
}

async function says(opener: Opener, word: string): Promise<void> {
  const [said] = await Promise.race([
    once(opener.stdout, 'data'),
    once(opener, 'exit').then(([code]) => [`exit ${code}`]),
  ]);
  expect(String(said)).toBe(word);
}

test('a folder sync process killed before its upgrade commits leaves the beta database whole, and the next open upgrades it', async () => {
  writeCustody(path, fixtureSql('custody-v26-upgraded'));
  const before = withDatabase(path, (db) => ({ rows: storedRows(db), schema: schemaFacts(db) }));
  const opener = await startOpener('COMMIT');
  opener.stdin.write('\n');
  await says(opener, 'waiting');

  const exited = once(opener, 'exit');
  opener.kill('SIGKILL');
  expect(await exited).toEqual([null, 'SIGKILL']);

  expect(withDatabase(path, (db) => ({ rows: storedRows(db), schema: schemaFacts(db) }))).toEqual(
    before,
  );
  expect(withDatabase(path, userVersion)).toBe(26);
  CustodyStore.open(path).close();
  expect(withDatabase(path, storedRows)).toEqual(underCurrentNames(before.rows));
  expect(withDatabase(path, userVersion)).toBe(29);
});

test('processes that all read a beta database version before any of them takes the write lock all succeed and upgrade it once', async () => {
  writeCustody(path, fixtureSql('custody-v27-upgraded'));
  const before = withDatabase(path, storedRows);
  const release = join(dir, 'release');
  const racing = await Promise.all([1, 2, 3].map(() => startOpener('BEGIN IMMEDIATE', release)));
  const exits = racing.map((opener) => once(opener, 'exit'));

  for (const opener of racing) opener.stdin.write('\n');
  await Promise.all(racing.map((opener) => says(opener, 'waiting')));
  writeFileSync(release, '');

  expect(await Promise.all(exits)).toEqual([
    [0, null],
    [0, null],
    [0, null],
  ]);
  expect(withDatabase(path, userVersion)).toBe(29);
  expect(withDatabase(path, storedRows)).toEqual(underCurrentNames(before));
});
