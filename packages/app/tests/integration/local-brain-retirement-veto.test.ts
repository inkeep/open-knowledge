import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  createInspectableServer,
  createTestClient,
  type InspectableServer,
} from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

type Answer = { readonly kind: 'synced' } | { readonly kind: 'refused'; readonly reason: string };

async function startVetoServer(contents: string): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retirement-veto-')));
  registerCleanup(() => rmSync(contentDir, { recursive: true, force: true }));
  writeFileSync(join(contentDir, 'page.md'), contents);
  writeFileSync(join(contentDir, 'other.md'), 'other\n');
  const server = await createInspectableServer({ contentDir });
  registerCleanup(() => server.shutdown());
  return server;
}

function subscribe(server: InspectableServer, documentPath: string) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: documentPath,
    document: doc,
  });
  registerCleanup(() => {
    provider.destroy();
    doc.destroy();
  });
  const answer = new Promise<Answer>((resolve) => {
    provider.on('synced', ({ state }: { state: boolean }) => {
      if (state) resolve({ kind: 'synced' });
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) =>
      resolve({ kind: 'refused', reason }),
    );
  });
  return { doc, answer };
}

function vetoUnloads(server: InspectableServer, documentName: string) {
  let active = true;
  let refusals = 0;
  server.hocuspocus.configuration.extensions.push({
    async beforeUnloadDocument({ document }) {
      if (document.name !== documentName || !active) return;
      refusals += 1;
      throw new Error(`${documentName} refuses to unload`);
    },
  });
  return {
    refusals: () => refusals,
    stop: () => {
      active = false;
    },
  };
}

type RetirementReport = {
  readonly pendingRetirements?: {
    readonly blocked: readonly { readonly name: string; readonly attempts: number }[];
  };
};

function attemptsOf(pass: RetirementReport, name: string): number {
  const block = pass.pendingRetirements?.blocked.find((entry) => entry.name === name);
  if (block === undefined) throw new Error(`${name} is not a pending retirement`);
  return block.attempts;
}

function lifetimeOf(server: InspectableServer, documentName: string) {
  const document = server.hocuspocus.documents.get(documentName);
  const lifetimes = server.localBrain?.storage.collaborationPersistence.residentLifetimes;
  if (document === undefined || lifetimes === undefined)
    throw new Error(`no resident lifetime for ${documentName}`);
  const binding = lifetimes.binding(document, documentName);
  return binding.kind === 'current' || binding.kind === 'ended' ? binding.lifetime : undefined;
}

