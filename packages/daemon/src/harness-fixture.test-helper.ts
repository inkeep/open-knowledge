import { join } from 'node:path';
import { AgentWriteMdSuccessSchema, DocumentContentSchema } from '@inkeep/openknowledge-core';
import { warningsField } from '@inkeep/openknowledge-core/public-api';
import { type FileEntry, FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { FSWatcher } from 'chokidar';
import { expect, onTestFinished, vi } from 'vitest';
import {
  agentWriteMdRequest,
  createPageRequest,
  getServerState,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { listedDocumentName } from './asset-http.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonTransport } from './transport.ts';

const UPLOAD_ROUTE = /\/v1\/brains\/[^/]+\/uploads(\/|$)/;

export function transportToHostWithoutUploads(
  transport: DaemonTransport = { fetch: (input, init) => globalThis.fetch(input, init) },
): DaemonTransport {
  return {
    ...transport,
    fetch: async (input, init) => {
      const { pathname } = new URL(input);
      if (UPLOAD_ROUTE.test(pathname))
        return Response.json(
          { type: 'urn:openknowledge:error:not-found', title: 'API endpoint not found.' },
          { status: 404 },
        );
      const response = await transport.fetch(input, init);
      if (!pathname.endsWith('/server') || !response.ok) return response;
      const info = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...info, uploadLimits: null });
    },
  };
}

export async function seedCloudDocument(
  server: TestServer,
  docName: string,
  markdown: string,
): Promise<void> {
  const created = await createPageRequest(server, { path: `${docName}.md` });
  if (!created.ok)
    throw new Error(`Fixture creation failed: ${created.status} ${await created.text()}`);
  expect(await created.json()).toMatchObject({ document: { path: `${docName}.md` } });
  const written = await agentWriteMdRequest(server, { docName, markdown, position: 'replace' });
  if (!written.ok)
    throw new Error(`Fixture seed failed: ${written.status} ${await written.text()}`);
  AgentWriteMdSuccessSchema.extend({ warnings: warningsField }).parse(await written.json());
  expect(await listBrainEntries(server.baseUrl)).toContainEqual(
    expect.objectContaining({ kind: 'document', path: `${docName}.md` }),
  );
  expect(getServerState(server, docName)?.ytext.toString()).toBe(markdown);
}

export async function cloudDocumentText(baseUrl: string, docName: string): Promise<string | null> {
  const entry = (await listBrainEntries(baseUrl)).find(
    (listed) =>
      listed.kind === 'document' &&
      listedDocumentName(listed.path, listed.documentType) === docName,
  );
  if (entry === undefined) return null;
  return readCloudDocumentText(baseUrl, entry.path);
}

async function readCloudDocumentText(baseUrl: string, path: string): Promise<string | null> {
  const response = await fetch(
    `${baseUrl}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok)
    throw new Error(`Reading ${path} failed: ${response.status} ${await response.text()}`);
  return DocumentContentSchema.parse(await response.json()).content;
}

export async function cloudDocumentsMatch(
  baseUrl: string,
  expected: Iterable<readonly [string, string]>,
): Promise<boolean> {
  const documents = [...expected];
  if (documents.length === 0) return true;
  const entries = await listBrainEntries(baseUrl);
  for (const [docName, text] of documents) {
    const entry = entries.find(
      (listed) =>
        listed.kind === 'document' &&
        listedDocumentName(listed.path, listed.documentType) === docName,
    );
    if (entry === undefined || (await readCloudDocumentText(baseUrl, entry.path)) !== text)
      return false;
  }
  return true;
}

export async function cloudDocumentsAbsent(
  baseUrl: string,
  docNames: Iterable<string>,
): Promise<string[]> {
  const absent: string[] = [];
  for (const docName of docNames) {
    if ((await cloudDocumentText(baseUrl, docName)) === null) absent.push(docName);
  }
  return absent;
}

export async function listBrainEntries(baseUrl: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ recursive: 'true', limit: '5000' });
    if (cursor !== null) query.set('cursor', cursor);
    const listed = await fetch(`${baseUrl}/v1/brains/local/files?${query}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    if (!listed.ok)
      throw new Error(`Fixture listing failed: ${listed.status} ${await listed.text()}`);
    const page = FilePageSchema.parse(await listed.json());
    entries.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return entries;
}

export async function listCloudDocNames(baseUrl: string): Promise<string[]> {
  return (await listBrainEntries(baseUrl)).flatMap((entry) =>
    entry.kind === 'document'
      ? [listedDocumentName(entry.path, entry.documentType) ?? entry.path]
      : [],
  );
}

export function isBrainListing(input: string): boolean {
  return /\/v1\/brains\/[^/]+\/files$/.test(new URL(input).pathname);
}

export interface ListingPage extends Record<string, unknown> {
  readonly items: Array<Record<string, unknown>>;
}

export async function rewriteListingPage(
  response: Response,
  rewrite: (page: ListingPage) => unknown,
): Promise<Response> {
  if (!response.ok) return response;
  const page = (await response.json()) as ListingPage;
  return Response.json(rewrite(page));
}

const actualWatcherAdd = FSWatcher.prototype.add;

export function watcherNotifications(folder: string) {
  let watcher: FSWatcher | undefined;
  const spy = vi.spyOn(FSWatcher.prototype, 'add').mockImplementation(function (
    this: FSWatcher,
    ...args
  ) {
    if (args[0] === folder) watcher = this;
    return actualWatcherAdd.apply(this, args);
  });
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    spy.mockRestore();
  };
  onTestFinished(restore);
  return {
    tracks(fileName: string): boolean {
      return watcher?.getWatched()[folder]?.includes(fileName) ?? false;
    },
    notify(kind: 'add' | 'change', absPath: string): void {
      if (watcher === undefined) throw new Error('Fixture watcher was not acquired');
      if (!watcher.emit(kind, absPath))
        throw new Error('Fixture watcher has no notification handler');
    },
    async stop(): Promise<void> {
      if (watcher === undefined) throw new Error('Fixture watcher was not acquired');
      await watcher.close();
    },
    restore,
  };
}

interface SettlingCoordinator {
  handleBatch(batch: readonly []): Promise<void>;
  settlingDetail(): { readonly generation: number; readonly pendingRelevance: number };
  readonly settled: Promise<void>;
}

export async function settleFolder(coordinator: SettlingCoordinator, timeoutMs = 15_000) {
  await coordinator.handleBatch([]);
  let last = -1;
  await pollUntil(
    () => {
      const detail = coordinator.settlingDetail();
      const stable = detail.generation === last && detail.pendingRelevance === 0;
      last = detail.generation;
      return stable;
    },
    timeoutMs,
    250,
  );
  await coordinator.settled;
}

export function leavePushUnconfirmed(stateDir: string, workspaceId: string, relPath: string): void {
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    const mapping = custody.findMappingByPath(workspaceId, relPath);
    if (mapping === null) throw new Error(`${relPath} has no mapping to recover`);
    custody.unackedPushesFor(workspaceId).note(mapping.docId);
  } finally {
    custody.close();
  }
}
