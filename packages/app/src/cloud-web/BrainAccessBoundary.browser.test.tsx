import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainKey, parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { act, screen, waitFor } from '@testing-library/react';
import { useEffect, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import {
  loadCommentDraft,
  openCommentDraftSession,
  saveCommentDraft,
} from '@/comments/comment-draft-repository';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { createClientPersistence } from '@/editor/client-persistence';
import { brainAdmissionAllowed, registerBrainAccessRecheck } from '@/lib/brain-admission';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  setBrowserBrainId,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  getBrainDataPath,
  getBrainScope,
  getBrainScopeGeneration,
  switchBrainScope,
} from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cloudBrainScope } from '../editor/stored-names.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import type { BrainAccessClassification } from './brain-access';

vi.mock('./BrainSkeleton', () => ({ BrainSkeleton: () => null }));

const brainId = '11111111-2222-4333-8444-555555555555';
type MemberAccess = Extract<BrainAccessClassification, { kind: 'member' }>;
function memberAs(role: 'editor' | 'viewer', workspaceReadOnly = false): MemberAccess {
  return {
    kind: 'member',
    principalId: 'reader',
    brain: {
      id: brainId,
      workspaceId: '33333333-2222-4333-8444-555555555555',
      name: 'Project',
      alias: 'project',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      kind: 'cloud',
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role, workspaceReadOnly }),
    },
  };
}
const member = memberAs('editor');
const viewerMember = memberAs('viewer');
const file: BrainAccessClassification = {
  kind: 'file',
  principalId: 'reader',
  workspaceId: 'team',
  brainId,
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('shared.md'),
  documentPath: 'shared',
  docExt: '.md',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};
const savedBrainId = parseCloudBrainId(brainId);
if (savedBrainId === undefined) throw new Error('the project id is not a Cloud brain id');
const saved: BrainAccessClassification = {
  kind: 'saved',
  brain: {
    host: 'cloud',
    account: { server: pageCloudServer(), accountId: 'reader' },
    workspaceId: member.brain.workspaceId,
    brainId: savedBrainId,
  },
  name: member.brain.name,
  config: { projectId: brainId, projectName: member.brain.name },
  principal: brainPrincipalFor('editor', 'reader'),
};
const cleanup: (() => void | Promise<void>)[] = [];
let mounts: number[];
let settingsApi: SettingsApiFake;
function Surface({ access }: { access: BrainAccessClassification }) {
  const permissions = useSyncExternalStore(subscribeBrowserBrain, getBrowserBrainAccess);
  useEffect(() => {
    mounts.push(getBrainScopeGeneration());
  }, []);
  return (
    <output>
      {access.kind === 'member' ? (permissions.canEdit ? 'Editor' : 'Viewer') : access.kind}
    </output>
  );
}
function App({
  access,
  brainPath = '/team/project',
}: {
  access: BrainAccessClassification;
  brainPath?: string;
}) {
  return (
    <>
      <BannerToaster />
      <BrainAccessBoundary access={access} brainPath={brainPath}>
        {(shown) => <Surface access={shown} />}
      </BrainAccessBoundary>
    </>
  );
}
beforeEach(() => {
  resetPageAccountForTests();
  bindPageAccount('reader');
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  settingsApi = installSettingsApi({
    workspaces: [{ workspaceId: member.brain.workspaceId, name: 'Team', alias: 'team' }],
    brains: [
      {
        brainId,
        workspaceId: member.brain.workspaceId,
        name: member.brain.name,
        alias: member.brain.alias,
      },
    ],
  });
  switchBrainScope({ brainPath: '/team/project' });
  mounts = [];
});
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  settingsApi.uninstall();
  switchBrainScope({ brainPath: null });
  await closeBannerToasts();
});
test.each([
  ['their role becomes Viewer', viewerMember],
  ['the workspace turns read-only', memberAs('editor', true)],
])(
  'an Editor becomes view-only in place when %s and keeps the canonical transport base',
  async (_why, next) => {
    const view = renderWithI18n(<App access={member} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('Editor');
    view.rerender(<App access={next} />);
    await screen.findByText('Viewer');
    expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
    expect(mounts).toHaveLength(1);
    expect(getBrainDataPath()).toBe(`/brains/${brainId}`);
    expect(getBrainScope().brainPath).toBe('/team/project');
    expect(assetHref('images/photo.png')).toContain(`/brains/${brainId}/`);
  },
);
test('a member keeps the old surface until document and comment drafts have saved, then enters its file grant', async () => {
  const document = Promise.withResolvers<void>();
  const comments = Promise.withResolvers<void>();
  cleanup.push(registerBrainSessionRecovery({ save: () => document.promise, resume: () => {} }));
  cleanup.push(registerCommentDraftFlush(() => comments.promise));
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  view.rerender(<App access={file} />);
  await waitFor(() => expect(brainAdmissionAllowed()).toBe(false));
  expect(screen.getByText('Editor')).toBeTruthy();
  await act(async () => document.resolve());
  expect(screen.queryByText('file')).toBeNull();
  await act(async () => comments.resolve());
  await screen.findByText('file');
  await waitFor(() => expect(mounts).toHaveLength(2));
  expect(mounts[1]).toBeGreaterThan(mounts[0] ?? -1);
  expect(getBrainDataPath()).toBe(`/brains/${brainId}`);
});
test('a file reader who gains membership enters the complete brain after resetting the file providers', async () => {
  const view = renderWithI18n(<App access={file} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('file');
  view.rerender(<App access={member} />);
  await screen.findByText('Editor');
  await waitFor(() => expect(mounts).toHaveLength(2));
  expect(brainAdmissionAllowed()).toBe(true);
});
test('a failed local save retains the old provider with collaboration held and can retry', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('device full')).mockResolvedValue(undefined);
  cleanup.push(registerBrainSessionRecovery({ save, resume: () => {} }));
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  view.rerender(<App access={file} />);
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('file')).toBeNull();
  expect(brainAdmissionAllowed()).toBe(false);
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await screen.findByText('file');
  expect(save).toHaveBeenCalledTimes(2);
});

