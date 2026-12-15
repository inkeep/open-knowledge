import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createInspectableServer,
  createTestClient,
  type InspectableServer,
} from './test-harness';

const TEST_TIMEOUT_MS = 60_000;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bootLocal(): Promise<InspectableServer> {
  const server = await createInspectableServer({
    contentDir: tempDir('ok-unregistered-open-'),
    keepContentDir: true,
  });
  cleanups.push(() => server.shutdown());
  return server;
}

async function openText(server: InspectableServer, docName: string): Promise<string> {
  const client = await createTestClient(server.port, docName, {
    skipInvariantWatcher: true,
    resetOnCleanup: false,
    createOnStoreBacked: false,
  });
  cleanups.push(() => client.cleanup());
  return client.ytext.toString();
}

describe('opening a file the local runtime has not registered yet', () => {
  test(
    'a skill opened right after its import responds shows the imported SKILL.md',
    async () => {
      const server = await bootLocal();
      mkdirSync(join(server.contentDir, '.agents', 'skills'), { recursive: true });
      const name = 'freshly-imported';
      const marker = `Imported ${Date.now()}`;
      const source = tempDir('ok-unregistered-open-source-');
      mkdirSync(join(source, name));
      writeFileSync(
        join(source, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Opened before intake.\n---\n\n# ${marker}\n`,
      );

      const res = await cliFetch(brainApiUrl(server.port, 'skills/import'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source, skill: name }),
      });
      expect(res.status).toBe(201);
      const {
        skill: { path },
      } = (await res.json()) as { skill: { path: string } };

      expect(await openText(server, path.replace(/\.md$/, ''))).toContain(`# ${marker}`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a markdown file opened as soon as it lands on disk shows its content',
    async () => {
      const server = await bootLocal();
      mkdirSync(join(server.contentDir, 'notes'));
      writeFileSync(join(server.contentDir, 'notes/landed.md'), '# Landed\n\nWritten on disk.\n');

      expect(await openText(server, 'notes/landed')).toBe('# Landed\n\nWritten on disk.\n');
    },
    TEST_TIMEOUT_MS,
  );
});
