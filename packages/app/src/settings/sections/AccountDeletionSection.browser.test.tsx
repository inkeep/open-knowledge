import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  cleanupCloudWeb,
  renderCloudWebAt,
  type UnroutedAnswer,
} from '@/cloud-web/cloud-web-shell.test-helper';
import { shellQueries } from '@/cloud-web/shell-data';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  type AccountDeletionPreview,
  accountDeletionPreviewOptions,
} from '@/lib/data/account-deletion';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake, SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { readLastWorkspace, rememberLastWorkspace } from '@/lib/last-open-brain';
import { hasAccountSessionEnded } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { toast } from '@/lib/toast';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const JANE = {
  userId: 'user_jane_doe_000000000000000000000',
  name: 'Jane Doe',
  email: 'jane@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
} as const;

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const LEDGER = { workspaceId: 'ws_ledger', name: 'Ledger', alias: 'ledger' };
const SHELL: SettingsApiOptions = {
  account: JANE,
  workspaces: [ACME, LEDGER],
  brains: [
    {
      brainId: 'b0000022-0000-4000-8000-000000000000',
      workspaceId: ACME.workspaceId,
      name: 'Solo',
      alias: 'solo',
    },
    {
      brainId: 'b0000015-0000-4000-8000-000000000000',
      workspaceId: LEDGER.workspaceId,
      name: 'Books',
      alias: 'books',
    },
  ],
};

const DELETE_AFTER = new Date(2026, 11, 14, 12).toISOString();
const CODE_LIFETIME_MS = 10 * 60_000;

const JANE_PERSONAL = {
  workspaceId: 'ws_jane',
  name: 'Jane Doe',
  brains: [
    { brainId: 'b000001c-0000-4000-8000-000000000000', name: 'Notes' },
    { brainId: 'b0000016-0000-4000-8000-000000000000', name: 'Drafts' },
  ],
  subscription: { planId: 'max', planName: 'Max', status: 'active' },
};

const FULL_PREVIEW: AccountDeletionPreview = {
  digest: 'digest-full',
  email: 'jane@example.com',
  deleteAfter: DELETE_AFTER,
  blockers: [],
  personalWorkspaces: [
    JANE_PERSONAL,
    {
      workspaceId: 'ws_jane_two',
      name: 'Jane Doe Archive',
      brains: [{ brainId: 'b000001b-0000-4000-8000-000000000000', name: 'Journal' }],
      subscription: null,
    },
  ],
  soleOwnedWorkspaces: [],
  workspaceMembers: [],
  deletedBrains: [
    {
      brainId: 'b0000022-0000-4000-8000-000000000000',
      name: 'Solo',
      workspaceId: ACME.workspaceId,
      workspaceName: 'Acme',
      people: [],
    },
  ],
  leavingWorkspaces: [
    { workspaceId: ACME.workspaceId, name: 'Acme', role: 'member' },
    { workspaceId: LEDGER.workspaceId, name: 'Ledger', role: 'admin' },
  ],
  billingContactWorkspaces: [],
};

const PLAIN_PREVIEW: AccountDeletionPreview = {
  ...FULL_PREVIEW,
  digest: 'digest-plain',
  personalWorkspaces: [{ ...JANE_PERSONAL, subscription: null }],
  deletedBrains: [],
  leavingWorkspaces: [],
};

const LABS = { workspaceId: 'ws_labs', name: 'Labs' };
const PRIYA = {
  userId: 'user_priya',
  name: 'Priya Shah',
  email: 'priya@example.com',
  image: null,
};
const JORDAN = {
  userId: 'user_jordan',
  name: 'Jordan Lee',
  email: 'jordan@example.com',
  image: null,
};
const SAM = { userId: 'user_sam', name: 'Sam Rivera', email: 'sam@example.com', image: null };

const OWNER_PREVIEW: AccountDeletionPreview = {
  ...PLAIN_PREVIEW,
  digest: 'digest-owner',
  soleOwnedWorkspaces: [
    { ...LABS, subscription: null, brainCount: 2, deletionBlocker: null },
    {
      workspaceId: 'ws_alone',
      name: 'Alone',
      subscription: null,
      brainCount: 0,
      deletionBlocker: null,
    },
  ],
  workspaceMembers: [
    {
      workspaceId: LABS.workspaceId,
      members: [
        { ...JORDAN, role: 'member' },
        { ...PRIYA, role: 'admin' },
        { ...SAM, role: 'member' },
      ],
    },
    { workspaceId: 'ws_alone', members: [] },
  ],
  deletedBrains: [
    {
      brainId: 'b000001f-0000-4000-8000-000000000000',
      name: 'Roadmap',
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [
        { userId: JORDAN.userId, role: 'viewer' },
        { userId: PRIYA.userId, role: 'editor' },
      ],
    },
    {
      brainId: 'b0000020-0000-4000-8000-000000000000',
      name: 'Scratch',
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [],
    },
  ],
  leavingWorkspaces: [{ ...LABS, role: 'owner' }],
};

interface DeletionRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly principal: string | null;
}

type Answer = (init: RequestInit) => Response | Promise<Response>;

const unreachable: Answer = () => Promise.reject(new TypeError('Failed to fetch'));

function stalled() {
  const held: { signal?: AbortSignal } = {};
  const answer: Answer = (init) =>
    new Promise<Response>((_, reject) => {
      held.signal = init.signal ?? undefined;
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  return { held, answer };
}

function holdRequestDeadlines() {
  const deadlines = new Map<AbortSignal, AbortController>();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    deadlines.set(controller.signal, controller);
    return controller.signal;
  });
  onTestFinished(() => timeout.mockRestore());
  return {
    expireAll() {
      for (const deadline of deadlines.values())
        deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
    expire(signal: AbortSignal | undefined) {
      const deadline = signal === undefined ? undefined : deadlines.get(signal);
      if (deadline === undefined) throw new Error('The request carries no held deadline');
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    },
  };
}

function shortTime(at: string) {
  return new Intl.DateTimeFormat('en', { timeStyle: 'short' }).format(Date.parse(at));
}

function refusal(status: number, code: string, extra: Record<string, unknown> = {}) {
  return () =>
    Response.json(
      { code, message: 'Not shown to people', requestId: 'req_test', retryable: false, ...extra },
      { status },
    );
}

function deletionServer(preview: AccountDeletionPreview) {
  const state = {
    preview,
    requests: [] as DeletionRequest[],
    previewAnswers: [] as Answer[],
    codeAnswers: [] as Answer[],
    deletionAnswers: [] as Answer[],
    signOutAnswer: (() => Response.json({ code: 'unauthorized' }, { status: 401 })) as Answer,
    signOuts: 0,
  };
  const record = (url: URL, init: RequestInit) => {
    state.requests.push({
      method: init.method ?? 'GET',
      path: url.pathname,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      principal: new Headers(init.headers).get('openknowledge-expected-principal-id'),
    });
  };
  const accepted = () =>
    Response.json(
      { deletionId: 'del_test', requestedAt: DELETE_AFTER, deleteAfter: DELETE_AFTER },
      { status: 202 },
    );
  const codeSent = () =>
    Response.json({ expiresAt: new Date(Date.now() + CODE_LIFETIME_MS).toISOString() });
  const answer: UnroutedAnswer = (url, init) => {
    switch (url.pathname) {
      case '/v1/me/deletion/preview':
        record(url, init);
        return Promise.resolve(
          (state.previewAnswers.shift() ?? (() => Response.json(state.preview)))(init),
        );
      case '/v1/me/deletion/code':
        record(url, init);
        return Promise.resolve((state.codeAnswers.shift() ?? codeSent)(init));
      case '/v1/me/deletion':
        record(url, init);
        return Promise.resolve((state.deletionAnswers.shift() ?? accepted)(init));
      case '/auth/sign-out':
        state.signOuts += 1;
        return Promise.resolve(state.signOutAnswer(init));
      default:
        return undefined;
    }
  };
  const posts = (path: string) =>
    state.requests.filter((request) => request.method === 'POST' && request.path === path);
  return { state, answer, posts };
}

afterEach(cleanupCloudWeb);

async function openDialog(preview: AccountDeletionPreview) {
  const server = deletionServer(preview);
  const shell = renderCloudWebAt('/~/account/profile', SHELL, server.answer);
  const zone = await screen.findByRole('region', { name: 'Danger zone' });
  await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });
  await within(dialog).findByRole('link', { name: 'How account deletion works' });
  return { ...server, ...shell, dialog };
}

