import {
  ALL_FILE_OPS_CAPABILITIES,
  FILE_OP_CAPABILITY_KEYS,
  type FileOpsCapabilities,
} from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ProviderPool } from '../editor/provider-pool';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import {
  __resetFileOpsCapabilityStoreForTests,
  fileOpsWaitForSetup,
  getFileOpsCapabilities,
  inferLegacyFileOpsCapabilities,
  setFileOpsCapabilities,
  subscribeToFileOpsCapabilities,
} from './file-ops-capability-store';
import { presentPendingBrain } from './pending-brain-presentation';
import { refreshServerInfo } from './server-info-refresh';
import { __resetStoresWrittenByServerInfoForTests } from './server-info-refresh.test-helper';

vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitDocumentsChanged: vi.fn(),
}));

const STORE_FILE_OPS: FileOpsCapabilities = {
  createPage: true,
  createFolder: true,
  rename: true,
  delete: true,
  duplicate: true,
  upload: false,
};

beforeEach(() => {
  __resetFileOpsCapabilityStoreForTests();
});

afterEach(() => {
  presentPendingBrain(null);
  resetAppUpdateRequiredForTests();
  __resetStoresWrittenByServerInfoForTests();
});

describe('file operation capability store', () => {
  test('legacy disk and store responses infer the old behavior', () => {
    expect(inferLegacyFileOpsCapabilities(false)).toMatchObject({
      createPage: true,
      duplicate: true,
      upload: true,
      assetDuplicate: true,
    });
    expect(inferLegacyFileOpsCapabilities(true)).toMatchObject({
      createPage: true,
      duplicate: false,
      upload: false,
      assetDuplicate: false,
    });
  });

  test('publishes per-verb changes and ignores an equal snapshot', () => {
    let notifications = 0;
    const unsubscribe = subscribeToFileOpsCapabilities(() => {
      notifications += 1;
    });

    setFileOpsCapabilities(STORE_FILE_OPS, true);
    expect(getFileOpsCapabilities()).toEqual(STORE_FILE_OPS);
    expect(notifications).toBe(1);

    setFileOpsCapabilities({ ...STORE_FILE_OPS }, true);
    expect(notifications).toBe(1);

    unsubscribe();
  });
});

describe('while a Brain is being set up', () => {
  test('only creating, renaming and deleting pages stay on, and every verb comes back when setup finishes', () => {
    const heard: boolean[] = [];
    const unsubscribe = subscribeToFileOpsCapabilities(() => {
      heard.push(getFileOpsCapabilities().upload);
    });

    presentPendingBrain('brain-being-set-up');
    expect(getFileOpsCapabilities()).toEqual({
      createPage: true,
      createFolder: false,
      rename: true,
      delete: true,
      duplicate: false,
      upload: false,
      assetRename: false,
      assetDelete: false,
      assetDuplicate: false,
    });
    expect(getFileOpsCapabilities()).toBe(getFileOpsCapabilities());

    presentPendingBrain(null);
    unsubscribe();
    expect(getFileOpsCapabilities()).toEqual(ALL_FILE_OPS_CAPABILITIES);
    expect(heard).toEqual([false, true]);
  });

  test('once the app needs an update, every file operation is off and uploads are no longer said to wait for setup', () => {
    presentPendingBrain('brain-being-set-up');
    expect(fileOpsWaitForSetup()).toBe(true);

    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
    expect(getFileOpsCapabilities()).toEqual(
      Object.fromEntries(FILE_OP_CAPABILITY_KEYS.map((key) => [key, false])),
    );
    expect(fileOpsWaitForSetup()).toBe(false);
  });
});

describe('refreshServerInfo dispatches file operation capabilities into the store', () => {
  const pool = {
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
  } as unknown as ProviderPool;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockServerInfo(body: Record<string, unknown>): void {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ) as never;
  }

  test('uses the advertised per-verb object', async () => {
    mockServerInfo({
      serverInstanceId: 'srv-1',
      storeOwnsDocIdentity: true,
      fileOps: STORE_FILE_OPS,
    });
    await refreshServerInfo(pool, '');
    expect(getFileOpsCapabilities()).toEqual(STORE_FILE_OPS);
  });

  test('asset duplicate is granted only by a server that sends it', async () => {
    const { assetDuplicate: _omitted, ...predatesAssetDuplicate } = ALL_FILE_OPS_CAPABILITIES;
    mockServerInfo({ serverInstanceId: 'srv-1', fileOps: predatesAssetDuplicate });
    await refreshServerInfo(pool, '');
    expect(getFileOpsCapabilities().duplicate).toBe(true);
    expect(getFileOpsCapabilities().assetDuplicate).not.toBe(true);

    mockServerInfo({
      serverInstanceId: 'srv-1',
      fileOps: { ...predatesAssetDuplicate, assetDuplicate: true },
    });
    await refreshServerInfo(pool, '');
    expect(getFileOpsCapabilities().assetDuplicate).toBe(true);
  });

  test('an envelope that still carries assets, trash and renameRewritesLinks publishes the same verbs as one that omits them', async () => {
    const publishedVerbs = async (fileOps: FileOpsCapabilities) => {
      __resetFileOpsCapabilityStoreForTests();
      mockServerInfo({ serverInstanceId: 'srv-1', storeOwnsDocIdentity: true, fileOps });
      await refreshServerInfo(pool, '');
      const published = getFileOpsCapabilities();
      return Object.fromEntries(FILE_OP_CAPABILITY_KEYS.map((key) => [key, published[key]]));
    };
    const carriesRetiredKeys = {
      ...STORE_FILE_OPS,
      renameRewritesLinks: false,
      trash: false,
      assets: true,
    };

    expect(await publishedVerbs(STORE_FILE_OPS)).toEqual(STORE_FILE_OPS);
    expect(await publishedVerbs(carriesRetiredKeys)).toEqual(STORE_FILE_OPS);
  });

  test('infers the legacy store behavior when fileOps is absent', async () => {
    mockServerInfo({ serverInstanceId: 'srv-1', storeOwnsDocIdentity: true });
    await refreshServerInfo(pool, '');
    expect(getFileOpsCapabilities()).toMatchObject({
      duplicate: false,
      rename: true,
      delete: true,
    });
  });
});
