import { describe, expect, test } from 'vitest';
import { filesInWorkspace, guestWorkspaces, type SharedFile } from './shared-files';
import type { ShellWorkspace } from './shell-lists';

const REVIEW_CREW = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
const ACME = { workspaceId: 'ws_acme', alias: 'acme', name: 'Acme Docs' };

function shared(title: string, workspace: SharedFile['workspace'], brain = 'handbook'): SharedFile {
  return {
    id: `doc-${title}`,
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
    title,
    sharedBy: {
      userId: 'user-sharer',
      name: 'lead@review.test',
      image: null,
      email: 'sharer@example.test',
    },
    grantVersion: 'grant_1',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspace,
    url: `https://example.com/${workspace.alias}/${brain}/~/guides/${title}`,
  };
}

function membership(workspace: {
  workspaceId: string;
  alias: string;
  name: string;
}): ShellWorkspace {
  return {
    ...workspace,
    createdAt: '2026-01-01T00:00:00.000Z',
    sharesName: false,
    canManageBilling: false,
    canUpdate: false,
    canManageMembers: false,
  };
}

describe('guestWorkspaces', () => {
  test('groups shared files by the workspace that shared them, in the order first shared', () => {
    const files = [
      shared('pricing-faq', REVIEW_CREW),
      shared('q4-roadmap', ACME),
      shared('welcome-guide', REVIEW_CREW),
    ];

    expect(guestWorkspaces(files, [])).toEqual([
      { ...REVIEW_CREW, files: [files[0], files[2]] },
      { ...ACME, files: [files[1]] },
    ]);
  });

  test('leaves out workspaces the person is a member of', () => {
    const files = [shared('pricing-faq', REVIEW_CREW), shared('q4-roadmap', ACME)];

    expect(guestWorkspaces(files, [membership(ACME)])).toEqual([
      { ...REVIEW_CREW, files: [files[0]] },
    ]);
  });

  test('has no guest workspaces when nothing is shared', () => {
    expect(guestWorkspaces([], [membership(ACME)])).toEqual([]);
  });
});

describe('filesInWorkspace', () => {
  test('keeps only the files shared from that workspace', () => {
    const files = [shared('pricing-faq', REVIEW_CREW), shared('q4-roadmap', ACME)];

    expect(filesInWorkspace(files, ACME.workspaceId)).toEqual([files[1]]);
  });
});