test('saves exact document and comment bytes before leaving a revoked brain', async () => {
  const args = {
    accountId: 'writer',
    storageScope: cloudBrainScope('writer'),
    branch: 'main',
    serverInstanceId: 'server',
    documentPath: crypto.randomUUID(),
  };
  const doc = new Y.Doc();
  const persistence = createClientPersistence({ ...args, doc });
  cleanup.push(() => persistence.destroy());
  await persistence.whenSynced;
  const source = 'Offline edit: café 🌱\n';
  doc.getText('source').insert(0, source);
  const commentScope = {
    backendId: crypto.randomUUID(),
    brainKey: brainKey({
      host: 'cloud',
      server: saved.brain.account.server,
      brainId: saved.brain.brainId,
    }),
    principalId: 'writer',
    branch: 'main',
  };
  const comments = await openCommentDraftSession(commentScope);
  const draftId = crypto.randomUUID();
  const comment = 'Unsent comment: café 🌱\n';
  cleanup.push(
    registerCommentDraftFlush(async () => {
      await saveCommentDraft(
        comments,
        {
          id: draftId,
          kind: 'reply',
          docId: args.documentPath,
          threadId: 'thread',
          value: { body: comment, mentions: [] },
        },
        null,
      );
    }),
  );
  cleanup.push(
    registerBrainSessionRecovery({
      save: async () => {
        await persistence.flushFullState();
      },
      resume: () => {},
    }),
  );
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  view.rerender(<App access={{ kind: 'none' }} />);
  await screen.findByText('none');
  await persistence.destroy();
  doc.destroy();
  const restored = new Y.Doc();
  const reopened = createClientPersistence({ ...args, doc: restored });
  cleanup.push(async () => {
    await reopened.destroy();
    restored.destroy();
  });
  await reopened.whenSynced;
  expect(new TextEncoder().encode(restored.getText('source').toString())).toEqual(
    new TextEncoder().encode(source),
  );
  const restoredComment = await loadCommentDraft(
    await openCommentDraftSession(commentScope),
    draftId,
  );
  expect(restoredComment?.value.body).toBe(comment);
});