function contactLine(dialog: HTMLElement) {
  return within(dialog).queryByText(
    (_, element) =>
      element?.tagName === 'P' &&
      element.textContent ===
        'If this keeps happening, email cancel@inkeep.com from the email address you sign in with.',
  );
}

async function readWorkspacesFresh(fake: SettingsApiFake) {
  const listReads = () =>
    fake.requests.filter((request) => request.operation === 'workspaces.list').length;
  const before = listReads();
  const read = await queryClient
    .fetchQuery({ ...shellQueries(JANE.userId).workspaces(), staleTime: 0 })
    .then(
      () => 'answered',
      () => 'refused',
    );
  return { read, sent: listReads() - before };
}

function lines(dialog: HTMLElement) {
  return within(dialog)
    .getAllByRole('paragraph')
    .map((item) => item.textContent);
}

function blockerLines(dialog: HTMLElement) {
  return within(within(dialog).getByRole('list', { name: "Your account can't be deleted yet." }))
    .getAllByRole('listitem')
    .map((item) => item.textContent);
}

async function openBrains(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: /^Brains only you own/ }));
  return within(dialog).getByRole('list', { name: /^Brains only you own/ });
}

async function toCodeStep(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));
  await within(dialog).findByRole('textbox', { name: 'Code' });
}

async function enterCode(dialog: HTMLElement, code: string) {
  const field = within(dialog).getByRole('textbox', { name: 'Code' });
  await userEvent.clear(field);
  await userEvent.type(field, code);
}

async function submitCode(dialog: HTMLElement, code: string) {
  await enterCode(dialog, code);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
}