test('a vetoed retirement is reported, stays unattachable and is retried by every pass until a pass after the veto retires it', async () => {
  const server = await startVetoServer('A\n');
  const registry = server.localBrain?.storage.docRegistry;
  const files = server.localBrain?.files;
  const lifetimes = server.localBrain?.storage.collaborationPersistence.residentLifetimes;
  if (registry === undefined || files === undefined || lifetimes === undefined)
    throw new Error('the store-backed host exposes no local project');
  const originalId = registry.idForPath('page.md');
  if (originalId === undefined) throw new Error('page has no document id');

  const tab = await createTestClient(server.port, 'page.md', {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  registerCleanup(() => tab.cleanup());
  const resident = server.hocuspocus.documents.get('page.md');
  if (resident === undefined) throw new Error('the open tab left no resident');
  const originalLifetime = lifetimeOf(server, 'page.md');
  expect(originalLifetime).toMatchObject({ docId: originalId });

  const veto = vetoUnloads(server, 'page.md');
  rmSync(join(server.contentDir, 'page.md'));
  const vetoed = await files.reconcile();

  expect(veto.refusals()).toBeGreaterThanOrEqual(1);
  expect(vetoed.pendingRetirements?.retired).toEqual([]);
  expect(vetoed.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({
      name: 'page.md',
      docId: originalId,
      epoch: originalLifetime?.epoch,
      reason: 'veto',
    }),
  ]);
  expect(attemptsOf(vetoed, 'page.md')).toBeGreaterThanOrEqual(1);
  expect(registry.idForPath('page.md')).toBeUndefined();
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);
  expect(lifetimes.binding(resident, 'page.md').kind).toBe('ended');
  expect(await subscribe(server, 'page.md').answer).toEqual({
    kind: 'refused',
    reason: 'doc-deleted',
  });

  const retried = await files.reconcile();
  expect(retried.pendingRetirements?.retired).toEqual([]);
  expect(retried.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId }),
  ]);
  expect(attemptsOf(retried, 'page.md')).toBeGreaterThan(attemptsOf(vetoed, 'page.md'));
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);

  const retriedAgain = await files.reconcile();
  expect(retriedAgain.pendingRetirements?.retired).toEqual([]);
  expect(retriedAgain.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId }),
  ]);
  expect(attemptsOf(retriedAgain, 'page.md')).toBeGreaterThan(attemptsOf(retried, 'page.md'));
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);

  await expect(files.flushDocuments([originalId])).rejects.toThrow(
    /retirement is pending \(retried by the next file sync pass\): page\.md/,
  );
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    /retirement is pending \(retried by the next file sync pass\): page\.md/,
  );

  veto.stop();
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  const lifted = await files.reconcile();
  expect(lifted.pendingRetirements?.blocked).toEqual([]);
  expect(server.hocuspocus.documents.get('page.md')).not.toBe(resident);
  expect(resident.isDestroyed).toBe(true);

  tab.provider.destroy();
  writeFileSync(join(server.contentDir, 'page.md'), 'B\n');
  const recreated = await files.reconcile();
  expect(recreated.pendingRetirements).toEqual({ retired: [], blocked: [] });
  const recreatedId = registry.idForPath('page.md');
  if (recreatedId === undefined) throw new Error('the recreated page has no document id');
  expect(recreatedId).not.toBe(originalId);

  const fresh = subscribe(server, 'page.md');
  expect(await fresh.answer).toEqual({ kind: 'synced' });
  expect(fresh.doc.getText('source').toString()).toBe('B\n');
  const page = server.hocuspocus.documents.get('page.md');
  expect(page).not.toBe(resident);
  expect(page?.isDestroyed).toBe(false);
  expect(registry.idForPath('page.md')).toBe(recreatedId);

  const after = await files.reconcile();
  expect(after.pendingRetirements).toEqual({ retired: [], blocked: [] });
  expect(server.hocuspocus.documents.get('page.md')).toBe(page);
  expect(page?.isDestroyed).toBe(false);
  expect(page?.getMap('lifecycle').get('status')).toBeUndefined();
});

test('a retirement vetoed every time stays reported and blocked without destruction or a false cleanup', async () => {
  const server = await startVetoServer('A\n');
  const registry = server.localBrain?.storage.docRegistry;
  const files = server.localBrain?.files;
  const lifetimes = server.localBrain?.storage.collaborationPersistence.residentLifetimes;
  if (registry === undefined || files === undefined || lifetimes === undefined)
    throw new Error('the store-backed host exposes no local project');
  const originalId = registry.idForPath('page.md');
  if (originalId === undefined) throw new Error('page has no document id');

  const tab = await createTestClient(server.port, 'page.md', {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  registerCleanup(() => tab.cleanup());
  const resident = server.hocuspocus.documents.get('page.md');
  if (resident === undefined) throw new Error('the open tab left no resident');

  const veto = vetoUnloads(server, 'page.md');
  rmSync(join(server.contentDir, 'page.md'));
  const first = await files.reconcile();
  expect(veto.refusals()).toBeGreaterThanOrEqual(1);
  expect(first.pendingRetirements?.retired).toEqual([]);
  expect(first.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId, reason: 'veto' }),
  ]);
  expect(attemptsOf(first, 'page.md')).toBeGreaterThanOrEqual(1);

  writeFileSync(join(server.contentDir, 'later.md'), 'later\n');
  const progressed = await files.reconcile();
  expect(progressed.namespaceChanges).toEqual([]);
  expect(registry.idForPath('later.md')).toEqual(expect.any(String));
  expect(progressed.pendingRetirements?.retired).toEqual([]);
  expect(progressed.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId }),
  ]);
  expect(attemptsOf(progressed, 'page.md')).toBeGreaterThan(attemptsOf(first, 'page.md'));

  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);
  expect(resident.getConnectionsCount()).toBe(0);
  expect(lifetimes.binding(resident, 'page.md').kind).toBe('ended');
  expect(await subscribe(server, 'page.md').answer).toEqual({
    kind: 'refused',
    reason: 'doc-deleted',
  });
  expect(await subscribe(server, 'later.md').answer).toEqual({ kind: 'synced' });

  const third = await files.reconcile();
  expect(third.pendingRetirements?.retired).toEqual([]);
  expect(third.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId }),
  ]);
  expect(attemptsOf(third, 'page.md')).toBeGreaterThan(attemptsOf(progressed, 'page.md'));
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);
  expect(veto.refusals()).toBeGreaterThanOrEqual(2);
});
