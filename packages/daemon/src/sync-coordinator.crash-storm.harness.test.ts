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
import { createStormSeedDiagnostics } from './crash-storm-diagnostics.test-helper.ts';
import { createDaemonLogger } from './logger.ts';

const CHILD_ENTRY = join(dirname(fileURLToPath(import.meta.url)), 'crash-daemon-entry.ts');
const READY_TIMEOUT_MS = 45_000;

const KILL_DELAYS_MS = [250, 700, 1150];

let server: TestServer;
const lifecycle = createDaemonLogger('daemon-crash-storm-test', {
  level: 'info',
  destination: process.stderr,
});

beforeAll(async () => {
  lifecycle.info({ phase: 'server-start' });
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
  lifecycle.info({ phase: 'server-ready' });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  lifecycle.info({ phase: 'server-cleanup-start' });
  await server.cleanup();
  lifecycle.info({ phase: 'server-cleanup-complete' });
});

describe('daemon survives a storm of mid-traffic SIGKILLs', () => {
  let folder: string;
  let stateDir: string;
  const children: ChildProcess[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-storm-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-storm-state-')));
    expect(folder).not.toBe(realpathSync(server.contentDir));
  });

  afterEach(async () => {
    lifecycle.info({ phase: 'children-cleanup-start', count: children.length });
    await Promise.all(children.splice(0).map(killChild));
    lifecycle.info({ phase: 'clients-cleanup-start', count: clients.length });
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    lifecycle.info({ phase: 'cleanup-complete' });
  });

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  async function spawnDaemon(
    docPrefix: string,
    diagnostics?: ReturnType<typeof createStormSeedDiagnostics>,
  ): Promise<ChildProcess> {
    lifecycle.info({ phase: 'spawn-start' });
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
        env: {
          ...process.env,
          OK_DAEMON_DOC_PREFIX: docPrefix,
          OK_DAEMON_STORM_DIAGNOSTICS: diagnostics === undefined ? '' : docPrefix,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    diagnostics?.attach(child);
    child.on('error', (err) => {
      lifecycle.error({ phase: 'child-error', err });
      throw err;
    });
    child.on('exit', (code, signal) => lifecycle.info({ phase: 'child-exit', code, signal }));
    await waitForReady(child);
    lifecycle.info({ phase: 'spawn-ready' });
    return child;
  }

  test('three mid-flight kill/restart rounds lose nothing in either direction', async (ctx) => {
    const { signal } = ctx;
    lifecycle.info({ phase: 'test-start' });
    const prefix = `storm-${crypto.randomUUID().slice(0, 8)}`;
    const diskDocs = [0, 1, 2].map((i) => `${prefix}-disk-${i}`);
    const serverDocs = [0, 1].map((i) => `${prefix}-server-${i}`);
    const diagnostics = createStormSeedDiagnostics({
      server,
      folder,
      stateDir,
      prefix,
      docNames: [...diskDocs, ...serverDocs],
      logger: lifecycle,
    });

    for (const doc of [...diskDocs, ...serverDocs]) {
      writeFileSync(join(server.contentDir, `${doc}.md`), `# ${doc}\n\nseed\n`, 'utf-8');
    }
    const peers = new Map<string, TestClient>();
    for (const doc of serverDocs) {
      const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
      clients.push(client);
      peers.set(doc, client);
    }

    let daemon = await spawnDaemon(prefix, diagnostics);
    lifecycle.info({ phase: 'seed-convergence-start' });
    try {
      await pollUntil(
        () => [...diskDocs, ...serverDocs].every((d) => fileText(`${d}.md`) === `# ${d}\n\nseed\n`),
        30_000,
      );
    } catch (error) {
      try {
        await diagnostics.capture(error, signal);
      } catch (diagnosticError) {
        try {
          lifecycle.error({ phase: 'seed-diagnostic-error', err: diagnosticError });
        } catch {
          throw error;
        }
      }
      throw error;
    }
    lifecycle.info({ phase: 'seed-convergence-complete' });

    for (const [round, killDelay] of KILL_DELAYS_MS.entries()) {
      lifecycle.info({ phase: 'round-start', round });
      for (const doc of diskDocs) {
        writeFileSync(
          join(folder, `${doc}.md`),
          `${fileText(`${doc}.md`)}round-${round}\n`,
          'utf-8',
        );
      }
      for (const doc of serverDocs) {
        const peer = peers.get(doc);
        peer?.doc.transact(() => {
          peer.ytext.insert(peer.ytext.length, `round-${round}\n`);
        });
      }

      await sleep(Math.max(0, killDelay - 40));
      for (const doc of diskDocs) {
        writeFileSync(
          join(folder, `${doc}.md`),
          `${fileText(`${doc}.md`)}late-${round}\n`,
          'utf-8',
        );
      }
      for (const doc of serverDocs) {
        const peer = peers.get(doc);
        peer?.doc.transact(() => {
          peer.ytext.insert(peer.ytext.length, `late-${round}\n`);
        });
      }
      await sleep(40);

      await killChild(daemon);

      daemon = await spawnDaemon(prefix);
      lifecycle.info({ phase: 'round-convergence-start', round });
      try {
        await pollUntil(() => {
          for (const doc of [...diskDocs, ...serverDocs]) {
            const f = fileText(`${doc}.md`);
            const s = serverText(doc);
            if (f === null || f !== s) return false;
            if (!f.includes(`round-${round}`) || !f.includes(`late-${round}`)) return false;
          }
          return true;
        }, 120_000);
        lifecycle.info({ phase: 'round-convergence-complete', round });
      } catch (error) {
        const states = [...diskDocs, ...serverDocs].map((doc) => ({
          doc,
          folder: fileText(`${doc}.md`),
          server: serverText(doc),
        }));
        throw new Error(`round ${round} did not converge: ${JSON.stringify(states)}`, {
          cause: error,
        });
      }
    }

    for (const doc of [...diskDocs, ...serverDocs]) {
      const f = fileText(`${doc}.md`);
      expect(f).not.toBeNull();
      expect(f).toBe(serverText(doc));
      for (const [round] of KILL_DELAYS_MS.entries()) {
        expect(countOf(f as string, `round-${round}\n`)).toBe(1);
        expect(countOf(f as string, `late-${round}\n`)).toBe(1);
      }
    }
    lifecycle.info({ phase: 'test-complete' });
  }, 800_000);
});

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForReady(child: ChildProcess): Promise<void> {
  let stderr = '';
  const onStderr = (chunk: Buffer): void => {
    stderr += chunk.toString();
  };
  child.stderr?.on('data', onStderr);
  return new Promise<void>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      stopReading();
      reject(new Error(`daemon not ready within ${READY_TIMEOUT_MS}ms.\nstderr:\n${stderr}`));
    }, READY_TIMEOUT_MS);
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString();
      if (stdout.includes('DAEMON_READY')) {
        clearTimeout(timer);
        child.off('exit', onExit);
        stopReading();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      stopReading();
      reject(
        new Error(
          `daemon exited before ready (code=${code}, signal=${signal}).\nstderr:\n${stderr}`,
        ),
      );
    };
    const stopReading = (): void => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onStderr);
    };
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
  });
}

function killChild(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    lifecycle.info({ phase: 'kill-start', code: child.exitCode, signal: child.signalCode });
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => {
      lifecycle.info({ phase: 'kill-complete', code: child.exitCode, signal: child.signalCode });
      resolve();
    });
    lifecycle.info({ phase: 'kill-sent', sent: child.kill('SIGKILL') });
  });
}
