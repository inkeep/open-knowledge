import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const PAGES = 8;

let base: string;
let folder: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-runtime-head-sweep-')));
  folder = join(base, 'handbook');
  await mkdir(folder, { recursive: true });
  for (let index = 0; index < PAGES; index++)
    await writeFile(join(folder, `page-${index}.md`), `# Page ${index}\n\nBody ${index}.\n`);
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(base, { recursive: true, force: true });
});

test('a local brain repairs its stale stored heads one page per event-loop turn', async () => {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(base, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const active = runtime;
  const reconcile = () =>
    active.storage.collaborationPersistence.reconcileStoredHeads?.(new AbortController().signal);
  const current = async () =>
    (await active.project.db.query<{ n: number }>('SELECT count(*) AS n FROM doc_md_heads')).rows[0]
      ?.n ?? 0;
  await reconcile();
  expect(await current()).toBe(PAGES);
  await active.project.db.query('DELETE FROM doc_md_heads');

  const repairedPerTurn: number[] = [];
  let watching = true;
  let seen = 0;
  const look = async (): Promise<void> => {
    if (!watching) return;
    const now = await current();
    repairedPerTurn.push(now - seen);
    seen = now;
    setImmediate(look);
  };
  setImmediate(look);
  await reconcile();
  watching = false;

  expect(await current()).toBe(PAGES);
  expect(Math.max(...repairedPerTurn)).toBe(1);
});
