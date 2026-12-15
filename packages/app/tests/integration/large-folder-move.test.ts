import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import { prepareShutdownReadBarrier } from './shutdown-read-barrier.test-helper';
import {
  cliFetch,
  createRestartableServer,
  HARNESS_BOOT_TIMEOUT_MS,
  linkReadsAnswer,
  pollUntil,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  type RestartableServer,
  testTimeoutForPhases,
  wait,
} from './test-harness';

const PAGES = 1000;
const LISTING_WAIT_MS = 120_000;
const MOVED_FILES_WAIT_MS = 60_000;
const FIRST_PAGE_WAIT_MS = 60_000;
const MOVE_TEST_TIMEOUT_MS = testTimeoutForPhases(
  HARNESS_BOOT_TIMEOUT_MS,
  LISTING_WAIT_MS,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  HARNESS_BOOT_TIMEOUT_MS,
  MOVED_FILES_WAIT_MS,
);
const STORM_TEST_TIMEOUT_MS = testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, LISTING_WAIT_MS);
const STORM_RESTART_TEST_TIMEOUT_MS = testTimeoutForPhases(
  HARNESS_BOOT_TIMEOUT_MS,
  FIRST_PAGE_WAIT_MS,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  HARNESS_BOOT_TIMEOUT_MS,
  LISTING_WAIT_MS,
);
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function contentDirWith(folder: string, count: number): string {
  const contentDir = mkdtempSync(join(tmpdir(), 'ok-large-folder-move-'));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  if (count > 0) mkdirSync(join(contentDir, folder), { recursive: true });
  for (let i = 0; i < count; i++)
    writeFileSync(join(contentDir, folder, `doc-${i}.md`), `# doc-${i}\n`, 'utf-8');
  return contentDir;
}

async function boot(contentDir: string): Promise<RestartableServer> {
  const server = await createRestartableServer({ contentDir, keepContentDir: true });
  cleanups.push(() => server.shutdown());
  return server;
}

async function listedUnder(server: RestartableServer, folder: string): Promise<number> {
  return (await readBrainListing(server.port, {})).items.filter(
    (entry) => entry.kind === 'document' && entry.docName?.startsWith(`${folder}/doc-`) === true,
  ).length;
}

function inodes(contentDir: string, folder: string): number[] {
  return Array.from({ length: PAGES }, (_, i) => {
    try {
      return statSync(join(contentDir, folder, `doc-${i}.md`)).ino;
    } catch {
      return -1;
    }
  });
}

async function moveFolder(server: RestartableServer, fromPath: string, toPath: string) {
  const response = await cliFetch(`http://127.0.0.1:${server.port}/api/rename-path`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'folder',
      fromPath,
      toPath,
      agentId: 'agent-folder-move',
      agentName: 'FolderMove',
    }),
  });
  return response.status;
}

describe('a large folder move', () => {
  test(
    'moves the directory once and the host shuts down cleanly right after',
    async () => {
      const contentDir = contentDirWith('big', PAGES);
      const server = await boot(contentDir);
      await pollUntil(
        async () =>
          (await listedUnder(server, 'big')) === PAGES &&
          (await linkReadsAnswer(server.port, 'big/doc-0.md')),
        LISTING_WAIT_MS,
        250,
        `${PAGES} 'big/doc-' pages to be listed and their links to be readable`,
      );
      const before = inodes(contentDir, 'big');

      expect(await moveFolder(server, 'big', 'huge')).toBe(200);
      const restarted = await server.shutdownAndRestartOnSamePort({ downtimeMs: 0 });
      cleanups.push(() => restarted.shutdown());

      await pollUntil(
        () =>
          !existsSync(join(contentDir, 'big')) && inodes(contentDir, 'huge').every((i) => i > 0),
        MOVED_FILES_WAIT_MS,
        250,
        `the moved pages to be under 'huge/'`,
      );
      expect(inodes(contentDir, 'huge')).toEqual(before);
      expect(await listedUnder(restarted, 'huge')).toBe(PAGES);
      expect(await listedUnder(restarted, 'big')).toBe(0);
    },
    MOVE_TEST_TIMEOUT_MS,
  );

  test(
    'keeps the listing answerable while a thousand pages arrive on disk',
    async () => {
      const contentDir = contentDirWith('storm', 0);
      const server = await boot(contentDir);
      mkdirSync(join(contentDir, 'storm'), { recursive: true });
      let exited = false;
      void server.exited.then(() => {
        exited = true;
      });
      for (let i = 0; i < PAGES; i++)
        writeFileSync(join(contentDir, 'storm', `doc-${i}.md`), `# doc-${i}\n`);
      const failures: string[] = [];
      let listed = 0;
      const started = Date.now();
      const deadline = started + LISTING_WAIT_MS;
      while (listed < PAGES && Date.now() < deadline) {
        try {
          listed = await listedUnder(server, 'storm');
        } catch (error) {
          failures.push(
            `${String(error)} (${String((error as Error).cause)}) after ${Date.now() - started} ms`,
          );
        }
        await wait(100);
      }
      expect(exited).toBe(false);
      expect(failures).toEqual([]);
      expect(listed).toBe(PAGES);
    },
    STORM_TEST_TIMEOUT_MS,
  );

  test(
    'shuts down cleanly while a thousand pages are still arriving and imports the rest after',
    async () => {
      const contentDir = contentDirWith('storm', 1);
      const barrier = prepareShutdownReadBarrier(contentDir, 'storm/doc-1.md');
      vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', barrier.moduleUrl);
      cleanups.push(() => vi.unstubAllEnvs());
      const server = await boot(contentDir);
      const importStartDeadline = Date.now() + FIRST_PAGE_WAIT_MS;
      await pollUntil(
        async () => (await listedUnder(server, 'storm')) > 0,
        FIRST_PAGE_WAIT_MS,
        50,
        `the first 'storm/doc-' page to be listed`,
      );
      for (let i = 1; i < PAGES; i++)
        writeFileSync(join(contentDir, 'storm', `doc-${i}.md`), `# doc-${i}\n`);
      await pollUntil(
        barrier.reached,
        Math.max(0, importStartDeadline - Date.now()),
        50,
        `a real 'storm/doc-1.md' read to be held until shutdown begins`,
      );

      const listedAtQuit = await listedUnder(server, 'storm');
      expect(
        readdirSync(join(contentDir, 'storm')).filter((name) => name.endsWith('.md')),
      ).toHaveLength(PAGES);
      expect(listedAtQuit).toBeGreaterThan(0);
      expect(listedAtQuit).toBeLessThan(PAGES);
      const restarted = await server.shutdownAndRestartOnSamePort({ downtimeMs: 0 });
      cleanups.push(() => restarted.shutdown());
      expect(await server.exited).toEqual({ code: 0, signal: null });

      await pollUntil(
        async () => (await listedUnder(restarted, 'storm')) === PAGES,
        LISTING_WAIT_MS,
        250,
        `${PAGES} 'storm/doc-' pages to be listed after the restart`,
      );
      expect(await listedUnder(restarted, 'storm')).toBe(PAGES);
    },
    STORM_RESTART_TEST_TIMEOUT_MS,
  );
});
