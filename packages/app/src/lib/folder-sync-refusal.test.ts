import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, describe, expect, test } from 'vitest';
import { folderSyncPausedMessage } from './folder-sync-refusal';
import { setFolderSync } from './folder-sync-store';

const SERVER_TEXT = 'Server English that the app must not show.';

function pausedRefusal(): Error {
  return Object.assign(new Error(SERVER_TEXT), {
    data: { type: 'urn:openknowledge:error:sync-not-active', reason: 'conflict' },
  });
}

function paused(pauses: Extract<FolderSync, { kind: 'paused' }>['pauses']): FolderSync {
  return {
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    pauses,
    action: 'switch',
  };
}

afterEach(() => {
  setFolderSync(undefined);
});

describe('folderSyncPausedMessage', () => {
  test('a paused refusal reads the pause the app holds, not the server text', () => {
    setFolderSync(
      paused([{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }]),
    );
    expect(folderSyncPausedMessage(pausedRefusal())).toBe(
      'Folder sync is paused. The folder is on feature; this brain syncs from main.',
    );
  });

  test('every pause is named, with a nested repository by its path', () => {
    setFolderSync(
      paused([
        { kind: 'ref_missing', path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
        { kind: 'busy', path: 'docs', lockedBranch: 'main', checkedOutBranch: 'main' },
      ]),
    );
    expect(folderSyncPausedMessage(pausedRefusal())).toBe(
      'Folder sync is paused. main no longer exists. The repository at docs has a Git operation in progress, such as a merge or rebase. Sync resumes when it ends.',
    );
  });

  test('a pause this version does not know adds no sentence of its own', () => {
    setFolderSync(
      paused([
        { kind: 'sparse-checkout', path: 'docs', lockedBranch: 'main', checkedOutBranch: 'main' },
        { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' },
      ]),
    );
    expect(folderSyncPausedMessage(pausedRefusal())).toBe(
      'Folder sync is paused. The folder is on feature; this brain syncs from main.',
    );
  });

  test('an unreadable lock record gives its own sentence', () => {
    setFolderSync(
      paused([
        { kind: 'lock_unreadable', path: '', lockedBranch: null, checkedOutBranch: 'feature' },
      ]),
    );
    expect(folderSyncPausedMessage(pausedRefusal())).toBe(
      "Sync is paused. This brain's record of which branch it syncs from can't be read.",
    );
  });

  test('a refusal that arrives before the app hears of the pause says only that sync is paused', () => {
    expect(folderSyncPausedMessage(pausedRefusal())).toBe('Folder sync is paused.');
  });

  test('a Git operation refusal that arrives before the app hears of the pause says sync is paused', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://local.example.test',
      validation: 'except-outputs',
      fetch: async () =>
        Response.json(
          { defined: true, code: 'GIT_OPERATION_IN_PROGRESS', message: SERVER_TEXT },
          { status: 409 },
        ),
    });
    const refused = await api.brains.settings
      .update({
        brainId: '11111111-1111-4111-8111-111111111111',
        reset: ['content.attachmentFolderPath'],
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(folderSyncPausedMessage(refused)).toBe('Folder sync is paused.');
  });

  test('a paused refusal wrapped by a caller is still recognized', () => {
    expect(folderSyncPausedMessage(new Error('wrapper', { cause: pausedRefusal() }))).toBe(
      'Folder sync is paused.',
    );
  });

  test('another refusal is not a pause', () => {
    const busy = Object.assign(new Error('busy'), {
      data: { type: 'urn:openknowledge:error:brain-busy' },
    });
    expect(folderSyncPausedMessage(busy)).toBeUndefined();
  });
});
