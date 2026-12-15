import {
  ALL_FILE_OPS_CAPABILITIES,
  FILE_OP_CAPABILITY_KEYS,
  type FileOpsCapabilities,
} from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  BRAIN_SERVER_FACTS,
  leaveBrowserBrain,
  serveBrainServerReads,
  showBrowserBrain,
} from '@/test-utils/brain-server-reads.test-helper';
import type { ProviderPool } from '../editor/provider-pool';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import {
  __resetFileOpsCapabilityStoreForTests,
  fileOpsWaitForSetup,
  getFileOpsCapabilities,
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
  test('publishes per-verb changes and ignores an equal snapshot', () => {
    let notifications = 0;
    const unsubscribe = subscribeToFileOpsCapabilities(() => {
      notifications += 1;
    });

    setFileOpsCapabilities(STORE_FILE_OPS);
    expect(getFileOpsCapabilities()).toEqual(STORE_FILE_OPS);
    expect(notifications).toBe(1);

    setFileOpsCapabilities({ ...STORE_FILE_OPS });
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

test('a brain server that takes no uploads offers every other file operation', async () => {
  showBrowserBrain();
  onTestFinished(leaveBrowserBrain);
  serveBrainServerReads({ server: { serves: { ...BRAIN_SERVER_FACTS.serves, uploads: false } } });
  await refreshServerInfo({
    setExpectedServerInstanceId: () => {},
    setRecoveryDocumentCreation: () => {},
    observeDiskAckBatch: () => {},
  } as unknown as ProviderPool);
  expect(getFileOpsCapabilities()).toEqual({ ...ALL_FILE_OPS_CAPABILITIES, upload: false });
});
