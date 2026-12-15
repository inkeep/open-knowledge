import type {
  CloudFolderActivityRow,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import { folderNoticeWaiting, infoRowCopy, unseenNoticeCount } from './cloud-folder-attention';
import { i18n } from './i18n';

beforeAll(() => {
  i18n.activate('en');
});

function row(overrides: Partial<CloudFolderActivityRow>): CloudFolderActivityRow {
  return {
    id: 'row-1',
    path: 'notes/today.md',
    kind: 'info',
    at: 1,
    detail: null,
    reason: 'delete-lost-to-edit',
    unseen: false,
    ...overrides,
  };
}

function linked(activity: readonly CloudFolderActivityRow[]): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/acme/field-notes',
    folder: '/Users/sam/OpenKnowledge/Acme/Field notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: activity.filter((entry) => entry.unseen).length,
    activity,
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
  };
}

describe('whether a notice waits for the person', () => {
  test('a folder with no notices has nothing waiting', () => {
    expect(folderNoticeWaiting(linked([]))).toBe(false);
  });

  test('an unseen notice about a decision on a file waits until it is seen', () => {
    expect(folderNoticeWaiting(linked([row({ unseen: true })]))).toBe(true);
    expect(folderNoticeWaiting(linked([row({ unseen: false })]))).toBe(false);
  });

  test('an unseen error notice waits', () => {
    expect(folderNoticeWaiting(linked([row({ kind: 'error', reason: null, unseen: true })]))).toBe(
      true,
    );
  });

  test.each(['reached-cloud', 'downloaded', 'syncing', 'created-locally', 'stuck'] as const)(
    'an unseen routine %s row is not a notice and waits for nothing',
    (kind) => {
      expect(folderNoticeWaiting(linked([row({ kind, reason: null, unseen: true })]))).toBe(false);
    },
  );

  test('a possible lost edits notice waits until it is dismissed, seen or not', () => {
    const loss = row({ id: 'loss', reason: 'unsaved-edits-may-be-lost', path: '' });
    expect(folderNoticeWaiting(linked([{ ...loss, unseen: true }]))).toBe(true);
    expect(folderNoticeWaiting(linked([{ ...loss, unseen: false }]))).toBe(true);
    expect(unseenNoticeCount(linked([{ ...loss, unseen: true }]))).toBe(0);
  });

  test('an error that only repeats why the folder is paused is not counted', () => {
    const state: CloudFolderState = {
      ...linked([row({ kind: 'error', reason: 'disk-full', detail: 'disk-full', unseen: true })]),
      phase: 'paused',
      pauseReason: 'disk-full',
    };
    expect(unseenNoticeCount(state)).toBe(0);
    expect(folderNoticeWaiting(state)).toBe(false);
  });
});

describe('what an info notice says', () => {
  test('a deleted link restored at its new target explains the cloud change', () => {
    expect(infoRowCopy(row({ reason: 'link-delete-lost-to-change', path: 'notes' }))).toBe(
      'Brought back notes because its target changed in the cloud',
    );
  });

  test('a link delete the cloud refused says the link is back and who can grant edit access', () => {
    expect(infoRowCopy(row({ reason: 'link-delete-refused', path: '.claude/skills/pdf' }))).toBe(
      "Brought back .claude/skills/pdf: this account can't delete it from this brain. Ask a brain Owner or Editor for edit access.",
    );
  });

  test('a link delete refused because the workspace is read-only points to Billing instead of edit access', () => {
    expect(
      infoRowCopy(row({ reason: 'link-delete-workspace-read-only', path: '.claude/skills/pdf' })),
    ).toBe(
      'Brought back .claude/skills/pdf: this workspace is read-only until a workspace owner subscribes in Billing.',
    );
  });
});
