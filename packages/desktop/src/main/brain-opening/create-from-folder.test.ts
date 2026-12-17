import {
  FOLDER_SYNC_REFUSAL_CODES,
  type FolderSyncBrain,
  type FolderSyncRefusalCode,
  type FolderSyncReply,
} from '@inkeep/openknowledge-core/server';
import { CREATE_FROM_FOLDER_REFUSALS } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import { readCreateFromFolderReply } from './create-from-folder.ts';

const BRAIN: FolderSyncBrain = {
  id: '0195ca00-0000-7000-8000-0000000000a1',
  name: 'Trip journal',
  alias: 'trip-journal',
  qualifiedName: 'acme/trip-journal',
  url: 'https://cloud.example.com',
};
const FOLDER = '/demo/Field notes';

function bound(result: 'synced' | 'syncing'): FolderSyncReply {
  return {
    kind: 'report',
    report: {
      result,
      created: true,
      brain: BRAIN,
      folder: FOLDER,
      phase: null,
      pending: 0,
      next: '',
    },
  };
}

function madeNotSynced(code: string): FolderSyncReply {
  return {
    kind: 'report',
    report: {
      result: 'created-not-synced',
      created: true,
      brain: BRAIN,
      folder: FOLDER,
      failure: { code, message: 'm' },
      retry: {
        command: 'open-knowledge-cloud brains create_from_folder',
        op: {
          kind: 'create_from_folder',
          folder: FOLDER,
          name: 'Trip journal',
          alias: 'trip-journal',
          workspaceId: 'org-acme',
          uploadConsent: true,
        },
      },
      next: '',
    },
  };
}

function refusal(code: FolderSyncRefusalCode): FolderSyncReply {
  return { kind: 'refused', code, message: 'm', retryable: false };
}

const CONSENT: FolderSyncReply = {
  kind: 'refused',
  code: 'upload-consent-required',
  message: 'The folder has 3 files.',
  retryable: false,
  files: 3,
  bytes: 32_841,
  countComplete: true,
  uploadTo: 'a new Cloud brain in the workspace Acme',
};

describe('what the dialog hears back from the background process', () => {
  test('a folder with files asks for consent with the count and size the background process measured', () => {
    expect(readCreateFromFolderReply(CONSENT)?.answer).toEqual({
      kind: 'consent-needed',
      files: 3,
      bytes: 32_841,
      countComplete: true,
    });
  });

  test('a consent refusal that does not carry the count, the size and whether the count is complete asks the person to try again', () => {
    const { countComplete: _countComplete, ...withoutCompleteness } = CONSENT;
    expect(readCreateFromFolderReply(withoutCompleteness)?.answer).toEqual({
      kind: 'refused',
      reason: 'try-again',
    });
  });

  test.each(['synced', 'syncing'] as const)(
    'a brain that was made and bound (%s) is where the window goes',
    (result) => {
      expect(readCreateFromFolderReply(bound(result))).toEqual({
        answer: {
          kind: 'created',
          brain: { host: 'cloud', server: 'https://cloud.example.com', brainId: BRAIN.id },
        },
        host: { result, brainId: BRAIN.id },
      });
    },
  );

  test('a bound brain that is blocked is still where the window goes', () => {
    const blocked: FolderSyncReply = {
      kind: 'report',
      report: {
        result: 'blocked',
        blocked: { code: 'review-pending', message: 'm' },
        created: true,
        brain: BRAIN,
        folder: FOLDER,
        phase: null,
        pending: 0,
        next: '',
      },
    };
    expect(readCreateFromFolderReply(blocked)?.answer.kind).toBe('created');
  });

  test.each([
    ['brain-not-ready', 'try-again'],
    ['git-branches-required', 'git-branches'],
    ['cloud-sign-in-required', 'sign-in'],
  ] as const)(
    'a brain made but not synced because of %s says the brain was made, with the reason %s',
    (code, reason) => {
      expect(readCreateFromFolderReply(madeNotSynced(code))).toEqual({
        answer: { kind: 'made-not-syncing', reason },
        host: { result: 'created-not-synced', brainId: BRAIN.id, failureCode: code },
      });
    },
  );

  test.each([
    ['already-bound', 'folder-in-use'],
    ['inside-brain', 'folder-in-use'],
    ['folder-missing', 'folder-gone'],
    ['unsafe-location', 'folder-not-supported'],
    ['git-branches-required', 'git-branches'],
    ['cloud-sign-in-required', 'sign-in'],
    ['brain-action-permission', 'no-permission'],
    ['cloud-unavailable', 'try-again'],
    ['client-outdated', 'update-app'],
  ] as const)('the refusal %s reads as %s', (code, reason) => {
    expect(readCreateFromFolderReply(refusal(code))).toEqual({
      answer: { kind: 'refused', reason },
      host: { code },
    });
  });

  test('every refusal the background process can send has a reason the dialog can word', () => {
    for (const code of FOLDER_SYNC_REFUSAL_CODES) {
      const answer = readCreateFromFolderReply(refusal(code))?.answer;
      if (answer?.kind !== 'refused') throw new Error(`${code} did not read as a refusal`);
      expect(CREATE_FROM_FOLDER_REFUSALS).toContain(answer.reason);
    }
  });

  test('a refusal code this app does not know asks the person to try again', () => {
    expect(
      readCreateFromFolderReply({ kind: 'refused', code: 'from-a-newer-host' })?.answer,
    ).toEqual({ kind: 'refused', reason: 'try-again' });
  });

  test('an answer in a shape this app cannot read is reported as unreadable', () => {
    expect(readCreateFromFolderReply(null)).toBeUndefined();
    expect(
      readCreateFromFolderReply({ kind: 'report', report: { result: 'synced' } }),
    ).toBeUndefined();
    expect(
      readCreateFromFolderReply({
        kind: 'report',
        report: { result: 'synced', brain: { ...BRAIN, url: 'not an address' } },
      }),
    ).toBeUndefined();
  });
});
