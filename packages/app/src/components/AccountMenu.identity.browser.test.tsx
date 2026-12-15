import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  confirmCommentDraftNavigation,
  hasCommentDraftFlushers,
  registerCommentDraftFlush,
} from '@/comments/comment-draft-lifecycle';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import {
  brainSessionCollaborationAllowed,
  registerBrainSessionRecovery,
  reportBrainSessionRestored,
} from '@/lib/brain-session-ended';
import {
  type DocumentNavigations,
  recordDocumentNavigations,
} from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AccountMenu } from './AccountMenu';

const BRAIN_PATH = '/brains/12345678-1234-4234-8234-123456789012';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    principal: { id: 'ada', displayName: 'Ada', displayEmail: 'ada@example.com' },
  }),
}));
const { purgeDrafts, toastError } = vi.hoisted(() => ({
  purgeDrafts: vi.fn(async () => {}),
  toastError: vi.fn(),
}));
vi.mock('@/comments/comment-draft-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/comments/comment-draft-repository')>()),
  purgeCommentDraftsForAccount: purgeDrafts,
}));
vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error') toastError(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

let navigations: DocumentNavigations;

beforeEach(() => {
  purgeDrafts.mockReset().mockImplementation(async () => {});
  toastError.mockClear();
  const runnerUrl = location.href;
  history.replaceState(history.state, '', BRAIN_PATH);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  navigations = recordDocumentNavigations();
  setControlPlaneLinks({
    workspaceId: 'ws-1',
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setControlPlaneLinks(null);
});

async function signOutFromMenu(): Promise<void> {
  await userEvent.click(screen.getByTestId('account-menu-trigger'));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
}

test('browser sign-out withdraws before held local save and remote cleanup', async () => {
  const answer = Promise.withResolvers<never>();
  const remote = vi.fn(() => answer.promise);
  vi.stubGlobal('fetch', remote);
  let finishSave!: () => void;
  const savedWhileAllowed: boolean[] = [];
  const unregister = registerBrainSessionRecovery({
    save: () => {
      savedWhileAllowed.push(brainSessionCollaborationAllowed());
      const { promise, resolve } = Promise.withResolvers<void>();
      finishSave = resolve;
      return promise;
    },
    resume: vi.fn(),
  });
  onTestFinished(unregister);
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  expect(savedWhileAllowed).toEqual([false]);
  expect(remote).not.toHaveBeenCalled();
  finishSave();
  await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
  reportBrainSessionRestored();
  expect(brainSessionCollaborationAllowed()).toBe(false);
  expect(navigations.all).toEqual([]);

  answer.reject(new TypeError('offline'));
  await vi.waitFor(() => expect(brainSessionCollaborationAllowed()).toBe(true));
});

test('browser sign-out that fails remotely restores collaboration in this tab and says so', async () => {
  vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
  const unregisterFlush = registerCommentDraftFlush(async () => {});
  onTestFinished(unregisterFlush);
  const resume = vi.fn();
  onTestFinished(registerBrainSessionRecovery({ save: async () => {}, resume }));
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  await vi.waitFor(() => expect(brainSessionCollaborationAllowed()).toBe(true));
  expect(resume).toHaveBeenCalledOnce();
  expect(toastError).toHaveBeenCalledWith('Connection error — try again');
  expect(navigations.all).toEqual([]);
  expect(purgeDrafts).not.toHaveBeenCalled();
  expect(hasCommentDraftFlushers()).toBe(true);
  const navigate = vi.fn();
  await expect(confirmCommentDraftNavigation(navigate)).resolves.toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
});

test('a second sign-out while the first is in flight leaves the first attempt in charge of its latch', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 503 })),
  );
  let finishSave!: () => void;
  const resume = vi.fn();
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        finishSave = resolve;
        return promise;
      },
      resume,
    }),
  );
  renderWithI18n(<AccountMenu />);
  await signOutFromMenu();
  await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  await signOutFromMenu();
  await Promise.resolve();
  expect(brainSessionCollaborationAllowed()).toBe(false);
  expect(resume).not.toHaveBeenCalled();
  finishSave();
  await vi.waitFor(() => expect(brainSessionCollaborationAllowed()).toBe(true));
  expect(resume).toHaveBeenCalledOnce();
});