test.each([member, file])(
  'keeps a shown $kind view and its connections through an unavailable recheck',
  async (access) => {
    const save = vi.fn(async () => {});
    cleanup.push(registerBrainSessionRecovery({ save, resume: () => {} }));
    const view = renderWithI18n(<App access={access} />);
    cleanup.push(() => view.unmount());
    const label = access.kind === 'member' ? 'Editor' : 'file';
    await screen.findByText(label);
    const permissions = getBrowserBrainAccess();
    view.rerender(<App access={{ kind: 'unavailable' }} />);
    await screen.findByText('Access could not be checked. You can keep working.');
    expect(screen.getByText(label)).toBeTruthy();
    expect(mounts).toHaveLength(1);
    expect(brainAdmissionAllowed()).toBe(true);
    expect(getBrowserBrainAccess()).toEqual(permissions);
    expect(save).not.toHaveBeenCalled();
  },
);
test('a file view stays view-only after a member scope reset', async () => {
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  view.rerender(<App access={file} />);
  await screen.findByText('file');
  expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
});
test.each(['viewer', 'file'])(
  'announces a live downgrade to %s in a persistent notice that leaves focus where it was',
  async (kind) => {
    const view = renderWithI18n(<App access={member} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('Editor');
    const focused = document.activeElement;
    view.rerender(<App access={kind === 'file' ? file : viewerMember} />);
    const notice = await screen.findByTestId('access-changed-notice');
    expect(notice.textContent).toContain(
      kind === 'file'
        ? 'Your brain access changed. You can view this shared file.'
        : 'Your brain access changed. You can view this brain.',
    );
    expect(notice.dataset.type).toBe('info');
    expect(notice.closest('[aria-live="polite"]')).not.toBeNull();
    expect(notice.querySelector('[aria-label="Close toast"]')).not.toBeNull();
    await settleBannerToasts();
    expect(document.activeElement).toBe(focused);
  },
);

test.each(['unavailable', 'offline'] as const)(
  'never presents the previous brain on a %s entry into another brain',
  async (kind) => {
    const view = renderWithI18n(<App access={member} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('Editor');
    view.rerender(<App brainPath="/team/other" access={{ kind }} />);
    await screen.findByText(kind);
    await settleBannerToasts();
    expect(screen.queryByText('Editor')).toBeNull();
    expect(screen.queryByText('Access could not be checked. You can keep working.')).toBeNull();
  },
);
test('mixed-role brain switches and principal changes are fresh entries', async () => {
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  const viewer = {
    ...viewerMember,
    project: {
      ...viewerMember.brain,
      projectId: 'aaaaaaaa-2222-4333-8444-555555555555',
    },
  };
  view.rerender(<App brainPath="/team/other" access={viewer} />);
  await screen.findByText('Viewer');
  await settleBannerToasts();
  expect(screen.queryByText(/Your brain access changed/)).toBeNull();
  view.rerender(
    <App brainPath="/team/other" access={{ ...member, principalId: 'other-reader' }} />,
  );
  await screen.findByText('Editor');
  view.rerender(
    <App brainPath="/team/other" access={{ ...viewer, principalId: 'third-reader' }} />,
  );
  await screen.findByText('Viewer');
  await settleBannerToasts();
  expect(screen.queryByText(/Your brain access changed/)).toBeNull();
});
test.each(['none', 'signed-out', 'viewer'] as const)(
  'the file notice follows the current %s access',
  async (kind) => {
    const view = renderWithI18n(<App access={member} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('Editor');
    view.rerender(<App access={file} />);
    await screen.findByText('Your brain access changed. You can view this shared file.');
    view.rerender(<App access={kind === 'viewer' ? viewerMember : { kind }} />);
    await screen.findByText(kind === 'viewer' ? 'Viewer' : kind);
    await waitFor(() =>
      expect(
        screen.queryByText('Your brain access changed. You can view this shared file.'),
      ).toBeNull(),
    );
  },
);

test('offline entry preserves the cached Editor capabilities after bootstrap binds the brain', async () => {
  const view = renderWithI18n(<App access={{ kind: 'offline' }} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('offline');
  act(() => {
    setBrowserBrainId(brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'reader'));
  });
  expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });
});

test('retry announces through a mounted status region, stays pending, and returns focus to surviving content', async () => {
  const completed = Promise.withResolvers<void>();
  cleanup.push(registerBrainAccessRecheck(() => completed.promise));
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  const status = screen.getByRole('region', { name: 'Notifications' });
  expect(status).toHaveAttribute('aria-live', 'polite');
  expect(status?.textContent).toBe('');
  view.rerender(<App access={{ kind: 'unavailable' }} />);
  await screen.findByText('Access could not be checked. You can keep working.');
  expect(status?.isConnected).toBe(true);
  expect(status?.textContent).toContain('Access could not be checked');
  const retry = screen.getByRole('button', { name: 'Try again' });
  await userEvent.click(retry);
  await waitFor(() => expect(retry.getAttribute('aria-busy')).toBe('true'));
  expect(retry.hasAttribute('disabled')).toBe(true);
  view.rerender(<App access={member} />);
  await act(async () => completed.resolve());
  await waitFor(() =>
    expect(document.activeElement?.contains(screen.getByText('Editor'))).toBe(true),
  );
  expect(document.activeElement).not.toBe(document.body);
  await waitFor(() => expect(status?.textContent).toBe(''));
});

test('a fresh principal cannot retain the previous principal in the same brain', async () => {
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  act(() => {
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'reader'));
  });
  const next = { ...viewerMember, principalId: 'other-reader' };
  view.rerender(<App access={next} />);
  await screen.findByText('Viewer');
  expect(bindBrowserBrainPrincipal(brainPrincipalFor('viewer', 'other-reader'))).toBe(true);
  await settleBannerToasts();
  expect(screen.queryByText(/Your brain access changed/)).toBeNull();
});

