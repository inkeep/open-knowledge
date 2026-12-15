import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CreateCollisionResolver } from './create-collision.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { fileIdOf } from './file-id.ts';
import { createFolderScope } from './folder-scope.ts';
import { listCloudDocNames, seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function startCollidingCreate(excludeSuffix: boolean) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-collision-admission-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-collision-admission-state-')));
  const docName = `collision-admission-${crypto.randomUUID()}`;
  const relPath = `${docName}.md`;
  const copyPattern = `${relPath}.sync-conflict-*`;
  const sampleCopy = `${relPath}.sync-conflict-20261022-000000-device`;
  const copies = () =>
    readdirSync(folder).filter((name) => name.startsWith(`${relPath}.sync-conflict-`));
  const cloudBody = '# Cloud\n\nExisting shared document.\n';
  const localBody = '# Local\n\nSynthetic local-only collision bytes.\n';
  const events: DaemonEvent[] = [];
  let coordinator: SyncCoordinator | undefined;
  onTestFinished(async () => {
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  await seedCloudDocument(server, docName, cloudBody);
  const cloud = getServerState(server, docName);
  if (cloud === null) throw new Error('Expected the seeded Cloud document');
  expect(cloud.ytext.toString()).toBe(cloudBody);
  const cloudVersions = [cloud.ytext.toString()];
  const observeCloud = () => cloudVersions.push(cloud.ytext.toString());
  cloud.ytext.observe(observeCloud);
  onTestFinished(() => cloud.ytext.unobserve(observeCloud));

  writeFileSync(join(folder, relPath), localBody);
  const inode = fileIdOf(statSync(join(folder, relPath), { bigint: true }));
  if (excludeSuffix) writeFileSync(join(folder, '.gitignore'), `${copyPattern}\n`);
  const scope = createFolderScope(folder);
  expect(scope.isIgnoredByRules(relPath, 'file')).toBe(false);
  expect(scope.isIgnoredByRules(sampleCopy, 'file')).toBe(excludeSuffix);
  expect(copies()).toEqual([]);
  expect(
    (await listCloudDocNames(server.baseUrl)).filter((name) => name.startsWith(docName)),
  ).toEqual([docName]);

  const resolve = vi.spyOn(CreateCollisionResolver.prototype, 'resolve');
  onTestFinished(() => resolve.mockRestore());
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    workspaceId: docName,
    serverUrl: server.baseUrl,
    changeDriven: false,
    logger: createDaemonLogger('collision-admission-test', { level: 'silent' }),
    docFilter: (name) => name.startsWith(docName),
    onEvent: (event) => events.push(event),
  });
  await coordinator.initialScanSettled;
  expect(resolve).toHaveBeenCalledWith({ relPath, content: localBody, inode }, expect.any(Number));
  const stuck = coordinator.stuckDocs();
  await coordinator.stop();

  expect(events.filter((event) => event.kind === 'error' || event.kind === 'auth-error')).toEqual(
    [],
  );
  expect(cloud.ytext.toString()).toBe(cloudBody);
  expect(cloudVersions.every((content) => content === cloudBody)).toBe(true);

  return { folder, stateDir, docName, relPath, copies, localBody, events, stuck };
}

test('an excluded conflict copy preserves both documents and surfaces the refusal', async () => {
  const r = await startCollidingCreate(true);
  expect(readFileSync(join(r.folder, r.relPath), 'utf8')).toBe(r.localBody);
  expect(r.copies()).toEqual([]);
  expect(
    (await listCloudDocNames(server.baseUrl)).filter((name) => name.startsWith(r.docName)),
  ).toEqual([r.docName]);

  const custody = CustodyStore.open(join(r.stateDir, 'custody.db'));
  try {
    expect(custody.allMappings(r.docName)).toEqual([]);
  } finally {
    custody.close();
  }

  const refusalEvents = r.events.filter(
    (event) =>
      (event.kind === 'doc-stuck' && event.docName === r.docName) ||
      (event.kind === 'notice' &&
        event.doc === r.docName &&
        event.reason !== 'create-collision-suffixed'),
  );
  expect(
    [...refusalEvents, ...r.stuck.filter((entry) => entry.docName === r.docName)],
    'The admitted source could not be moved to its excluded conflict copy; the refusal must be observable',
  ).not.toEqual([]);
});

test('an admitted conflict copy takes the local file and reports the collision', async () => {
  const r = await startCollidingCreate(false);
  const [copy = ''] = r.copies();
  expect(r.copies()).toEqual([copy]);
  expect(readFileSync(join(r.folder, copy), 'utf8')).toBe(r.localBody);
  expect(r.events).toContainEqual({
    kind: 'notice',
    reason: 'create-collision-suffixed',
    doc: r.docName,
    detail: copy,
  });
  expect(r.stuck).toEqual([]);
});