describe('deleting the account from Profile', () => {
  test('lists every consequence the preview names, with several Personal workspaces', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);

    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
      'You leave Acme and Ledger. Their members can invite you back.',
      'Your Personal workspaces, Jane Doe and Jane Doe Archive, and their 3 brains close today and are deleted on December 14, 2026. Their published pages go offline today.',
      "Your Max subscription ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
      'Pages and comments you wrote in other brains stay, with your name.',
      'You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspaces.',
      'Only want to leave a workspace? Go to Workspaces. How account deletion works',
    ]);
    expect(
      within(dialog).getByRole('link', { name: 'How account deletion works' }).getAttribute('href'),
    ).toBe(
      'https://open-knowledge-docs-git-research-ok-cloud.preview.inkeep.com/docs/features/account-deletion',
    );
    expect(within(dialog).getByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(dialog).toHaveAccessibleDescription(
      expect.stringContaining('You will be signed out everywhere'),
    );
    expect(state.requests).toEqual([
      { method: 'GET', path: '/v1/me/deletion/preview', body: null, principal: JANE.userId },
    ]);
  });

  test('the Spanish summary joins workspace names as spoken, including repeated names', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      leavingWorkspaces: [
        { workspaceId: 'ws_first', name: 'Atlas', role: 'member' },
        { workspaceId: 'ws_second', name: 'Atlas', role: 'member' },
        { workspaceId: 'ws_third', name: 'Ideas', role: 'member' },
      ],
    });
    onTestFinished(() => dynamicActivate('en'));
    await act(() => dynamicActivate('es'));
    expect(lines(dialog)).toContain(
      'Sales de Atlas, Atlas e Ideas. Sus miembros pueden volver a invitarte.',
    );
  });

  test('leaves out the lines whose lists are empty', async () => {
    const { dialog } = await openDialog(PLAIN_PREVIEW);

    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents.',
      'Your Personal workspace and its 2 brains close today and are deleted on December 14, 2026. Its published pages go offline today.',
      'You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspace.',
      'How account deletion works',
    ]);
  });

  test('with no Personal workspace, the come-back line names only the email', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      personalWorkspaces: [],
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'member' }],
    });

    expect(lines(dialog)).toEqual([
      'You will be signed out everywhere: web, desktop app, CLI and connected agents.',
      'You leave Acme. Its members can invite you back.',
      'Pages and comments you wrote stay, with your name.',
      'You can come back by signing in with jane@example.com.',
      'Only want to leave a workspace? Go to Workspaces. How account deletion works',
    ]);
  });

  test('a workspace the person was only a guest of says which files they lose, not that they leave it', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'guest' }],
    });

    expect(lines(dialog)).toContain('You lose the files shared with you in Acme.');
    expect(lines(dialog).some((line) => line?.startsWith('You leave'))).toBe(false);
  });

  test('a brain that would be deleted opens its sharing settings', async () => {
    const { dialog, router, shownAt } = await openDialog(FULL_PREVIEW);
    const brains = await openBrains(dialog);

    await userEvent.click(within(brains).getByRole('button', { name: 'Solo' }));

    await shownAt('/acme/solo/');
    expect(router.state.location.searchStr).toBe('?settings=people');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('Go to Workspaces opens the workspaces you can leave one at a time', async () => {
    const { dialog, shownAt } = await openDialog(FULL_PREVIEW);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Go to Workspaces' }));

    await shownAt('/~/account/workspaces');
    const heading = await screen.findByRole('heading', { name: 'Workspaces', level: 1 });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  test('a blocker shows its remedy instead of the code button, in the dialog title color, and sends no code', async () => {
    const { dialog, posts } = await openDialog({
      ...FULL_PREVIEW,
      blockers: [{ reason: 'busy' }],
    });

    const title = within(dialog).getByText("Your account can't be deleted yet.");
    const heading = within(dialog).getByRole('heading', { name: 'Delete account?' });
    expect(getComputedStyle(title).color).toBe(getComputedStyle(heading).color);
    expect(blockerLines(dialog)).toEqual([
      "A brain you created is still being set up. Try again once it's ready.",
    ]);
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(posts('/v1/me/deletion/code')).toEqual([]);
  });

  test('limit and billing blockers name their remedies and where to write', async () => {
    const { dialog } = await openDialog({
      ...FULL_PREVIEW,
      blockers: [
        {
          reason: 'workspace_deletion_limit',
          maximum: 32,
          scope: 'personal_workspace',
          workspace: { workspaceId: LEDGER.workspaceId, name: 'Ledger' },
        },
        {
          reason: 'billing_unreadable',
          workspace: { workspaceId: ACME.workspaceId, name: 'Acme' },
        },
        {
          reason: 'billing_not_configured',
          workspace: { workspaceId: LEDGER.workspaceId, name: 'Ledger' },
        },
      ],
    });

    expect(blockerLines(dialog)).toEqual([
      "Ledger has more than 32 brains. Delete some of them from each brain's settings first, or email cancel@inkeep.com from the email address you sign in with.",
      "Couldn't check the subscription of Acme. Try again later, or contact support@inkeep.com.",
      "The subscription of Ledger can't be cancelled here. Contact support@inkeep.com.",
    ]);
    const mailTo = (address: string) =>
      within(dialog)
        .getAllByRole('link', { name: address })
        .map((link) => link.getAttribute('href'));
    expect(mailTo('cancel@inkeep.com')).toEqual(['mailto:cancel@inkeep.com']);
    expect(mailTo('support@inkeep.com')).toEqual([
      'mailto:support@inkeep.com',
      'mailto:support@inkeep.com',
    ]);
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Brains settings' })).toBeNull();
  });

  test.each([
    {
      brain: { brainId: 'b0000018-0000-4000-8000-000000000000', name: 'Gone' },
      unreadable: false,
      when: 'is no longer listed',
    },
    {
      brain: { brainId: 'b0000022-0000-4000-8000-000000000000', name: 'Solo' },
      unreadable: true,
      when: 'cannot be looked up',
    },
  ])(
    'a brain that $when opens the Storage settings of its workspace, which lists its brains',
    async ({ brain, unreadable }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      onTestFinished(() => warn.mockRestore());
      const { dialog, fake, shownAt } = await openDialog({
        ...FULL_PREVIEW,
        deletedBrains: [
          { ...brain, workspaceId: ACME.workspaceId, workspaceName: 'Acme', people: [] },
        ],
      });
      if (unreadable) {
        await queryClient.invalidateQueries({
          queryKey: shellQueries(JANE.userId).brains(ACME.workspaceId).queryKey,
          refetchType: 'none',
        });
        fake.failNext('brains.list', { status: 403 });
      }

      const brains = await openBrains(dialog);
      await userEvent.click(within(brains).getByRole('button', { name: brain.name }));

      await shownAt('/acme/~/settings/storage');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const heading = await screen.findByRole('heading', { name: 'Storage', level: 1 });
      await waitFor(() => expect(heading).toHaveFocus());
      const lookups = warn.mock.calls.filter(
        ([message]) => message === '[account-deletion] brain lookup failed',
      );
      expect(lookups.map(([, detail]) => detail)).toEqual(
        unreadable
          ? [{ workspaceId: ACME.workspaceId, brainId: brain.brainId, error: expect.anything() }]
          : [],
      );
    },
  );

  test('Email me a code moves to the code step, and Delete account waits for a full code', async () => {
    const { dialog, posts } = await openDialog(FULL_PREVIEW);

    await toCodeStep(dialog);

    expect(within(dialog).getByText(/We sent a code to/).textContent).toBe(
      'We sent a code to jane@example.com.',
    );
    expect(posts('/v1/me/deletion/code')).toEqual([
      { method: 'POST', path: '/v1/me/deletion/code', body: {}, principal: JANE.userId },
    ]);
    const field = within(dialog).getByRole('textbox', { name: 'Code' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    const remove = within(dialog).getByRole('button', { name: 'Delete account' });
    expect(remove.hasAttribute('disabled')).toBe(true);
    await enterCode(dialog, '12a345');
    expect((field as HTMLInputElement).value).toBe('12345');
    expect(remove.hasAttribute('disabled')).toBe(true);
    await enterCode(dialog, '123456');
    expect(remove.hasAttribute('disabled')).toBe(false);
    expect(posts('/v1/me/deletion')).toEqual([]);
  });

  test('a code pasted with a space in it keeps all six digits', async () => {
    const { dialog } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    const field = within(dialog).getByRole('textbox', { name: 'Code' }) as HTMLInputElement;

    await userEvent.fill(field, '123 456');

    expect(field.value).toBe('123456');
    expect(
      within(dialog).getByRole('button', { name: 'Delete account' }).hasAttribute('disabled'),
    ).toBe(false);
  });

  test('the code field says where the code was sent', async () => {
    const { dialog } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);

    const field = within(dialog).getByRole('textbox', { name: 'Code' });
    const described = (field.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(described).toContain('We sent a code to jane@example.com.');
  });

  test('the code field also says why a code was refused while that reason shows', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    state.deletionAnswers.push(refusal(400, 'invalid_code'));

    await submitCode(dialog, '123456');
    await within(dialog).findByRole('alert');

    const field = within(dialog).getByRole('textbox', { name: 'Code' });
    const described = (field.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(described).toEqual([
      'We sent a code to jane@example.com.',
      'That code is not correct. Check the email and try again.',
    ]);
  });

  test('each Resend code says when the new code was sent and that earlier codes stop working', async () => {
    const { dialog, posts } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    const first = new Date(2026, 10, 14, 15, 4, 5).getTime();
    const second = new Date(2026, 10, 14, 15, 4, 50).getTime();
    const now = vi.spyOn(Date, 'now').mockReturnValue(first);
    onTestFinished(() => now.mockRestore());
    const sentAt = (at: number) =>
      `We sent a new code at ${new Intl.DateTimeFormat('en', { timeStyle: 'medium' }).format(at)}. Codes from earlier emails no longer work.`;

    const resendStatus = () =>
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent)
        .filter((text) => text !== '');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Resend code' }));
    await waitFor(() => expect(resendStatus()).toEqual([sentAt(first)]));
    now.mockReturnValue(second);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resend code' }));

    await waitFor(() => expect(resendStatus()).toEqual([sentAt(second)]));
    expect(posts('/v1/me/deletion/code')).toHaveLength(3);
  });

  test('the resend note does not come back while a later code is being checked', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    const statuses = () =>
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent)
        .filter((text) => text !== '');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resend code' }));
    await waitFor(() => expect(statuses()).toHaveLength(1));
    state.deletionAnswers.push(refusal(400, 'invalid_code'));
    await submitCode(dialog, '123456');
    await within(dialog).findByRole('alert');
    const held = Promise.withResolvers<Response>();
    state.deletionAnswers.push(() => held.promise);

    await submitCode(dialog, '654321');
    await waitFor(() => expect(statuses()).toEqual(['Deleting']));

    held.resolve(refusal(400, 'invalid_code')());
    await within(dialog).findByRole('alert');
    expect(statuses()).toEqual([]);
  });

  test('closing and reopening the dialog keeps the code that was sent and asks for no new one', async () => {
    const { dialog, posts, state } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const zone = screen.getByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const reopened = await screen.findByRole('alertdialog', { name: 'Delete account?' });
    const field = await within(reopened).findByRole('textbox', { name: 'Code' });
    await waitFor(() => expect(field).toHaveFocus());
    state.deletionAnswers.push(refusal(400, 'invalid_code'));
    await submitCode(reopened, '123456');

    await within(reopened).findByRole('alert');
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '123456', digest: 'digest-full', workspaces: [], brains: [] },
    ]);
  });

  test('after a changed preview is accepted, closing and reopening the dialog checks the code against the changed preview', async () => {
    const { dialog, state, posts } = await openDialog(PLAIN_PREVIEW);
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = { ...PLAIN_PREVIEW, digest: 'digest-fresh' };
    state.preview = fresh;
    state.deletionAnswers.push(refusal(409, 'preview_changed', { preview: fresh }));
    await submitCode(dialog, '123456');
    await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await within(dialog).findByRole('textbox', { name: 'Code' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const zone = screen.getByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const reopened = await screen.findByRole('alertdialog', { name: 'Delete account?' });
    await within(reopened).findByRole('textbox', { name: 'Code' });
    state.deletionAnswers.push(refusal(400, 'invalid_code'));
    await submitCode(reopened, '123456');

    await within(reopened).findByRole('alert');
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '123456', digest: 'digest-plain', workspaces: [], brains: [] },
      { code: '123456', digest: 'digest-fresh', workspaces: [], brains: [] },
    ]);
  });

  test('reopening the dialog after the code expired starts from the consequences again', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(() =>
      Response.json({ expiresAt: new Date(Date.now() - 1).toISOString() }),
    );
    await toCodeStep(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const zone = screen.getByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const reopened = await screen.findByRole('alertdialog', { name: 'Delete account?' });

    expect(await within(reopened).findByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(within(reopened).queryByRole('textbox', { name: 'Code' })).toBeNull();
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
  });

  test.each([
    {
      name: 'a wrong code',
      answer: refusal(400, 'invalid_code'),
      message: 'That code is not correct. Check the email and try again.',
      invalid: true,
      toast: false,
      contact: false,
    },
    {
      name: 'too many tries',
      answer: refusal(400, 'too_many_attempts'),
      message: 'Too many attempts. Resend a new code.',
      invalid: true,
      toast: false,
      contact: false,
    },
    {
      name: 'an expired code',
      answer: refusal(400, 'code_expired'),
      message: 'That code has expired. Resend a new code.',
      invalid: true,
      toast: false,
      contact: false,
    },
    {
      name: 'a rate limit',
      answer: refusal(429, 'rate_limited', { retryAt: '2026-11-14T15:29:20.000Z' }),
      message: `Too many wrong codes. Try again at ${shortTime('2026-11-14T15:30:00.000Z')}.`,
      invalid: false,
      toast: false,
      contact: false,
    },
    {
      name: 'an unavailable service',
      answer: refusal(503, 'unavailable', { retryable: true }),
      message: "Couldn't delete your account. Try again.",
      invalid: false,
      toast: true,
      contact: true,
    },
    {
      name: 'a change still being applied',
      answer: refusal(409, 'busy', { retryable: true }),
      message: 'A workspace or brain change is still being applied. Try again in a moment.',
      invalid: false,
      toast: true,
      contact: false,
    },
    {
      name: 'an unavailable service that never says why',
      answer: () => new Response('service unavailable', { status: 503 }),
      message: "Couldn't delete your account. Try again.",
      invalid: false,
      toast: true,
      contact: true,
    },
    {
      name: 'a server error that says why',
      answer: refusal(500, 'internal'),
      message: "Couldn't delete your account. Try again.",
      invalid: false,
      toast: true,
      contact: true,
    },
    {
      name: 'a rejected request that never says why',
      answer: () => new Response('bad request', { status: 400 }),
      message: "Couldn't delete your account. Try again.",
      invalid: false,
      toast: true,
      contact: true,
    },
    {
      name: 'an answer that never says',
      answer: () => new Response('upstream error', { status: 502 }),
      message: "It isn't clear whether your account was deleted. Reload the page to check.",
      invalid: false,
      toast: true,
      contact: false,
    },
    {
      name: 'a request that never reaches Cloud',
      answer: unreachable,
      message: "It isn't clear whether your account was deleted. Reload the page to check.",
      invalid: false,
      toast: true,
      contact: false,
    },
  ] as const)(
    '$name shows its message and deletes nothing',
    async ({ answer, message, invalid, toast: toasted, contact }) => {
      renderWithI18n(<BaseToaster />);
      if (!toasted) {
        await act(async () => {
          toast.show({ title: 'Notification control', lifetime: { kind: 'until-closed' } });
        });
        expect(shownNotices().map(({ title }) => title)).toEqual(['Notification control']);
        act(() => toast.clearAll());
      }
      const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
      const navigations = catchPageNavigations();
      await toCodeStep(dialog);
      state.deletionAnswers.push(answer);

      await submitCode(dialog, '123456');

      expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
      expect(posts('/v1/me/deletion')).toEqual([
        {
          method: 'POST',
          path: '/v1/me/deletion',
          body: { code: '123456', digest: 'digest-full', workspaces: [], brains: [] },
          principal: JANE.userId,
        },
      ]);
      expect(state.signOuts).toBe(0);
      expect(navigations).toEqual([]);
      expect(screen.getByRole('alertdialog', { name: 'Delete account?' })).toBeTruthy();
      expect(contactLine(dialog) !== null).toBe(contact);
      const field = within(dialog).getByRole('textbox', { name: 'Code' });
      expect(field.getAttribute('aria-invalid')).toBe(invalid ? 'true' : null);
      if (invalid) await waitFor(() => expect(field).toHaveFocus());
      await userEvent.type(field, '1');
      expect(field.getAttribute('aria-invalid')).toBeNull();
      await waitFor(() =>
        expect(shownNotices().map(({ title }) => title)).toEqual(toasted ? [message] : []),
      );
    },
  );

  test('a deletion that never answers gives up at its deadline and says the outcome is unclear', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    const deadlines = holdRequestDeadlines();
    const stall = stalled();
    state.deletionAnswers.push(stall.answer);

    await submitCode(dialog, '123456');
    await waitFor(() => expect(posts('/v1/me/deletion')).toHaveLength(1));
    expect(within(dialog).queryByRole('alert')).toBeNull();
    deadlines.expire(stall.held.signal);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether your account was deleted. Reload the page to check.",
    );
  });

  test('a code request that never answers gives up at its deadline and offers another try', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    const deadlines = holdRequestDeadlines();
    const stall = stalled();
    state.codeAnswers.push(stall.answer);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));
    await waitFor(() => expect(posts('/v1/me/deletion/code')).toHaveLength(1));
    deadlines.expire(stall.held.signal);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "We couldn't send a code. Try again.",
    );
    expect(within(dialog).queryByRole('textbox', { name: 'Code' })).toBeNull();
  });

  test('a preview that changed shows the fresh consequences, and the same code then deletes against them', async () => {
    const { dialog, state, posts } = await openDialog(PLAIN_PREVIEW);
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = {
      ...PLAIN_PREVIEW,
      digest: 'digest-fresh',
      leavingWorkspaces: [{ workspaceId: LEDGER.workspaceId, name: 'Ledger', role: 'member' }],
    };
    state.deletionAnswers.push(refusal(409, 'preview_changed', { preview: fresh }));

    await submitCode(dialog, '123456');

    const note = await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    await waitFor(() => expect(note).toHaveFocus());
    expect(lines(dialog)).toContain('You leave Ledger. Its members can invite you back.');
    expect(navigations).toEqual([]);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '123456', digest: 'digest-plain', workspaces: [], brains: [] },
      { code: '123456', digest: 'digest-fresh', workspaces: [], brains: [] },
    ]);
  });

  test('a blocker that appears when the code is asked for shows instead of the code step', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(
      refusal(409, 'account_deletion_blocked', {
        preview: { ...FULL_PREVIEW, blockers: [{ reason: 'busy' }] },
      }),
    );

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));

    expect(
      await within(dialog).findByText(
        "A brain you created is still being set up. Try again once it's ready.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('textbox', { name: 'Code' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
    await waitFor(() =>
      expect(within(dialog).getByText("Your account can't be deleted yet.")).toHaveFocus(),
    );
  });

  test.each([
    { name: 'a code the mailer could not send', answer: refusal(503, 'email_unavailable') },
    { name: 'a code request that never reaches Cloud', answer: unreachable },
  ])('$name says so, names the email route, and stays on the consequences', async ({ answer }) => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(answer);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "We couldn't send a code. Try again.",
    );
    expect(contactLine(dialog)).not.toBeNull();
    expect(
      within(dialog).getByRole('link', { name: 'cancel@inkeep.com' }).getAttribute('href'),
    ).toBe('mailto:cancel@inkeep.com');
    expect(within(dialog).queryByRole('textbox', { name: 'Code' })).toBeNull();
  });

  test('too many codes says when to try again, at the next whole minute', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    state.codeAnswers.push(refusal(429, 'rate_limited', { retryAt: '2026-11-14T15:29:20.000Z' }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Email me a code' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      `Too many codes. Try again at ${shortTime('2026-11-14T15:30:00.000Z')}.`,
    );
    expect(within(dialog).queryByRole('textbox', { name: 'Code' })).toBeNull();
  });

  test('a preview that could not be read says so, names the email route, and Try again reads it', async () => {
    const server = deletionServer(FULL_PREVIEW);
    server.state.previewAnswers.push(() => new Response('upstream error', { status: 500 }));
    renderCloudWebAt('/~/account/profile', SHELL, server.answer);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't check what deleting your account changes.",
    );
    expect(contactLine(dialog)).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Email me a code' })).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

    expect(await within(dialog).findByRole('button', { name: 'Email me a code' })).toBeTruthy();
    expect(lines(dialog)[0]).toBe(
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
    );
  });

  test('a preview that never answers gives up at its deadline and offers another try', async () => {
    const server = deletionServer(FULL_PREVIEW);
    const stall = stalled();
    server.state.previewAnswers.push(stall.answer);
    renderCloudWebAt('/~/account/profile', SHELL, server.answer);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    const deadlines = holdRequestDeadlines();
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });
    await waitFor(() => expect(stall.held.signal).toBeDefined());
    expect(within(dialog).queryByRole('alert')).toBeNull();

    deadlines.expireAll();

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't check what deleting your account changes.",
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByRole('button', { name: 'Email me a code' })).toBeTruthy();
  });

  test('a code and a deletion asked for while the browser reports itself offline are still sent', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    onlineManager.setOnline(false);
    onTestFinished(() => onlineManager.setOnline(true));
    state.deletionAnswers.push(refusal(400, 'invalid_code'));

    await toCodeStep(dialog);
    await submitCode(dialog, '123456');

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'That code is not correct. Check the email and try again.',
    );
    expect(posts('/v1/me/deletion/code')).toHaveLength(1);
    expect(posts('/v1/me/deletion')).toHaveLength(1);
  });

  test('a preview that changes while the code is being read is not what the deletion is checked against', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);
    state.preview = {
      ...FULL_PREVIEW,
      digest: 'digest-unreviewed',
      deletedBrains: [
        ...FULL_PREVIEW.deletedBrains,
        {
          brainId: 'b0000015-0000-4000-8000-000000000000',
          name: 'Books',
          workspaceId: LEDGER.workspaceId,
          workspaceName: 'Ledger',
          people: [],
        },
      ],
    };
    const previewReads = () =>
      state.requests.filter(({ path }) => path === '/v1/me/deletion/preview').length;
    expect(previewReads()).toBe(1);

    await queryClient.invalidateQueries({
      queryKey: accountDeletionPreviewOptions({
        accountId: JANE.userId,
        handlesAccountAnswer: () => false,
      }).queryKey,
    });
    await waitFor(() => expect(previewReads()).toBe(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '123456', digest: 'digest-full', workspaces: [], brains: [] },
    ]);
  });

  test('the consequences open with focus on the dialog, not on a link inside it', async () => {
    const { dialog } = await openDialog(FULL_PREVIEW);

    await waitFor(() => expect(dialog).toHaveFocus());
  });

  test('a blocker this app does not know still blocks, as one bulleted entry that names the email route as the remedy', async () => {
    const server = deletionServer(FULL_PREVIEW);
    server.state.previewAnswers.push(() =>
      Response.json({
        ...FULL_PREVIEW,
        blockers: [{ reason: 'held_for_review', since: '2026-11-14' }, { reason: 'held_again' }],
      }),
    );
    renderCloudWebAt('/~/account/profile', SHELL, server.answer);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const blocked = await screen.findByRole('alertdialog', { name: 'Delete account?' });

    expect(await within(blocked).findByText("Your account can't be deleted yet.")).toBeTruthy();
    const unknown = within(blocked)
      .getAllByRole('listitem')
      .filter((item) => item.textContent?.startsWith('Something else has to change'));
    expect(unknown.map((item) => item.textContent)).toEqual([
      'Something else has to change before your account can be deleted. Email cancel@inkeep.com from the email address you sign in with.',
    ]);
    expect(getComputedStyle(unknown[0] as HTMLElement).display).toBe('list-item');
    expect(
      within(unknown[0] as HTMLElement)
        .getByRole('link', { name: 'cancel@inkeep.com' })
        .getAttribute('href'),
    ).toBe('mailto:cancel@inkeep.com');
    expect(within(blocked).queryByRole('button', { name: 'Email me a code' })).toBeNull();
    expect(lines(blocked)).toContain(
      'You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick who takes over what only you own.',
    );
  });

  test('a failed check after Try again on a blocker shows that the check failed, not the old blocker', async () => {
    const { dialog, state } = await openDialog({ ...FULL_PREVIEW, blockers: [{ reason: 'busy' }] });
    state.previewAnswers.push(() => new Response('upstream error', { status: 500 }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't check what deleting your account changes.",
    );
    expect(contactLine(dialog)).not.toBeNull();
    expect(
      within(dialog).queryByText(
        "A brain you created is still being set up. Try again once it's ready.",
      ),
    ).toBeNull();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Try again' })).toHaveFocus(),
    );
  });

  test('a preview that answers with a body it cannot read logs which fields failed, not their values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    const server = deletionServer(FULL_PREVIEW);
    server.state.previewAnswers.push(() =>
      Response.json(
        { ...FULL_PREVIEW, email: 7, leavingWorkspaces: [{ workspaceId: 'ws_acme' }] },
        { headers: { 'x-request-id': 'req_unreadable' } },
      ),
    );
    renderCloudWebAt('/~/account/profile', SHELL, server.answer);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't check what deleting your account changes.",
    );
    const unreadable = warn.mock.calls.filter(
      ([message]) => message === '[account-deletion] preview not understood',
    );
    expect(unreadable).toEqual([
      [
        '[account-deletion] preview not understood',
        {
          path: '/v1/me/deletion/preview',
          status: 200,
          requestId: 'req_unreadable',
          fields: ['email', 'leavingWorkspaces.0.name', 'leavingWorkspaces.0.role'],
        },
      ],
    ]);
  });

  test('a preview that answers with a server error is not logged as a body it could not read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    const server = deletionServer(FULL_PREVIEW);
    server.state.previewAnswers.push(() => new Response('upstream error', { status: 500 }));
    renderCloudWebAt('/~/account/profile', SHELL, server.answer);
    const zone = await screen.findByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete account?' });

    await within(dialog).findByRole('alert');
    expect(
      warn.mock.calls.filter(
        ([message]) => message === '[account-deletion] preview not understood',
      ),
    ).toEqual([]);
  });

  test('after the deletion the shell does not answer the ended session with anything else while signing out', async () => {
    const { dialog, state, fake } = await openDialog(FULL_PREVIEW);
    const signOut = Promise.withResolvers<Response>();
    state.signOutAnswer = () => signOut.promise;
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);
    await submitCode(dialog, '654321');
    await waitFor(() => expect(state.signOuts).toBe(1));
    fake.failNext('workspaces.list', { status: 401 });

    expect(await readWorkspacesFresh(fake)).toEqual({ read: 'refused', sent: 1 });
    expect(hasAccountSessionEnded()).toBe(false);
    expect(screen.queryByText("You're signed out")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
    expect(navigations).toEqual([]);

    signOut.resolve(Response.json({ code: 'unauthorized' }, { status: 401 }));
    await waitFor(() => expect(navigations).toHaveLength(1));
  });

  test('after the deletion the shell does not answer the ended session with anything else when signing out fails', async () => {
    const { dialog, state, fake } = await openDialog(FULL_PREVIEW);
    state.signOutAnswer = () => new Response('unavailable', { status: 503 });
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);
    await submitCode(dialog, '654321');
    await waitFor(() => expect(navigations).toHaveLength(1));
    fake.failNext('workspaces.list', { status: 401 });

    expect(await readWorkspacesFresh(fake)).toEqual({ read: 'refused', sent: 1 });
    expect(hasAccountSessionEnded()).toBe(false);
    expect(screen.queryByText("You're signed out")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
    expect(navigations).toHaveLength(1);
  });

  test('each change of the dialog state is traced with its trigger and the answer it got', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.disable();
    trace.setGlobalTracerProvider(provider);
    onTestFinished(async () => {
      await provider.shutdown();
      trace.disable();
    });
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    await toCodeStep(dialog);
    state.deletionAnswers.push(refusal(400, 'invalid_code'));

    await submitCode(dialog, '123456');
    await within(dialog).findByRole('alert');

    const traced = async () => {
      await provider.forceFlush();
      return exporter
        .getFinishedSpans()
        .filter((span) => span.name === 'ok.account_deletion.transition')
        .map(({ attributes: { trigger, from, to, outcome } }) =>
          [trigger, from, to, outcome].filter((part) => part !== undefined).join(' '),
        );
    };
    await waitFor(async () =>
      expect(await traced()).toContain('deletion-answered entering:deleting entering wrong-code'),
    );
    expect(await traced()).toEqual([
      'opened closed reviewing',
      'code-requested reviewing reviewing:sending-code',
      'code-answered reviewing:sending-code entering sent',
      'deletion-requested entering entering:deleting',
      'deletion-answered entering:deleting entering wrong-code',
    ]);
  });

  test('after the deletion the dialog keeps saying it is deleting while the next page loads', async () => {
    const { dialog } = await openDialog(FULL_PREVIEW);
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);

    await submitCode(dialog, '654321');
    await waitFor(() => expect(navigations).toHaveLength(1));

    const remove = within(dialog).getByRole('button', { name: 'Deleting' });
    expect(remove.getAttribute('aria-busy')).toBe('true');
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' }).getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Deleting');
  });

  test('a deleted account signs this browser out and opens sign-in saying the account was deleted', async () => {
    const { dialog, state, posts } = await openDialog(FULL_PREVIEW);
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);

    await submitCode(dialog, '654321');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      { code: '654321', digest: 'digest-full', workspaces: [], brains: [] },
    ]);
    expect(state.signOuts).toBe(1);
    const landed = new URL(navigations[0]?.url ?? '');
    expect(`${landed.pathname}${landed.search}`).toBe('/welcome?notice=account-deleted');
  });

  test('a deleted account clears what this browser kept for it even when signing out fails', async () => {
    const { dialog, state } = await openDialog(FULL_PREVIEW);
    rememberLastWorkspace(JANE.userId, 'acme');
    expect(readLastWorkspace(JANE.userId)).toBe('acme');
    state.signOutAnswer = () => new Response('unavailable', { status: 503 });
    const navigations = catchPageNavigations();
    await toCodeStep(dialog);

    await submitCode(dialog, '654321');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(state.signOuts).toBe(1);
    expect(readLastWorkspace(JANE.userId)).toBeNull();
  });
});