test.each(['unavailable', 'offline'] as const)(
  'keeps a brain drawn from saved data mounted when the account read fails with %s before the page knows its account',
  async (kind) => {
    resetPageAccountForTests();
    const save = vi.fn(async () => {});
    cleanup.push(registerBrainSessionRecovery({ save, resume: () => {} }));
    const view = renderWithI18n(<App access={saved} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('saved');
    view.rerender(<App access={{ kind }} />);
    if (kind === 'unavailable')
      await screen.findByText('Access could not be checked. You can keep working.');
    expect(screen.getByText('saved')).toBeTruthy();
    expect(mounts).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  },
);

test('a brain drawn from saved data holds collaboration until its check answers member, then admits it in place', async () => {
  const view = renderWithI18n(<App access={saved} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('saved');
  expect(brainAdmissionAllowed()).toBe(false);
  view.rerender(<App access={member} />);
  await screen.findByText('Editor');
  await waitFor(() => expect(brainAdmissionAllowed()).toBe(true));
  expect(mounts).toHaveLength(1);
});

test.each([
  { answer: 'none', unsent: 'refused' },
  { answer: 'file', unsent: 'refused' },
  { answer: 'signed-out', unsent: 'kept' },
] as const)(
  'saves unsent work as $unsent when $answer answers a brain drawn from saved data',
  async ({ answer, unsent }) => {
    const save = vi.fn(async () => {});
    cleanup.push(registerBrainSessionRecovery({ save, resume: () => {} }));
    const view = renderWithI18n(<App access={saved} />);
    cleanup.push(() => view.unmount());
    await screen.findByText('saved');
    view.rerender(<App access={answer === 'file' ? file : { kind: answer }} />);
    await waitFor(() => expect(save).toHaveBeenCalledWith(unsent));
  },
);

test('saves unsent work as kept when a refusal answers a member brain', async () => {
  const save = vi.fn(async () => {});
  cleanup.push(registerBrainSessionRecovery({ save, resume: () => {} }));
  const view = renderWithI18n(<App access={member} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('Editor');
  view.rerender(<App access={{ kind: 'none' }} />);
  await waitFor(() => expect(save).toHaveBeenCalledWith('kept'));
});

test('announces that access changed when a brain drawn from saved data with edit access is confirmed view only', async () => {
  const view = renderWithI18n(<App access={saved} />);
  cleanup.push(() => view.unmount());
  await screen.findByText('saved');
  view.rerender(<App access={viewerMember} />);
  expect(
    await screen.findByText('Your brain access changed. You can view this brain.'),
  ).toBeTruthy();
});

test.each([
  { decision: 'editor', canEdit: true },
  { decision: 'viewer', canEdit: false },
] as const)(
  'a brain drawn from saved data with a saved $decision decision takes edits only when that decision allows them',
  async ({ decision, canEdit }) => {
    const principal = brainPrincipalFor(decision, 'reader');
    const view = renderWithI18n(
      <App access={saved.kind === 'saved' ? { ...saved, principal } : saved} />,
    );
    cleanup.push(() => view.unmount());
    await screen.findByText('saved');
    act(() => {
      bindBrowserBrainPrincipal(principal);
    });
    expect(getBrowserBrainAccess().canEdit).toBe(canEdit);
    view.rerender(<App access={viewerMember} />);
    await screen.findByText(/^(Viewer|Editor)$/);
    await settleBannerToasts();
    expect(screen.queryByText('Your brain access changed. You can view this brain.') !== null).toBe(
      canEdit,
    );
  },
);
