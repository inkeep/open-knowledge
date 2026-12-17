import type {
  CloudFolderActivityRow,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  attentionSummary,
  folderNoticeWaiting,
  infoRowCopy,
  unseenNoticeCount,
  withoutDismissed,
} from './cloud-folder-attention';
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

function stuck(
  incidentId: string,
  overrides: Partial<CloudFolderState['stuck'][number]>,
): CloudFolderState['stuck'][number] {
  return {
    incidentId,
    documentPath: incidentId,
    relPath: incidentId,
    reason: 'conflict',
    owner: 'user',
    shape: null,
    detail: null,
    attempts: 1,
    since: 1,
    nextRetryAt: null,
    ...overrides,
  };
}

const credentials = stuck('.env', { reason: 'secret-floor' });

describe('what the folder says needs the person', () => {
  test('a credentials file kept on this computer is not a file that needs the person', () => {
    expect(attentionSummary({ ...linked([]), stuck: [credentials] })).toBeNull();
  });

  test('a credentials file kept on this computer is left out of the count of files that need the person', () => {
    const conflict = stuck('notes/plan.md', {});
    expect(attentionSummary({ ...linked([]), stuck: [credentials, conflict] })).toBe(
      '1 file needs you',
    );
  });

  test('dismissing the last file that needed the person leaves the folder up to date while a credentials file stays listed', () => {
    const conflict = stuck('notes/plan.md', {});
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      stuck: [credentials, conflict],
    };
    expect(withoutDismissed(state, new Set([conflict.incidentId]))).toMatchObject({
      phase: 'up-to-date',
      stuck: [credentials],
    });
  });

  test('dismissing the last file that needed the person leaves an unreachable folder offline', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      reachable: false,
      pending: 2,
      stuck: [credentials, link],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('offline');
  });

  test('dismissing the last file that needed the person shows changes still waiting to sync', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      pending: 2,
      stuck: [credentials, link],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('syncing');
  });

  test('dismissing the last file that needed the person shows a file folder sync is still retrying', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const retrying = stuck('notes/plan.md', { reason: 'cloud-open-failed', owner: 'system' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      stuck: [credentials, link, retrying],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('repairing');
  });
});
