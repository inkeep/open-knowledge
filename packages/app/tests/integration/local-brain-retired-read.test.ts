import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import { afterEach, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  createInspectableServer,
  createTestClient,
  fetchDocumentContent,
  fetchForwardLinks,
  type InspectableServer,
} from './test-harness.ts';

const ORIGINAL = '# Original page\n\nOld body.\n';
const REPLACEMENT = '# Replacement page\n\nNew body.\n';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

async function startServer(
  contents: string,
  extras: Readonly<Record<string, string>> = {},
): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-retired-read-')));
  registerCleanup(() => rmSync(contentDir, { recursive: true, force: true }));
  writeFileSync(join(contentDir, 'page.md'), contents);
  for (const [name, body] of Object.entries(extras)) writeFileSync(join(contentDir, name), body);
  const server = await createInspectableServer({ contentDir });
  registerCleanup(() => server.shutdown());
  return server;
}

function vetoUnloads(server: InspectableServer, documentName: string) {
  let refusals = 0;
  server.hocuspocus.configuration.extensions.push({
    async beforeUnloadDocument({ document }) {
      if (document.name !== documentName) return;
      refusals += 1;
      throw new Error(`${documentName} refuses to unload`);
    },
  });
  return () => refusals;
}

function lifetimeOf(server: InspectableServer, documentName: string) {
  const document = server.hocuspocus.documents.get(documentName);
  const lifetimes = server.localBrain?.storage.collaborationPersistence.residentLifetimes;
  if (document === undefined || lifetimes === undefined)
    throw new Error(`no resident lifetime for ${documentName}`);
  const binding = lifetimes.binding(document, documentName);
  return binding.kind === 'current' || binding.kind === 'ended' ? binding.lifetime : undefined;
}

interface ReadAnswer {
  readonly status: number;
  readonly content?: string;
  readonly documentId?: string;
}

async function readContent(server: InspectableServer, path: string): Promise<ReadAnswer> {
  const response = await fetchDocumentContent(server.port, path);
  if (response.status !== 200) return { status: response.status };
  const { content, document } = DocumentContentSchema.parse(await response.json());
  return { status: response.status, content, documentId: document.id };
}

test('a read never answers from a retired resident once its name holds a replacement lifetime', async () => {
  const server = await startServer(ORIGINAL);
  const registry = server.localBrain?.storage.docRegistry;
  const files = server.localBrain?.files;
  const persistence = server.localBrain?.storage.collaborationPersistence;
  const lifetimes = persistence?.residentLifetimes;
  if (registry === undefined || files === undefined || persistence === undefined)
    throw new Error('the store-backed host exposes no local project');
  if (lifetimes === undefined) throw new Error('the host has no resident lifetimes');
  const originalId = registry.idForPath('page.md');
  if (originalId === undefined) throw new Error('page has no document id');

  const tab = await createTestClient(server.port, 'page.md', {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  registerCleanup(() => tab.cleanup());
  const resident = server.hocuspocus.documents.get('page.md');
  if (resident === undefined) throw new Error('the open tab left no resident');
  expect(lifetimeOf(server, 'page.md')).toMatchObject({ docId: originalId });

  expect(await readContent(server, 'page.md')).toEqual({
    status: 200,
    content: ORIGINAL,
    documentId: originalId,
  });

  const refusals = vetoUnloads(server, 'page.md');
  rmSync(join(server.contentDir, 'page.md'));
  const deleted = await files.reconcile();
  expect(refusals()).toBeGreaterThanOrEqual(1);
  expect(deleted.pendingRetirements?.blocked).toEqual([
    expect.objectContaining({ name: 'page.md', docId: originalId, reason: 'veto' }),
  ]);
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(lifetimes.binding(resident, 'page.md').kind).toBe('ended');
  expect(registry.idForPath('page.md')).toBeUndefined();

  expect(await readContent(server, 'page.md')).toEqual({ status: 404 });

  writeFileSync(join(server.contentDir, 'page.md'), REPLACEMENT);
  await files.reconcile().catch(() => undefined);
  const replacementId = registry.idForPath('page.md');
  if (replacementId === undefined) throw new Error('the replacement has no document id');
  expect(replacementId).not.toBe(originalId);
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  expect(resident.isDestroyed).toBe(false);
  expect(resident.getText('source').toString()).toBe(ORIGINAL);
  const stored = await persistence.readStoredHead('page.md');
  expect(stored.ok ? stored.content : undefined).toBe(REPLACEMENT);

  const answer = await readContent(server, 'page.md');
  expect(answer).toEqual({ status: 200, content: REPLACEMENT, documentId: replacementId });
  expect(answer.content).not.toBe(ORIGINAL);
});

async function forwardLinksOf(server: InspectableServer, path: string): Promise<string[]> {
  const response = await fetchForwardLinks(`http://127.0.0.1:${server.port}`, path);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    items: readonly { readonly kind: string; readonly target?: string }[];
  };
  return body.items.flatMap((link) =>
    link.kind === 'document' && link.target ? [link.target] : [],
  );
}

const LINKED_ORIGINAL = '# Original page\n\nSee [old](old-target.md).\n';
const LINKED_REPLACEMENT = '# Replacement page\n\nSee [new](new-target.md).\n';

test('a warmed link graph reads the replacement stored head for a replaced name and never the retired resident', async () => {
  const server = await startServer(LINKED_ORIGINAL, {
    'old-target.md': '# Old target\n',
    'new-target.md': '# New target\n',
  });
  const registry = server.localBrain?.storage.docRegistry;
  const files = server.localBrain?.files;
  const persistence = server.localBrain?.storage.collaborationPersistence;
  if (registry === undefined || files === undefined || persistence === undefined)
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

  expect(await forwardLinksOf(server, 'page.md')).toEqual(['old-target.md']);

  vetoUnloads(server, 'page.md');
  rmSync(join(server.contentDir, 'page.md'));
  await files.reconcile();
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);

  writeFileSync(join(server.contentDir, 'page.md'), LINKED_REPLACEMENT);
  await files.reconcile().catch(() => undefined);
  const replacementId = registry.idForPath('page.md');
  if (replacementId === undefined) throw new Error('the replacement has no document id');
  expect(replacementId).not.toBe(originalId);
  expect(server.hocuspocus.documents.get('page.md')).toBe(resident);
  const stored = await persistence.readStoredHead('page.md');
  expect(stored.ok ? stored.content : undefined).toBe(LINKED_REPLACEMENT);
  await server.settleLocalFiles();
  const rescanned = await fetch(`http://127.0.0.1:${server.port}/api/test-rescan-backlinks`, {
    method: 'POST',
  });
  expect(rescanned.status).toBe(200);

  expect(await forwardLinksOf(server, 'page.md')).toEqual(['new-target.md']);
});
