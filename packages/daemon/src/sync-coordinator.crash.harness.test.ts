import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { folderLockPath } from './folder-lock.ts';

const CHILD_ENTRY = join(dirname(fileURLToPath(import.meta.url)), 'crash-daemon-entry.ts');
const READY_TIMEOUT_MS = 45_000;

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('daemon crash recovery under a real SIGKILL', () => {
  let folder: string;
  let stateDir: string;
  const children: ChildProcess[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-crash-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-crash-state-')));
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map(killChild));
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function newDocName(prefix: string): string {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function editServer(client: TestClient, body: string): void {
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, body);
    });
  }

  async function spawnDaemon(docPrefix: string): Promise<ChildProcess> {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--conditions=development',
        CHILD_ENTRY,
        '--folder',
        folder,
        '--server',
        server.baseUrl,
        '--workspace',
        `ws-${docPrefix}`,
        '--state-dir',
        stateDir,
      ],
      {
        cwd: dirname(CHILD_ENTRY),
        env: { ...process.env, OK_DAEMON_DOC_PREFIX: docPrefix },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    await waitForReady(child);
    return child;
  }

  test.each([false, true])(
    'a SIGKILLed daemon restarts without loss or duplication (delayed peer %s)',
    async (delayed) => {
      const doc = newDocName('crash');
      const initial = '# Crash\n\nseed body\n';
      writeFileSync(join(server.contentDir, `${doc}.md`), initial, 'utf-8');

      const client = await createTestClient(server.port, doc, {
        skipInvariantWatcher: true,
        syncControl: delayed,
      });
      clients.push(client);

      const first = await spawnDaemon(doc);
      await pollUntil(() => fileText(`${doc}.md`) === initial, 40_000);

      const fromDisk = '# Crash\n\nedited on disk before the kill\n';
      if (delayed) client.pauseSync();
      writeFileSync(join(folder, `${doc}.md`), fromDisk, 'utf-8');
      let releaseScheduled = false;
      await pollUntil(() => {
        const serverCaughtUp = serverText(doc) === fromDisk;
        if (delayed && serverCaughtUp && !releaseScheduled) {
          releaseScheduled = true;
          setTimeout(() => client.resumeSync(), 150);
        }
        return serverCaughtUp && client.ytext.toString() === fromDisk;
      }, 40_000).catch((cause: unknown) => {
        throw new Error(
          `Disk edit did not settle before the peer edit: server=${serverText(doc) === fromDisk}, peer=${client.ytext.toString() === fromDisk}`,
          { cause },
        );
      });

      const converged = '# Crash\n\nfinal converged content\n';
      editServer(client, converged);
      await pollUntil(() => fileText(`${doc}.md`) === converged, 40_000);

      const lockPath = folderLockPath(folder, stateDir);
      expect(existsSync(lockPath)).toBe(true);

      await sigkill(first);
      expect(existsSync(lockPath)).toBe(true);

      const second = await spawnDaemon(doc);
      await pollUntil(
        () => fileText(`${doc}.md`) === converged && serverText(doc) === converged,
        20_000,
      );
      expect(fileText(`${doc}.md`)).toBe(converged);
      expect(serverText(doc)).toBe(converged);

      await sigkill(second);
      await spawnDaemon(doc);
      await pollUntil(
        () => fileText(`${doc}.md`) === converged && serverText(doc) === converged,
        20_000,
      );
      expect(fileText(`${doc}.md`)).toBe(converged);
      expect(serverText(doc)).toBe(converged);
    },
    120_000,
  );
});

function waitForReady(child: ChildProcess): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise<void>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error(`daemon not ready within ${READY_TIMEOUT_MS}ms.\nstderr:\n${stderr}`));
    }, READY_TIMEOUT_MS);
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString();
      if (stdout.includes('DAEMON_READY')) {
        clearTimeout(timer);
        child.off('exit', onExit);
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      reject(
        new Error(
          `daemon exited before ready (code=${code}, signal=${signal}).\nstderr:\n${stderr}`,
        ),
      );
    };
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
  });
}

function sigkill(child: ChildProcess): Promise<void> {
  return killChild(child);
}

function killChild(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}
