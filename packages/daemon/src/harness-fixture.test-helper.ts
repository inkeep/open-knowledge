import { join } from 'node:path';
import { FSWatcher } from 'chokidar';
import { onTestFinished, vi } from 'vitest';
import { pollUntil } from '../../app/tests/integration/test-harness.ts';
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
