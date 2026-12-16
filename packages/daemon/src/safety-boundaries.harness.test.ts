import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { createDaemonLogger } from './logger.ts';
import { type MaterializationCustody, Materializer } from './materializer.ts';

const encoder = new TextEncoder();
const silent = createDaemonLogger('safety-boundaries', { level: 'silent' });

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('effect boundaries recheck the binding safety gate', () => {
  let base: string;
  let folder: string;
  let moved: string;
  let stateDir: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-boundaries-')));
    folder = join(base, 'folder');
    moved = join(base, 'folder-moved');
    stateDir = join(base, 'state');
    mkdirSync(folder);
    mkdirSync(stateDir);
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws-boundaries'),
      folder,
      identity: { serverUrl: server.baseUrl, workspaceId: 'ws-boundaries', principalId: null },
      logger: silent,
    });
    gate.finishChecking();
  });

  afterEach(() => {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function landingCustody(onPublication: () => void): MaterializationCustody {
    let fired = false;
    return {
      commitReplicaPhase: (settlement) => custody.commitReplicaPhase(settlement),
      commitBase: (key, seq, baseBytes, observed) =>
        custody.commitBase(key, seq, baseBytes, observed),
      readPublication: (key) => custody.readPublication(key),
      writePublication: (key, record) => {
        custody.writePublication(key, record);
        if (fired) return;
        fired = true;
        onPublication();
      },
      clearPublication: (key, id) => custody.clearPublication(key, id),
      captureFile: (key, relPath, bytes, reason) =>
        custody.captureFile(key, relPath, bytes, reason),
    };
  }

  const KEY: DocKey = { workspaceId: 'ws-landing', docId: 'notes/landing' };

  function landing(materializer: Materializer) {
    return materializer.materialize({
      key: KEY,
      relPath: 'notes/landing.md',
      absPath: join(folder, 'notes', 'landing.md'),
      content: '# Landing\n\nfrom the cloud\n',
      replicaUpdate: new Uint8Array([1]),
      seq: 1,
      accountedBytes: null,
    });
  }

  test('a document landing admitted with the folder in place writes the file', async () => {
    const materializer = new Materializer({
      boundFolder: folder,
      custody: landingCustody(() => {}),
      safety: gate,
    });

    const result = await landing(materializer);

    expect(result.kind).toBe('settled');
    expect(readFileSync(join(folder, 'notes', 'landing.md'), 'utf-8')).toBe(
      '# Landing\n\nfrom the cloud\n',
    );
  });

  test('a document landing whose folder vanishes after admission never recreates the folder', async () => {
    const materializer = new Materializer({
      boundFolder: folder,
      custody: landingCustody(() => renameSync(folder, moved)),
      safety: gate,
    });

    await expect(landing(materializer)).rejects.toSatisfy(isSafetyRefusal);

    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(moved)).toEqual([]);
    expect(gate.holds()).toEqual(['root-missing']);
  });

  test('a revocation after the staged copy is written leaves the existing file in place', async () => {
    mkdirSync(join(folder, 'notes'));
    writeFileSync(join(folder, 'notes', 'landing.md'), 'local bytes\n');
    let drafts = 0;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      safety: gate,
      fsAdapter: {
        writeFile: async (path, content, opts) => {
          writeFileSync(path, content, { mode: opts?.mode, flag: 'wx' });
          drafts += 1;
          gate.revoke('raw-signal');
        },
        rename: async (from, to) => renameSync(from, to),
        publish: async (from, to) => renameSync(from, to),
      },
    });

    await expect(
      materializer.materialize({
        key: KEY,
        relPath: 'notes/landing.md',
        absPath: join(folder, 'notes', 'landing.md'),
        content: '# Landing\n\nfrom the cloud\n',
        replicaUpdate: new Uint8Array([1]),
        seq: 1,
        accountedBytes: encoder.encode('local bytes\n'),
      }),
    ).rejects.toSatisfy(isSafetyRefusal);

    expect(drafts).toBe(1);
    expect(readFileSync(join(folder, 'notes', 'landing.md'), 'utf-8')).toBe('local bytes\n');
  });
});
