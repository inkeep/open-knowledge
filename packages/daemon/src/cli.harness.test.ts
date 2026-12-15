import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { runCli } from './cli.ts';
import { isMissingEntry } from './errno.ts';
import { createDaemonLogger } from './logger.ts';
import type { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('the daemon CLI entry path against the real server', () => {
  let folder: string;
  let stateDir: string;
  const started: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const silent = createDaemonLogger('cli-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-cli-e2e-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-cli-e2e-state-'));
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    for (const coordinator of started.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function bindViaCli(): Promise<SyncCoordinator> {
    const result = await runCli(
      [
        '--folder',
        folder,
        '--server',
        server.baseUrl,
        '--workspace',
        'ws-cli-e2e',
        '--state-dir',
        stateDir,
      ],
      { logger: silent, docFilter: (name) => name.startsWith('cli-'), legacyOperations: true },
    );
    expect(result.code).toBe(0);
    const daemon = result.daemon;
    if (daemon === undefined) throw new Error('the CLI did not return a running daemon');
    started.push(daemon);
    return daemon;
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch (error) {
      if (isMissingEntry(error)) return null;
      throw error;
    }
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function newDocName(prefix: string): string {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  test('a folder bound through the CLI syncs disk changes to the server and back', async () => {
    await bindViaCli();

    const doc = newDocName('cli-create');
    const created = '# CLI\n\nminted through the CLI entry path\n';
    writeFileSync(join(folder, `${doc}.md`), created, 'utf-8');
    await pollUntil(() => serverText(doc) === created, 15_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const fromServer = '# CLI\n\nedited by a peer client\n';
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, fromServer);
    });
    await pollUntil(() => fileText(`${doc}.md`) === fromServer, 15_000);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));

    const fromDisk = '# CLI\n\nedited again on disk\n';
    writeFileSync(join(folder, `${doc}.md`), fromDisk, 'utf-8');
    await pollUntil(() => serverText(doc) === fromDisk, 15_000);
    expect(fileText(`${doc}.md`)).toBe(serverText(doc));
  }, 60_000);
});
