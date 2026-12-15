import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { GuardedDocConnection } from './doc-connection.ts';
import * as docTarget from './doc-target.ts';
import { FAILURE_FIXTURES } from './failure-classes.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const silent = createDaemonLogger('raced-upload', { level: 'silent' });
const decoder = new TextDecoder();

const UPLOADS = ['a first upload', 'a later upload'] as const;
const INTERRUPTIONS = ['a file rename', 'a folder rename', 'a daemon restart'] as const;

describe('an upload acknowledged only after a collaborator edit reached the daemon', () => {
  const teardown: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const step of teardown.splice(0).reverse()) await step();
  });

  test.each(
    UPLOADS.flatMap((upload) => INTERRUPTIONS.map((interruption) => ({ upload, interruption }))),
  )(
    '$upload keeps the collaborator edit through $interruption',
    async ({ upload, interruption }) => {
      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-raced-upload-folder-')));
      const stateDir = mkdtempSync(join(tmpdir(), 'ok-raced-upload-state-'));
      const prefix = `raced-${crypto.randomUUID().slice(0, 8)}`;
      const workspaceId = `ws-${prefix}`;
      const nested = interruption === 'a folder rename';
      const fromDir = `${prefix}-dir`;
      const toDir = `${prefix}-moved`;
      if (nested) mkdirSync(join(folder, fromDir));
      const fromRel = nested ? `${fromDir}/${prefix}.md` : `${prefix}-a.md`;
      const toRel =
        interruption === 'a file rename'
          ? `${prefix}-b.md`
          : nested
            ? `${toDir}/${prefix}.md`
            : fromRel;
      const fromDoc = fromRel.replace(/\.md$/, '');
      const toDoc = toRel.replace(/\.md$/, '');
      const fromAbs = join(folder, fromRel);
      const toAbs = join(folder, toRel);
      const earlier = '# Status\n\nthe page is a draft\n';
      const uploaded = '# Status\n\nthe page is reviewed\n';
      const edited = '# Status\n\nthe page is reviewed and approved\n';

      let failServerChanges = true;
      let failedServerChanges = 0;
      let racing = false;
      let pushedWhileRacing = false;
      let acks = 0;

      const observe = GuardedDocConnection.prototype.observeServerSourceChange;
      const bound = new Map<string, GuardedDocConnection>();
      const observeSpy = vi
        .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
        .mockImplementation(function (this: GuardedDocConnection, listener) {
          bound.set(this.docName, this);
          return observe.call(this, listener);
        });
      const settle = Promise.withResolvers<void>();
      const read = docTarget.resolveDocTargetWithin;
      let settlementHeld = false;
      const readSpy = vi
        .spyOn(docTarget, 'resolveDocTargetWithin')
        .mockImplementation(async (...args) => {
          const [boundFolder, readPath, admission] = args;
          if (
            pushedWhileRacing &&
            !settlementHeld &&
            boundFolder === folder &&
            readPath === fromRel &&
            admission.ofBytes === undefined
          ) {
            settlementHeld = true;
            await settle.promise;
          }
          return read(...args);
        });
      const coordinators: SyncCoordinator[] = [];
      const clients: TestClient[] = [];
      teardown.push(async () => {
        settle.resolve();
        try {
          for (const coordinator of coordinators) await coordinator.stop();
          for (const client of clients) await client.cleanup();
        } finally {
          observeSpy.mockRestore();
          readSpy.mockRestore();
          rmSync(folder, { recursive: true, force: true });
          rmSync(stateDir, { recursive: true, force: true });
        }
      });

      async function start(): Promise<SyncCoordinator> {
        const coordinator = await SyncCoordinator.start({
          folderSync: 'legacy-local',
          changeDriven: false,
          watchFolder: false,
          folder,
          serverUrl: server.baseUrl,
          workspaceId,
          stateDir,
          syncTimeoutMs: 15_000,
          logger: silent,
          docFilter: (name) => name.startsWith(prefix),
          reconcileIntervalMs: 600_000,
          inventoryIntervalMs: 600_000,
          failureInjector: (site, target) => {
            if (!failServerChanges || site !== 'server-change' || target.docName !== fromDoc)
              return null;
            failedServerChanges += 1;
            return FAILURE_FIXTURES.internal();
          },
          onEvent: (event) => {
            if (event.kind === 'pushed' && event.relPath === fromRel && racing)
              pushedWhileRacing = true;
            if (event.kind === 'acked' && event.relPath === fromRel) acks += 1;
          },
        });
        coordinators.push(coordinator);
        await coordinator.initialScanSettled;
        return coordinator;
      }

      function fileText(relPath: string): string | null {
        const abs = join(folder, relPath);
        return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
      }

      function durableBase(relPath: string): string | null {
        const custody = CustodyStore.open(join(stateDir, 'custody.db'));
        try {
          const mapping = custody.findMappingByPath(workspaceId, relPath);
          const base =
            mapping === null ? null : custody.readBase({ workspaceId, docId: mapping.docId });
          return base === null ? null : decoder.decode(base.baseBytes);
        } finally {
          custody.close();
        }
      }

      let coordinator = await start();
      if (upload === 'a later upload') {
        writeFileSync(fromAbs, earlier, 'utf-8');
        await coordinator.handleBatch([
          { kind: 'add', relPath: fromRel, absPath: fromAbs, content: earlier },
        ]);
        await pollUntil(() => acks > 0, 20_000, 100, 'the earlier upload to be acknowledged');
        expect(durableBase(fromRel)).toBe(earlier);
      }

      racing = true;
      writeFileSync(fromAbs, uploaded, 'utf-8');
      const uploading = coordinator.handleBatch([
        {
          kind: upload === 'a later upload' ? 'change' : 'add',
          relPath: fromRel,
          absPath: fromAbs,
          content: uploaded,
        },
      ]);
      await pollUntil(() => settlementHeld, 20_000, 100, 'the upload to reach its settlement read');
      await pollUntil(
        async () => (await cloudDocumentText(server.baseUrl, fromDoc)) === uploaded,
        20_000,
        100,
        'the cloud to hold the upload',
      );
      const collaborator = await createTestClient(server.port, fromDoc, {
        skipInvariantWatcher: true,
      });
      clients.push(collaborator);
      collaborator.doc.transact(() => {
        collaborator.ytext.delete(0, collaborator.ytext.length);
        collaborator.ytext.insert(0, edited);
      });
      const connection = bound.get(fromDoc);
      if (connection === undefined) throw new Error(`the daemon never bound ${fromDoc}`);
      await pollUntil(
        () => connection.readSource() === edited,
        20_000,
        100,
        'the collaborator edit to reach the daemon',
      );
      settle.resolve();
      await uploading;
      await pollUntil(
        () => failedServerChanges > 0,
        20_000,
        100,
        'the daemon to try the collaborator edit',
      );
      expect(fileText(fromRel)).toBe(uploaded);

      if (interruption === 'a daemon restart') {
        await coordinator.stop();
        coordinators.splice(coordinators.indexOf(coordinator), 1);
        failServerChanges = false;
        coordinator = await start();
      } else {
        if (nested) {
          renameSync(join(folder, fromDir), join(folder, toDir));
          await coordinator.handleBatch([
            { kind: 'unlink', relPath: fromRel, absPath: fromAbs },
            { kind: 'unlinkDir', relPath: fromDir, absPath: join(folder, fromDir) },
            { kind: 'addDir', relPath: toDir, absPath: join(folder, toDir) },
          ]);
        } else {
          renameSync(fromAbs, toAbs);
          await coordinator.handleBatch([
            { kind: 'unlink', relPath: fromRel, absPath: fromAbs },
            { kind: 'add', relPath: toRel, absPath: toAbs, content: uploaded },
          ]);
        }
        await pollUntil(
          async () => {
            const listed = await listCloudDocNames(server.baseUrl);
            return listed.includes(toDoc) && !listed.includes(fromDoc);
          },
          30_000,
          100,
          'the move to reach the cloud',
        );
      }

      const landing = () => ({
        file: fileText(toRel),
        base: durableBase(toRel),
        refusals: coordinator
          .stuckDocs()
          .filter((row) => row.owner === 'user')
          .map((row) => `${row.reason}: ${row.detail}`),
      });
      await vi.waitFor(
        () => expect(landing()).toEqual({ file: edited, base: edited, refusals: [] }),
        { timeout: 30_000, interval: 100 },
      );
      expect(await cloudDocumentText(server.baseUrl, toDoc)).toBe(edited);
    },
    120_000,
  );
});
