import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  createTestClients,
  createTestServer,
  getServerState,
  pollUntil,
  type TestServer,
} from './test-harness';

const SEED = 'M3-echo foxtrot\n';
const APPENDED = '\n\nM4-echo delta golf\n\nM5-bravo step body.\n';
const REPLACED = 'M6-hotel golf\n';
const TYPED_LINE = 'M8-golf alpha alpha';
const FIRST = 'lagging-replace-first.md';
const LAST = 'lagging-replace-last.md';

let contentDir: string;
let server: TestServer | undefined;

beforeAll(async () => {
  contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lagging-replace-')));
  for (const documentPath of [FIRST, LAST]) writeFileSync(join(contentDir, documentPath), SEED);
  server = await createTestServer({ contentDir });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await runTeardownPhases(
    async () => {
      await server?.cleanup();
    },
    () => rmSync(contentDir, { recursive: true, force: true }),
  );
});

function running(): TestServer {
  if (!server) throw new Error('The server did not boot');
  return server;
}

function readDisk(documentPath: string): string | null {
  try {
    return readFileSync(join(contentDir, documentPath), 'utf-8');
  } catch {
    return null;
  }
}

async function replaceWhileAPeerLags(documentPath: string, clientId: number): Promise<string> {
  const host = running();
  const clients = await createTestClients(host.port, {
    count: 2,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true, syncControl: true, resetOnCleanup: false },
  });
  const [live, lagging] = clients;
  try {
    lagging.doc.clientID = clientId;
    await pollUntil(
      () => clients.every((client) => client.ytext.toString() === SEED),
      15_000,
      50,
      'both peers to show the seeded file',
    );

    lagging.pauseSync();
    await agentWriteMd(host.port, APPENDED, { documentPath, position: 'append' });
    await pollUntil(
      () => live.ytext.toString().includes('M5-') && (readDisk(documentPath) ?? '').includes('M5-'),
      15_000,
      50,
      'the appended text to reach the live peer and disk',
    );

    writeFileSync(join(contentDir, documentPath), REPLACED, 'utf-8');
    await pollUntil(
      () => live.ytext.toString() === REPLACED,
      20_000,
      50,
      'the replaced file to reach the live peer',
    );
    expect(lagging.ytext.toString()).toBe(SEED);

    lagging.doc.transact(() => {
      lagging.ytext.insert(lagging.ytext.length, `\n\n${TYPED_LINE}\n`);
    });
    lagging.resumeSync();

    await pollUntil(
      () =>
        live.ytext.toString().includes(TYPED_LINE) &&
        live.ytext.toString() === lagging.ytext.toString(),
      20_000,
      50,
      'the lagging peer to catch up and its line to reach the live peer',
    );
    await assertAllConverged(clients, { timeout: 10_000 });
    const converged = live.ytext.toString();
    await pollUntil(
      () => getServerState(host, documentPath)?.ytext.toString() === converged,
      15_000,
      50,
      'the server document to match both peers',
    );
    await pollUntil(
      () => readDisk(documentPath) === converged,
      20_000,
      50,
      'the converged text to reach disk',
    );
    return converged;
  } finally {
    for (const client of clients) await client.cleanup();
  }
}

function expectBothSidesKept(converged: string): void {
  expect(converged).toContain(REPLACED.trimEnd());
  expect(converged).toContain(TYPED_LINE);
  expect(converged).not.toContain('M3-');
  expect(converged).not.toContain('M5-');
}

describe('a file replaced on disk while a lagging peer types inside the replaced text', () => {
  test('keeps the new file text and the typed line when the typing peer client ID sorts first', async () => {
    expectBothSidesKept(await replaceWhileAPeerLags(FIRST, 1));
  }, 90_000);

  test('keeps the new file text and the typed line when the typing peer client ID sorts last', async () => {
    expectBothSidesKept(await replaceWhileAPeerLags(LAST, 0xfffffffe));
  }, 90_000);
});