describe('handing over what only you own', () => {
  async function choose(dialog: HTMLElement, picker: string, option: RegExp) {
    await userEvent.click(within(dialog).getByRole('combobox', { name: picker }));
    await userEvent.click(await screen.findByRole('option', { name: option }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  }

  test('workspaces you own alone are open and must each get a choice before a code can be asked for', async () => {
    const { dialog, posts } = await openDialog(OWNER_PREVIEW);
    const workspaces = within(dialog).getByRole('list', { name: /^Workspaces only you own/ });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });

    expect(within(workspaces).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog).getByText('2 need a new Owner')).toBeTruthy();
    expect(send).toBeDisabled();
    expect(lines(dialog)).toContain('Pick a new Owner for each workspace to continue.');

    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    expect(send).toBeDisabled();
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);

    expect(send).toBeEnabled();
    expect(lines(dialog)).not.toContain('Pick a new Owner for each workspace to continue.');
    expect(within(dialog).getByText('1 handed over · 1 deleted')).toBeTruthy();
    expect(lines(dialog)).toContain(
      'New Owners take over when your account is deleted. Until then nothing changes.',
    );
    expect(lines(dialog)).toContain(
      'Alone is deleted for everyone when your account is deleted, with its brains. Its published pages go offline.',
    );
    expect(lines(dialog)).toContain(
      'Pages and comments you wrote in other brains stay, with your name.',
    );
    expect(lines(dialog)).toContain(
      "You can come back by signing in with jane@example.com. Before December 14, 2026, that also brings back your Personal workspace. It doesn't bring back Alone.",
    );
    expect(lines(dialog)).toContain('You leave Labs. Its members can invite you back.');
    expect(lines(dialog).some((line) => line?.includes('Alone. Its members'))).toBe(false);
    expect(posts('/v1/me/deletion/code')).toEqual([]);
  });

  test('the Owner picker searches names and emails, groups Admins before Members, and keeps Delete with my account below the list', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(search).toHaveFocus());
    const groups = () =>
      screen.getAllByRole('group').map((group) => ({
        label: document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent,
        people: within(group)
          .getAllByRole('option')
          .map((option) => within(option).getByText(/@example\.com$/).textContent),
      }));
    const pinned = screen.getByRole('option', { name: 'Delete with my account' });
    expect(groups()).toEqual([
      { label: 'Admins', people: ['priya@example.com'] },
      { label: 'Members', people: ['jordan@example.com', 'sam@example.com'] },
    ]);
    expect(pinned.closest('[role="group"]')).toBeNull();

    await userEvent.type(search, 'PRI');
    expect(groups()).toEqual([{ label: 'Admins', people: ['priya@example.com'] }]);

    await userEvent.clear(search);
    await userEvent.type(search, 'sam@');
    expect(groups()).toEqual([{ label: 'Members', people: ['sam@example.com'] }]);

    await userEvent.clear(search);
    await userEvent.type(search, 'zed');
    expect(screen.getByText(exactTextContent('No one in Labs matches “zed”'))).toBeTruthy();
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Delete with my account',
    ]);
  });

  test('the Owner picker works from the keyboard, shows the pick on its trigger, and Escape returns to the trigger', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const trigger = within(dialog).getByRole('combobox', { name: 'What happens to Labs' });

    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(search).toHaveFocus());
    await userEvent.keyboard('pri{Enter}');

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(trigger.textContent).toContain('Priya Shah');
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Search by name or email' })).toHaveFocus(),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());

    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    onTestFinished(() => {
      if (vi.isFakeTimers()) vi.useRealTimers();
    });
    try {
      await userEvent.keyboard('{Enter}');
      expect(await screen.findByRole('option', { name: /^Priya Shah/ })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(trigger).toHaveFocus();
      await userEvent.keyboard('{Escape}');
    } finally {
      await act(() => vi.advanceTimersToNextFrame());
      vi.useRealTimers();
    }
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByRole('alertdialog', { name: 'Delete account?' })).toBeTruthy();

    await userEvent.keyboard('{Enter}');
    const reopened = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(reopened).toHaveFocus());
    const highlighted = () =>
      screen.queryAllByRole('option').find((option) => option.hasAttribute('data-highlighted'))
        ?.textContent;
    const seen: (string | undefined)[] = [highlighted()];
    for (let step = 0; step < 3; step += 1) {
      await userEvent.keyboard('{ArrowDown}');
      seen.push(highlighted());
    }
    expect(seen).toEqual([
      'PPriya Shahpriya@example.comAdmin',
      'JJordan Leejordan@example.comMember',
      'SSam Riverasam@example.comMember',
      'Delete with my account',
    ]);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(trigger.textContent).toContain('Delete with my account');
    await waitFor(() => expect(trigger).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog', { name: 'Delete account?' })).toBeNull(),
    );
  });

  test('Email me a code is red like the Danger zone Delete button', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const zoneDelete = screen.getByRole('button', { name: 'Delete account', hidden: true });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Priya Shah/ }));
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Alone' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Delete with my account' }));
    await waitFor(() => expect(send).toBeEnabled());

    expect(getComputedStyle(send).backgroundColor).toBe(
      getComputedStyle(zoneDelete).backgroundColor,
    );
    expect(getComputedStyle(send).color).toBe(getComputedStyle(zoneDelete).color);
  });

  test.each([
    ['zed', 'zed'],
    ['one letter', 'z'],
    ['a match extended to none', 'pz'],
  ])(
    'a search that matches nobody (%s), then Enter, leaves the choice as it was',
    async (_, query) => {
      const { dialog } = await openDialog(OWNER_PREVIEW);
      const trigger = within(dialog).getByRole('combobox', { name: 'What happens to Labs' });

      await userEvent.click(trigger);
      const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
      await waitFor(() => expect(search).toHaveFocus());
      await userEvent.keyboard(query);
      await screen.findByText(exactTextContent(`No one in Labs matches “${query}”`));
      await userEvent.keyboard('{Enter}');

      expect(trigger.textContent).toContain('Pick a new Owner');
      expect(within(dialog).getByText('2 need a new Owner')).toBeTruthy();
    },
  );

  test('after a search that matches nobody, arrowing down to Delete with my account and pressing Enter still picks it', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const trigger = within(dialog).getByRole('combobox', { name: 'What happens to Labs' });

    await userEvent.click(trigger);
    const search = await screen.findByRole('combobox', { name: 'Search by name or email' });
    await waitFor(() => expect(search).toHaveFocus());
    await userEvent.keyboard('z');
    await screen.findByText(exactTextContent('No one in Labs matches “z”'));
    await userEvent.keyboard('{ArrowDown}{Enter}');

    await waitFor(() => expect(trigger.textContent).toContain('Delete with my account'));
  });

  test('a workspace with no one to hand it to and a blocker on deleting it is shown as waiting on that blocker, not as needing a new Owner', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [
        { ...LABS, subscription: null, brainCount: 2, deletionBlocker: null },
        {
          workspaceId: 'ws_alone',
          name: 'Alone',
          subscription: null,
          brainCount: 1,
          deletionBlocker: { reason: 'setup_unfinished' },
        },
      ],
    });

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Priya Shah/ }));

    const card = within(dialog).getByRole('button', { name: /^Workspaces only you own/ });
    await waitFor(() => expect(card.textContent).toContain("1 can't be deleted yet"));
    expect(card.textContent).not.toContain('needs a new Owner');
    expect(lines(dialog)).not.toContain('Pick a new Owner for each workspace to continue.');
    expect(lines(dialog)).toContain(
      "A brain in it is still being set up, so it can't be deleted right now. Try again once it's ready.",
    );
    expect(within(dialog).getByRole('button', { name: 'Email me a code' })).toBeDisabled();
  });

  test('a brain left at Delete with my account opens its picker with no pick checked', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const brains = await openBrains(dialog);

    await userEvent.click(
      within(brains).getByRole('combobox', { name: 'What happens to Roadmap' }),
    );
    await screen.findByRole('combobox', { name: 'Search by name or email' });

    expect(
      screen
        .getAllByRole('option')
        .filter((option) => option.getAttribute('aria-selected') === 'true'),
    ).toEqual([]);
  });

  test('brain rows name their workspace as where the brain is', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const brains = await openBrains(dialog);

    expect(
      within(brains)
        .getAllByRole('listitem')
        .map(
          (row) =>
            within(row).getByText(
              (_, element) =>
                element?.tagName === 'SPAN' && (element.textContent ?? '').startsWith('in Labs'),
            ).textContent,
        ),
    ).toEqual(['in Labs · 2 people', 'in Labs']);
  });

  test('the pages note says only other brains keep your writing once a brain is deleted, and drops the qualifier when it is handed over', async () => {
    const { dialog } = await openDialog({
      ...PLAIN_PREVIEW,
      personalWorkspaces: [],
      workspaceMembers: [
        { workspaceId: ACME.workspaceId, members: [{ ...PRIYA, role: 'member' }] },
      ],
      deletedBrains: [
        {
          brainId: 'b0000022-0000-4000-8000-000000000000',
          name: 'Solo',
          workspaceId: ACME.workspaceId,
          workspaceName: 'Acme',
          people: [],
        },
      ],
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'member' }],
    });
    expect(lines(dialog)).toContain(
      'Pages and comments you wrote in other brains stay, with your name.',
    );

    await openBrains(dialog);
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Solo' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Priya Shah/ }));

    await waitFor(() =>
      expect(lines(dialog)).toContain('Pages and comments you wrote stay, with your name.'),
    );
    expect(lines(dialog)).not.toContain(
      'Pages and comments you wrote in other brains stay, with your name.',
    );
  });

  test('with only a Personal workspace, or only files shared as a guest, no note says your writing stays', async () => {
    const { dialog } = await openDialog(PLAIN_PREVIEW);
    expect(lines(dialog).some((line) => line?.startsWith('Pages and comments'))).toBe(false);
    cleanupCloudWeb();

    const guest = await openDialog({
      ...PLAIN_PREVIEW,
      leavingWorkspaces: [{ workspaceId: ACME.workspaceId, name: 'Acme', role: 'guest' }],
    });
    expect(lines(guest.dialog).some((line) => line?.startsWith('Pages and comments'))).toBe(false);
  });

  test('several subscriptions that end each name their workspace', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      personalWorkspaces: [JANE_PERSONAL],
      soleOwnedWorkspaces: [
        {
          ...LABS,
          subscription: { planId: 'team', planName: 'Team', status: 'active' },
          brainCount: 2,
          deletionBlocker: null,
        },
        {
          workspaceId: 'ws_alone',
          name: 'Alone',
          subscription: null,
          brainCount: 0,
          deletionBlocker: null,
        },
      ],
    });
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Delete with my account' }));

    await waitFor(() =>
      expect(lines(dialog)).toEqual(
        expect.arrayContaining([
          "The Max subscription of Jane Doe ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
          "The Team subscription of Labs ends today and won't renew. Any refund follows §7 of the Self-Serve Terms.",
        ]),
      ),
    );
    expect(lines(dialog).some((line) => line?.startsWith('Your Max subscription'))).toBe(false);
  });

  test('a workspace with no other members offers only Delete with my account', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Alone' }));
    const options = await screen.findAllByRole('option');

    expect(options.map((option) => option.textContent)).toEqual(['Delete with my account']);
  });

  test('a brain picker lists its people with their role first, then the rest of its workspace', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    const brains = await openBrains(dialog);

    await userEvent.click(
      within(brains).getByRole('combobox', { name: 'What happens to Roadmap' }),
    );
    const options = await screen.findAllByRole('option');

    expect(options.map((option) => option.textContent)).toEqual([
      'PPriya Shahpriya@example.comEditor',
      'JJordan Leejordan@example.comViewer',
      'SSam Riverasam@example.comMember',
      'Delete with my account',
    ]);
    expect(
      screen.getAllByRole('group').map((group) => [
        group.getAttribute('aria-labelledby') === null
          ? null
          : document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent,
        within(group)
          .getAllByRole('option')
          .map((option) => within(option).getByText(/@example\.com$/).textContent),
      ]),
    ).toEqual([
      ['In Roadmap', ['priya@example.com', 'jordan@example.com']],
      ['Others in Labs', ['sam@example.com']],
    ]);
  });

  test('Delete account sends each choice after the code, and a brain left at Delete is sent as nothing', async () => {
    const { dialog, posts } = await openDialog(OWNER_PREVIEW);
    const navigations = catchPageNavigations();
    await choose(dialog, 'What happens to Labs', /^Jordan Lee/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    const brains = await openBrains(dialog);
    const brainsCard = within(dialog).getByRole('button', { name: /^Brains only you own/ });
    expect(brainsCard.textContent).toContain('2 deleted');
    await choose(dialog, 'What happens to Roadmap', /^Priya Shah/);
    expect(within(brains).getAllByRole('listitem')).toHaveLength(2);
    expect(brainsCard.textContent).toContain('1 handed over · 1 deleted');

    await toCodeStep(dialog);
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion/code').map((request) => request.body)).toEqual([{}]);
    expect(posts('/v1/me/deletion').map((request) => request.body)).toEqual([
      {
        code: '123456',
        digest: 'digest-owner',
        workspaces: [
          { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: JORDAN.userId },
          { workspaceId: 'ws_alone', action: 'delete' },
        ],
        brains: [{ brainId: 'b000001f-0000-4000-8000-000000000000', newOwnerId: PRIYA.userId }],
      },
    ]);
  });

  test('brains of a workspace deleted with the account leave the brains list, and no note promises what you wrote there stays', async () => {
    const { dialog } = await openDialog(OWNER_PREVIEW);
    expect(within(dialog).getByRole('button', { name: /^Brains only you own · 2/ })).toBeTruthy();

    await choose(dialog, 'What happens to Labs', /^Delete with my account$/);

    expect(within(dialog).queryByRole('button', { name: /^Brains only you own/ })).toBeNull();
    expect(lines(dialog).some((line) => line?.startsWith('Pages and comments you wrote'))).toBe(
      false,
    );
  });

  test('Cancel after picking sends nothing, and reopening starts with no picks', async () => {
    const { dialog, state } = await openDialog(OWNER_PREVIEW);
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const zone = screen.getByRole('region', { name: 'Danger zone' });
    await userEvent.click(within(zone).getByRole('button', { name: 'Delete account' }));
    const reopened = await screen.findByRole('alertdialog', { name: 'Delete account?' });
    await within(reopened).findByText('2 need a new Owner');

    expect(state.requests.filter((request) => request.method !== 'GET')).toEqual([]);
    expect(within(reopened).getByRole('button', { name: 'Email me a code' })).toBeDisabled();
  });

  test('a new Owner who left since the preview is dropped from the refreshed list, and the code waits for a new pick', async () => {
    const { dialog, state, posts } = await openDialog(OWNER_PREVIEW);
    const navigations = catchPageNavigations();
    await choose(dialog, 'What happens to Labs', /^Priya Shah/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = {
      ...OWNER_PREVIEW,
      digest: 'digest-fresh',
      workspaceMembers: [
        { workspaceId: LABS.workspaceId, members: [{ ...JORDAN, role: 'member' }] },
        { workspaceId: 'ws_alone', members: [] },
      ],
    };
    state.deletionAnswers.push(refusal(409, 'preview_changed', { preview: fresh }));

    await submitCode(dialog, '123456');

    await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    expect(within(dialog).getByText('1 needs a new Owner')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeDisabled();
    await choose(dialog, 'What happens to Labs', /^Jordan Lee/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion').at(-1)?.body).toEqual({
      code: '123456',
      digest: 'digest-fresh',
      workspaces: [
        { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: JORDAN.userId },
        { workspaceId: 'ws_alone', action: 'delete' },
      ],
      brains: [],
    });
  });

  test('a brain whose picked new Owner left since the preview asks for a new pick before the code is used again', async () => {
    const { dialog, state, posts } = await openDialog(OWNER_PREVIEW);
    const navigations = catchPageNavigations();
    await choose(dialog, 'What happens to Labs', /^Jordan Lee/);
    await choose(dialog, 'What happens to Alone', /^Delete with my account$/);
    await openBrains(dialog);
    await choose(dialog, 'What happens to Roadmap', /^Priya Shah/);
    await toCodeStep(dialog);
    const fresh: AccountDeletionPreview = {
      ...OWNER_PREVIEW,
      digest: 'digest-fresh',
      workspaceMembers: [
        {
          workspaceId: LABS.workspaceId,
          members: [
            { ...JORDAN, role: 'member' },
            { ...SAM, role: 'member' },
          ],
        },
        { workspaceId: 'ws_alone', members: [] },
      ],
      deletedBrains: OWNER_PREVIEW.deletedBrains.map((brain) => ({
        ...brain,
        people: brain.people.filter((person) => person.userId !== PRIYA.userId),
      })),
    };
    state.deletionAnswers.push(refusal(409, 'preview_changed', { preview: fresh }));

    await submitCode(dialog, '123456');

    await within(dialog).findByText(
      'What deleting your account changes is different now. Review it, then continue.',
    );
    const brains = within(dialog).getByRole('list', { name: /^Brains only you own/ });
    const roadmap = within(brains).getByRole('combobox', { name: 'What happens to Roadmap' });
    expect(roadmap.textContent).toBe('Pick a new Owner');
    expect(roadmap).toHaveAccessibleDescription(
      "The new Owner you picked can't take it over anymore. Pick another, or delete it with your account.",
    );
    expect(
      within(brains).getByText(/^The new Owner you picked can't take it over anymore/),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: /^Brains only you own/ }).textContent,
    ).toContain('1 needs a new Owner');
    const next = within(dialog).getByRole('button', { name: 'Continue' });
    expect(next).toBeDisabled();

    await choose(dialog, 'What happens to Roadmap', /^Delete with my account$/);
    expect(next).toBeEnabled();
    await userEvent.click(next);
    await submitCode(dialog, '123456');

    await waitFor(() => expect(navigations).toHaveLength(1));
    expect(posts('/v1/me/deletion').at(-1)?.body).toEqual({
      code: '123456',
      digest: 'digest-fresh',
      workspaces: [
        { workspaceId: LABS.workspaceId, action: 'hand_over', newOwnerId: JORDAN.userId },
        { workspaceId: 'ws_alone', action: 'delete' },
      ],
      brains: [],
    });
  });

  test('a workspace that cannot be deleted here says why and keeps Delete with my account unavailable', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [
        {
          ...LABS,
          subscription: null,
          brainCount: 33,
          deletionBlocker: { reason: 'workspace_deletion_limit', maximum: 32 },
        },
      ],
    });

    expect(
      within(dialog).getByText(
        (_, element) =>
          element?.tagName === 'P' &&
          element.textContent ===
            "It has more than 32 brains, so it can't be deleted here. Contact support@inkeep.com.",
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole('combobox', { name: 'What happens to Labs' }),
    ).toHaveAccessibleDescription(
      "It has more than 32 brains, so it can't be deleted here. Contact support@inkeep.com.",
    );
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    expect(await screen.findByRole('option', { name: 'Delete with my account' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
  test.each([
    [
      'changes_pending',
      "Access changes in it are still being applied, so it can't be deleted right now. Try again in a few minutes.",
    ],
    [
      'setup_unfinished',
      "A brain in it is still being set up, so it can't be deleted right now. Try again once it's ready.",
    ],
    [
      'brain_access_blocked',
      "An earlier access change to a brain in it needs a fix first, so it can't be deleted here. Contact support@inkeep.com.",
    ],
  ] as const)(
    'a workspace whose %s keeps it from being deleted says so and offers only a new Owner',
    async (reason, note) => {
      const { dialog } = await openDialog({
        ...OWNER_PREVIEW,
        soleOwnedWorkspaces: [
          { ...LABS, subscription: null, brainCount: 2, deletionBlocker: { reason } },
        ],
      });

      expect(
        within(dialog).getByText(
          (_, element) => element?.tagName === 'P' && element.textContent === note,
        ),
      ).toBeTruthy();
      await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
      expect(await screen.findByRole('option', { name: 'Delete with my account' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    },
  );

  test('workspaces chosen for deletion with more brains together than one deletion takes keep the code back until one is handed over', async () => {
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [
        { ...LABS, subscription: null, brainCount: 20, deletionBlocker: null },
        {
          workspaceId: 'ws_alone',
          name: 'Alone',
          subscription: null,
          brainCount: 13,
          deletionBlocker: null,
        },
      ],
    });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });
    const note =
      'The workspaces you chose to delete have more than 32 brains together. Pick a new Owner for some of them, or email cancel@inkeep.com from the email address you sign in with.';
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Delete with my account' }));
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Alone' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Delete with my account' }));

    await waitFor(() => expect(lines(dialog)).toContain(note));
    expect(send).toBeDisabled();

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'What happens to Labs' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Priya Shah/ }));

    await waitFor(() => expect(send).toBeEnabled());
    expect(lines(dialog)).not.toContain(note);
  });

  test('more brains of one workspace left to be deleted than the limit keeps the code back until some are handed over', async () => {
    const many = Array.from({ length: 33 }, (_, index) => ({
      brainId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `Brain ${index}`,
      workspaceId: LABS.workspaceId,
      workspaceName: 'Labs',
      people: [],
    }));
    const { dialog } = await openDialog({
      ...OWNER_PREVIEW,
      soleOwnedWorkspaces: [],
      deletedBrains: many,
    });
    const send = within(dialog).getByRole('button', { name: 'Email me a code' });
    const note =
      'More than 32 brains of Labs would be deleted with your account. Pick a new Owner for some of them, or email cancel@inkeep.com from the email address you sign in with.';

    expect(send).toBeDisabled();
    expect(lines(dialog)).toContain(note);
    expect(within(dialog).getByRole('list', { name: /^Brains only you own/ })).toBeVisible();

    await choose(dialog, 'What happens to Brain 0', /^Priya Shah/);

    expect(send).toBeEnabled();
    expect(lines(dialog)).not.toContain(note);
  });
});
