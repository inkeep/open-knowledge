import {
  createPublicApiClient,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { routeTree } from '@/routeTree.gen';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { InvitationApp } from './InvitationApp';

const { signOutBrowser, endAccountSession, submitSubscribe } = vi.hoisted(() => ({
  signOutBrowser: vi.fn<() => Promise<string | null>>(),
  endAccountSession: vi.fn(),
  submitSubscribe: vi.fn<typeof import('@/lib/subscribe').submitSubscribe>(),
}));

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

vi.mock('@/components/launcher/web-launcher-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher/web-launcher-data')>()),
  signOutBrowser,
}));

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  endAccountSession,
}));

const ID = 'inv-1';
const LONG_WORKSPACE = 'Acme Research and Development Workspace for International Collaborators';
const FUTURE = new Date(Date.now() + 7 * 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

const STATUS: Record<string, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  SERVICE_UNAVAILABLE: 503,
};

async function refusal(code: string): Promise<never> {
  const failing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(STATUS[code] ?? 500, code, code),
  });
  throw await failing.me.invitations.get({ invitationId: ID }).then(
    () => new Error('expected the call to fail'),
    (error: unknown) => error,
  );
}

function preview(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'workspace',
    id: ID,
    email: 'ana@example.test',
    role: 'member',
    status: 'pending',
    expiresAt: FUTURE,
    workspaceName: 'Acme',
    inviterName: 'Grace',
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'workspace',
    id: ID,
    workspaceId: 'w1',
    workspaceName: 'Acme',
    invitedBy: {
      id: 'user-inviter',
      name: 'Grace',
      image: null,
      email: 'inviter@example.test',
    },
    role: 'member',
    status: 'pending',
    expiresAt: FUTURE,
    projects: [{ projectId: 'p1', name: 'Handbook', role: 'viewer' }],
    member: false,
    acceptedByYou: false,
    ...overrides,
  };
}

interface FakeApi {
  preview: () => Promise<unknown>;
  me: () => Promise<unknown>;
  get: () => Promise<unknown>;
  accept: () => Promise<unknown>;
  decline: () => Promise<unknown>;
  workspaces: () => Promise<unknown>;
  updateMe: (input: unknown) => Promise<unknown>;
  settings: () => Promise<unknown>;
  updateSettings: (input: unknown) => Promise<unknown>;
}

let api: FakeApi;
const calls: (keyof FakeApi)[] = [];
const assign = vi.fn<(href: string) => void>();

function client(): PublicApiClient {
  const record = (name: keyof FakeApi) => (input: unknown) => {
    calls.push(name);
    return api[name](input);
  };
  return {
    invitations: { get: record('preview') },
    me: {
      invitations: {
        get: record('get'),
        accept: record('accept'),
        decline: record('decline'),
      },
      get: record('me'),
      update: record('updateMe'),
      settings: { get: record('settings'), update: record('updateSettings') },
    },
    workspaces: { list: record('workspaces') },
  } as unknown as PublicApiClient;
}

const SEAT_ANSWERS: Record<string, readonly [number, string, Record<string, unknown>]> = {
  seat_payment_failed: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'payment_failed' }],
  seat_billing_blocked: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'billing_blocked' }],
  seat_billing_unavailable: [503, 'BILLING_UNAVAILABLE', { seat: true }],
};

function seatRefusal(reason: string): Promise<unknown> {
  const answer = SEAT_ANSWERS[reason];
  if (answer === undefined) throw new Error(`no seat answer for ${reason}`);
  const [status, code, data] = answer;
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  }).me.invitations.accept({ invitationId: ID });
}

function acceptRefusal(status: number, code: string, data: Record<string, unknown>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  }).me.invitations.accept({ invitationId: ID });
}

function renderInvitation() {
  return renderWithI18n(
    <InvitationApp invitationId={ID} connect={async () => client()} navigation={{ assign }} />,
  );
}

function quietWarnings() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  return warn;
}

beforeEach(() => {
  calls.length = 0;
  api = {
    preview: async () => preview(),
    me: async () => ({ id: 'u1', name: 'Ada', email: 'ada@example.test', deactivatedAt: null }),
    get: async () => detail(),
    accept: async () => detail({ status: 'accepted', member: true, acceptedByYou: true }),
    decline: async () => detail({ status: 'declined' }),
    workspaces: async () => ({ items: [{ id: 'w1' }], nextCursor: null }),
    updateMe: async () => ({}),
    settings: async () => ({ settings: {} }),
    updateSettings: async () => ({ settings: {} }),
  };
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  assign.mockReset();
  signOutBrowser.mockReset();
  endAccountSession.mockReset();
});

describe('a pending invitation for someone with no workspace', () => {
  const NEWSLETTER = 'Email me product updates and tips';
  const nameField = () => screen.findByRole<HTMLInputElement>('textbox', { name: 'Your name' });
  const join = () => userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
  const landsInWorkspace = () =>
    waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  const subscribedSettings = (value: boolean) => ({
    settings: {
      'emails.subscribedToMarketing': {
        value,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });

  beforeEach(() => {
    api.workspaces = async () => ({ items: [], nextCursor: null });
  });

  test('asks for their name, filled in, and offers the newsletter, unchecked', async () => {
    renderInvitation();
    expect((await nameField()).value).toBe('Ada');
    expect(screen.getByRole('checkbox', { name: NEWSLETTER }).getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  test('asks someone who already has a workspace for neither', async () => {
    api.workspaces = async () => ({ items: [{ id: 'w1' }], nextCursor: null });
    renderInvitation();
    await screen.findByRole('button', { name: 'Join Acme' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  test('saves a changed name before joining, so the team sees it', async () => {
    const updates = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({}));
    api.updateMe = updates;
    renderInvitation();
    await userEvent.fill(await nameField(), ' Ada Lovelace ');
    await join();
    await landsInWorkspace();
    expect(updates.mock.calls).toEqual([[{ name: 'Ada Lovelace' }]]);
    expect(calls.indexOf('updateMe')).toBeLessThan(calls.indexOf('accept'));
  });

  test('joins without saving an unchanged name or subscribing from an unchecked box', async () => {
    renderInvitation();
    await nameField();
    await join();
    await landsInWorkspace();
    expect(calls).not.toContain('updateMe');
    expect(calls).not.toContain('updateSettings');
    expect(submitSubscribe).not.toHaveBeenCalled();
  });

  test('a checked box subscribes the account’s email and records it once they have joined', async () => {
    submitSubscribe.mockImplementation(async () => {
      expect(calls).toContain('accept');
      return { ok: true };
    });
    const updates = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({}));
    api.updateSettings = updates;
    renderInvitation();
    await nameField();
    await userEvent.click(screen.getByText(NEWSLETTER));
    await join();
    await landsInWorkspace();
    expect(submitSubscribe.mock.calls).toEqual([['ada@example.test', 'onboarding']]);
    expect(updates.mock.calls).toEqual([[{ set: { 'emails.subscribedToMarketing': true } }]]);
  });

  test('a join that fails subscribes nobody and keeps what they entered', async () => {
    quietWarnings();
    api.accept = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const name = await nameField();
    await userEvent.fill(name, 'Ada Lovelace');
    await userEvent.click(screen.getByText(NEWSLETTER));
    await join();
    await screen.findByTestId('invitation-action-unavailable');
    expect(submitSubscribe).not.toHaveBeenCalled();
    expect(name.value).toBe('Ada Lovelace');
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');
  });

  test('asks for a missing name next to the field and does not join', async () => {
    renderInvitation();
    const name = await nameField();
    await userEvent.fill(name, '  ');
    await join();
    expect(await screen.findByText('Enter your name.')).toBeTruthy();
    expect(document.activeElement).toBe(name);
    expect(calls).not.toContain('accept');
  });

  test('still joins when the name cannot be saved', async () => {
    quietWarnings();
    api.updateMe = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    await join();
    await landsInWorkspace();
  });

  test('asks them to sign in again when the session ended before the name was saved', async () => {
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    api.updateMe = async () => refusal('UNAUTHORIZED');
    api.me = async () => refusal('UNAUTHORIZED');
    await join();
    await screen.findByTestId('invitation-signed-out');
    expect(calls).not.toContain('accept');
  });

  test('joins when Enter is pressed in the name field', async () => {
    renderInvitation();
    await userEvent.click(await nameField());
    await userEvent.keyboard('{Enter}');
    await landsInWorkspace();
  });

  test('does not offer the newsletter to an account that already subscribed', async () => {
    api.settings = async () => subscribedSettings(true);
    renderInvitation();
    await nameField();
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
  });

  test('declining saves no name and subscribes nobody', async () => {
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    await userEvent.click(screen.getByText(NEWSLETTER));
    await userEvent.click(screen.getByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/setup?notice=invitation-declined'));
    expect(calls).not.toContain('updateMe');
    expect(submitSubscribe).not.toHaveBeenCalled();
  });
});

describe('a pending invitation for the signed-in recipient', () => {
  test('names the workspace, inviter, role, account and expiry, does not list stored brains, and joins on Accept', async () => {
    api.get = async () => detail({ workspaceName: LONG_WORKSPACE });
    let release = () => {};
    const accepts = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ kind: 'workspace', workspaceId: 'w1' });
        }),
    );
    api.accept = accepts;
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain(`Join ${LONG_WORKSPACE}`);
    expect(card.textContent).toContain('Grace invited you to join as a member.');
    expect(card.textContent).toContain('ada@example.test');
    expect(card.textContent).not.toContain('Handbook');
    expect(card.textContent).toMatch(/This invitation expires on .+\./);
    expect(screen.queryByTestId('invitation-already-member')).toBeNull();

    const accept = screen.getByRole('button', { name: `Join ${LONG_WORKSPACE}` });
    expect(accept.scrollWidth).toBeLessThanOrEqual(accept.clientWidth);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('');
    expect(accept.contains(status)).toBe(false);
    await userEvent.click(accept);
    await waitFor(() => expect(accept.getAttribute('aria-busy')).toBe('true'));
    expect(accept.textContent).toBe('Joining');
    expect(status.textContent).toBe(`Joining ${LONG_WORKSPACE}…`);
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(accept);
    expect(screen.getByTestId('invitation-decline').hasAttribute('disabled')).toBe(true);
    accept.click();
    expect(accepts).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  });

  test.each([
    [
      'seat_payment_failed',
      'invitation-seat-payment-failed',
      false,
      "This workspace's payment didn't go through. We've let the owners know. Try again later.",
    ],
    [
      'seat_billing_blocked',
      'invitation-seat-billing-blocked',
      false,
      "This workspace's billing needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.",
    ],
    [
      'seat_billing_unavailable',
      'invitation-seat-billing-unavailable',
      true,
      'We could not add you to Acme right now. Try again in a moment.',
    ],
  ])(
    'explains a seat refused with %s, keeps the invitation open, and joins when accepted again',
    async (reason, testId, _retryable, message) => {
      const accepts = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => seatRefusal(reason))
        .mockResolvedValue({ kind: 'workspace', workspaceId: 'w1' });
      api.accept = accepts;
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      const failure = await screen.findByTestId(testId);
      expect(failure.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(failure));
      expect(screen.queryByTestId('invitation-refused')).toBeNull();
      const accept = screen.getByTestId('invitation-accept');
      expect(accept.textContent).toBe('Join Acme');
      expect(assign).not.toHaveBeenCalled();

      await userEvent.click(accept);
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
      expect(accepts).toHaveBeenCalledTimes(2);
    },
  );
  test('tells an existing member they already belong, without promising project access', async () => {
    api.get = async () => detail({ member: true, role: 'admin' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain('as an admin');
    expect(screen.getByTestId('invitation-already-member').textContent).toBe(
      'You are already a member of Acme.',
    );
  });

  test('names no role when the invitation carries a workspace role this version does not know', async () => {
    api.get = async () => detail({ role: 'billing' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain('Join Acme');
    expect(card.textContent).toContain('Grace invited you to join.');
  });

  test('declines only after confirmation, then returns to the projects of a person with a workspace', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    expect(calls).not.toContain('decline');
    const confirm = await screen.findByTestId('invitation-confirm-decline');
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'This link will stop working. To join later, you need a new invitation from Grace, unless Acme lets people from your company join.',
    );
    await userEvent.click(confirm);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(calls).toContain('decline');
  });

  test.each([
    ['after nothing else', false],
    ['not to an earlier Accept failure', true],
  ])(
    'returns focus to Decline, %s, when the confirmation is cancelled',
    async (_case, acceptFailedFirst) => {
      if (acceptFailedFirst) {
        quietWarnings();
        api.accept = async () => refusal('SERVICE_UNAVAILABLE');
      }
      renderInvitation();
      if (acceptFailedFirst) {
        await userEvent.click(await screen.findByTestId('invitation-accept'));
        await screen.findByTestId('invitation-action-unavailable');
      }
      const decline = await screen.findByTestId('invitation-decline');
      await userEvent.click(decline);
      await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(decline));
      expect(calls).not.toContain('decline');
    },
  );

  test('moves focus to the failure message, not Decline, when declining cannot reach the service', async () => {
    quietWarnings();
    api.decline = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(message));
  });

  test('keeps the confirmation open and the decline running when Escape is pressed while declining', async () => {
    let release = () => {};
    const declines = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ id: ID, status: 'declined' });
        }),
    );
    api.decline = declines;
    renderInvitation();
    const decline = await screen.findByTestId('invitation-decline');
    await userEvent.click(decline);
    await screen.findByRole('alertdialog');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await userEvent.click(decline);
    const dialog = await screen.findByRole('alertdialog');
    const confirm = screen.getByTestId('invitation-confirm-decline');
    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(true));
    expect(declines).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(dialog.hasAttribute('data-open')).toBe(true);
    expect(screen.getByRole('alertdialog')).toBe(dialog);

    release();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(declines).toHaveBeenCalledTimes(1);
  });

  test('returns focus to Decline when a later confirmation is cancelled after declining failed', async () => {
    quietWarnings();
    api.decline = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const decline = await screen.findByTestId('invitation-decline');
    await userEvent.click(decline);
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(message));

    await userEvent.click(decline);
    await screen.findByRole('alertdialog');
    expect(screen.getByTestId('invitation-action-unavailable')).toBe(message);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(decline));
    expect(screen.getByTestId('invitation-action-unavailable')).toBe(message);
  });

  test('sends a person with no workspace to workspace setup after declining', async () => {
    api.workspaces = async () => ({ items: [], nextCursor: null });
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/setup?notice=invitation-declined'));
  });

  test('re-checks the invitation when Accept is refused and shows that it ended meanwhile', async () => {
    api.accept = async () => refusal('CONFLICT');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.preview = async () => preview({ status: 'canceled' });
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-ended-canceled');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(assign).not.toHaveBeenCalled();
  });

  test('moves focus to the re-read view when a refused Accept lands on another account', async () => {
    api.accept = async () => refusal('NOT_FOUND');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.get = async () => refusal('NOT_FOUND');
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-wrong-account');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
  });

  test('explains a refusal when the invitation still reads as pending', async () => {
    api.accept = async () => refusal('FORBIDDEN');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
      'This invitation cannot be accepted right now. Ask Grace for a new invitation.',
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('invitation-pending').querySelector('h1'),
      ),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  test('points to support, not a new invitation, when Accept is refused without a reason and the invitation still reads as pending', async () => {
    api.accept = async () => refusal('CONFLICT');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    const refused = await screen.findByTestId('invitation-refused');
    expect(refused.textContent).toBe(
      'This invitation cannot be accepted right now. If this keeps happening, contact support at support@openknowledge.com.',
    );
    expect(refused.textContent).not.toContain('for a new invitation');
    expect(assign).not.toHaveBeenCalled();
  });

  test('re-reads without blaming the invitation when Accept says signed out but the invitation still reads as pending', async () => {
    api.accept = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(calls.filter((name) => name === 'preview')).toHaveLength(2));
    const card = await screen.findByTestId('invitation-pending');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(screen.queryByTestId('invitation-refused')).toBeNull();
  });

  test('shows the signed-out view when the session ended before Accept', async () => {
    api.accept = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-signed-out');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(screen.queryByTestId('invitation-unconfirmed')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  test.each([
    [
      'busy',
      409,
      'CONCURRENT_OPERATION',
      {},
      'invitation-busy',
      "Another change to Acme was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    ],
    [
      'administrator_required',
      409,
      'ADMINISTRATOR_REQUIRED',
      {},
      'invitation-administrator-required',
      'An administrator of Acme needs to make a change before you can join. Your invitation still works, so try again once they have.',
    ],
    [
      'workspace_read_only',
      409,
      'WORKSPACE_READ_ONLY',
      { reasons: ['workspace_read_only'] },
      'invitation-workspace-read-only',
      'Acme is read-only until a workspace owner subscribes. Your invitation still works once they do.',
    ],
    [
      'brain_access_blocked',
      409,
      'BRAIN_ACCESS_BLOCKED',
      { brainId: 'brain-1' },
      'invitation-brain-access-blocked',
      "A brain in this invitation to Acme can't be shared until we fix a problem with it. Your invitation still works once it's fixed.",
    ],
    [
      'brain_setting_up',
      409,
      'BRAIN_SETTING_UP',
      {},
      'invitation-brain-setting-up',
      "A brain in your invitation to Acme is still being set up, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    ],
  ] as const)(
    'says what an Accept refused with %s means, without asking for a new invitation, and joins when accepted again',
    async (_reason, status, code, data, testId, message) => {
      quietWarnings();
      const accepts = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => acceptRefusal(status, code, data))
        .mockResolvedValue({ kind: 'workspace', workspaceId: 'w1' });
      api.accept = accepts;
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      const failure = await screen.findByTestId(testId);
      expect(failure.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(failure));
      expect(screen.queryByTestId('invitation-refused')).toBeNull();
      expect(screen.getByTestId('invitation-pending').textContent).not.toContain(
        'for a new invitation',
      );
      expect(calls.filter((call) => call === 'get')).toHaveLength(1);
      const accept = screen.getByTestId('invitation-accept');
      expect(accept.textContent).toBe('Join Acme');
      expect(assign).not.toHaveBeenCalled();

      await userEvent.click(accept);
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
      expect(accepts).toHaveBeenCalledTimes(2);
    },
  );

  test.each([
    ['invitation_unusable', 'INVITATION_UNUSABLE'],
    ['a reason this page does not know', 'A_LATER_CAUSE'],
  ])(
    'still asks for a new invitation when Accept is refused with %s and the invitation reads as pending',
    async (_reason, code) => {
      quietWarnings();
      api.accept = () => acceptRefusal(409, code, {});
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
        'This invitation cannot be accepted right now. Ask Grace for a new invitation.',
      );
    },
  );

  test('asks to try again, with focus on the message, when Accept cannot reach the service', async () => {
    quietWarnings();
    api.accept = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    expect(message.textContent).toContain('Your answer was not saved. Try again in a moment.');
    await waitFor(() => expect(document.activeElement).toBe(message));
    expect(screen.queryByTestId('invitation-unconfirmed')).toBeNull();
    expect(screen.getByTestId('invitation-accept').getAttribute('aria-disabled')).toBe('false');
  });

  test('does not claim success or failure when the outcome of Accept is unknown', async () => {
    quietWarnings();
    api.accept = async () => {
      throw new Error('Output validation failed');
    };
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    expect((await screen.findByTestId('invitation-unconfirmed')).textContent).toContain(
      'It may have been saved.',
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('an invitation page restored after going back', () => {
  function pageTransition(type: 'pagehide' | 'pageshow') {
    return act(async () => {
      window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    });
  }

  async function goBackToThePage() {
    await pageTransition('pagehide');
    await pageTransition('pageshow');
  }

  test('shows the invitation as joined once it was accepted', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () => detail({ status: 'accepted', acceptedByYou: true, member: true });
    await goBackToThePage();
    expect(await screen.findByTestId('invitation-already-joined')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Acme' })).toBeTruthy();
  });

  test('shows the invitation as declined once it was declined', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    api.preview = async () => preview({ status: 'declined' });
    await goBackToThePage();
    expect(await screen.findByTestId('invitation-ended-declined')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('keeps an Accept that is still being answered, without reading the invitation again', async () => {
    const answer = Promise.withResolvers<unknown>();
    api.accept = () => answer.promise;
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(calls).toContain('accept'));
    const reads = calls.filter((call) => call === 'get').length;
    await goBackToThePage();
    expect(screen.getByTestId('invitation-pending')).toBeTruthy();
    expect(calls.filter((call) => call === 'get')).toHaveLength(reads);
    await act(async () => answer.resolve({ kind: 'workspace', workspaceId: 'w1' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  });
});

describe('an invitation that has ended', () => {
  test('lets the account that accepted it open the workspace when they are still a member', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () =>
      detail({
        status: 'accepted',
        acceptedByYou: true,
        member: true,
        workspaceName: LONG_WORKSPACE,
      });
    renderInvitation();
    const card = await screen.findByTestId('invitation-already-joined');
    expect(
      screen.getByRole('heading', { name: `You're already in ${LONG_WORKSPACE}` }),
    ).toBeTruthy();
    expect(card.textContent).toContain('This invite was used.');
    expect(assign).not.toHaveBeenCalled();
    const open = screen.getByRole('link', { name: `Open ${LONG_WORKSPACE}` });
    expect(open.getAttribute('href')).toBe('/~/workspaces/w1?arrival=invited');
    expect(open.scrollWidth).toBeLessThanOrEqual(open.clientWidth);
  });

  test('Open waits for workspace access that is still being applied, instead of saying the page is not available', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () =>
      detail({ status: 'accepted', acceptedByYou: true, member: true, workspaceId: 'ws_acme' });
    renderInvitation();
    const href = (await screen.findByRole('link', { name: 'Open Acme' })).getAttribute('href');
    cleanup();
    const fake = installSettingsApi({ workspaces: [] });
    onTestFinished(() => {
      queryClient.clear();
      fake.uninstall();
    });
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [href ?? ''] }),
      trailingSlash: 'preserve',
      scrollRestoration: false,
      defaultHashScrollIntoView: false,
      disableGlobalCatchBoundary: true,
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Your workspace access is being applied' });
    expect(screen.queryByRole('heading', { name: "This page isn't available" })).toBeNull();
  });

  test.each([
    [
      'expired',
      { expiresAt: PAST },
      'This invite has expired',
      'Ask Grace to invite you to Acme again.',
    ],
    ['canceled', { status: 'canceled' }, 'This invitation was canceled', 'was canceled'],
    [
      'declined',
      { status: 'declined' },
      'You declined this invitation',
      'You declined this invitation to Acme.',
    ],
  ])('explains a %s invitation to the invited account', async (ending, state, title, text) => {
    api.preview = async () => preview(state);
    renderInvitation();
    const card = await screen.findByTestId(`invitation-ended-${ending}`);
    expect(screen.getByRole('heading').textContent).toBe(title);
    expect(card.textContent).toContain(text);
    if (ending !== 'expired') expect(card.textContent).toContain('Ask Grace for a new invitation.');
    const home = screen.getByTestId('invitation-go-home');
    expect(home.tagName).toBe('A');
    expect(home.getAttribute('href')).toBe('/');
  });

  test.each([
    ['the account', 'me', '[invitation] account failed'],
    ['the invitation', 'get', '[invitation] invitation failed'],
  ] as const)(
    'still explains an ended link when %s cannot be read, and logs why',
    async (_case, read, log) => {
      const warn = quietWarnings();
      api.preview = async () => preview({ status: 'declined' });
      api[read] = async () => refusal('SERVICE_UNAVAILABLE');
      renderInvitation();
      const card = await screen.findByTestId('invitation-ended-declined');
      expect(card.textContent).toContain(
        read === 'me'
          ? 'You declined this invitation to Acme.'
          : 'This invitation to Acme was declined.',
      );
      expect(screen.queryByTestId('invitation-unavailable')).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        log,
        expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
      );
    },
  );

  test('explains an ended link to a signed-out visitor without claiming they declined it', async () => {
    api.preview = async () => preview({ status: 'declined' });
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-declined');
    expect(screen.getByRole('heading').textContent).toBe('This invitation was declined');
    expect(card.textContent).toContain('This invitation to Acme was declined.');
    expect(card.textContent).not.toContain('You declined');
    expect(screen.getByTestId('invitation-go-home').getAttribute('href')).toBe('/');
    expect(endAccountSession).toHaveBeenCalled();
  });

  test.each([
    ['canceled', { status: 'canceled' }],
    ['expired', { status: 'expired' }],
    ['unknown', { status: 'archived' }],
  ])('offers a signed-out visitor Home on a %s invitation', async (ending, state) => {
    api.preview = async () => preview(state);
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    await screen.findByTestId(`invitation-ended-${ending}`);
    const home = screen.getByTestId('invitation-go-home');
    expect(home.tagName).toBe('A');
    expect(home.getAttribute('href')).toBe('/');
  });

  test('explains an ended link to another signed-in account without claiming they declined it', async () => {
    api.preview = async () => preview({ status: 'declined' });
    api.me = async () => ({
      id: 'u2',
      name: 'Bo',
      email: 'bo@example.test',
      deactivatedAt: null,
    });
    api.get = async () => refusal('NOT_FOUND');
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-declined');
    expect(card.textContent).toContain('This invitation to Acme was declined.');
    expect(screen.getByTestId('invitation-go-home')).toBeTruthy();
  });

  test('ends an invitation in a state it does not know without naming a reason', async () => {
    api.preview = async () => preview({ status: 'archived' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-unknown');
    expect(screen.getByRole('heading').textContent).toBe('This invitation is no longer valid');
    expect(card.textContent).toContain('Ask Grace for a new invitation.');
    expect(card.textContent).not.toContain('canceled');
  });

  test('names a generic inviter when the inviter is no longer known', async () => {
    api.preview = async () => preview({ status: 'canceled', inviterName: null });
    renderInvitation();
    expect((await screen.findByTestId('invitation-ended-canceled')).textContent).toContain(
      'Ask the person who sent this invitation for a new one.',
    );
  });

  test('asks for a new invitation when the person who accepted it was removed since', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () => detail({ status: 'accepted', acceptedByYou: true, member: false });
    renderInvitation();
    expect((await screen.findByTestId('invitation-ended-removed')).textContent).toContain(
      'This invitation to Acme was already used, and you are no longer a member.',
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('the invitation link opened by someone else', () => {
  test('shows a signed-out visitor the invited email and does not fill it in at sign-in', async () => {
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-signed-out');
    expect(screen.getByRole('heading', { name: 'Sign in or create an account' })).toBeTruthy();
    expect(card.textContent).toContain('Use ana@example.test to accept.');
    expect(card.textContent).toContain('Grace invited you to join Acme');
    const signIn = screen.getByTestId('invitation-sign-in');
    expect(signIn.tagName).toBe('A');
    expect(signIn.getAttribute('href')).toBe(`/welcome?invitation=${ID}`);
  });

  test("uses the email's generic phrases when the preview withholds unsafe names", async () => {
    api.preview = async () => preview({ workspaceName: null, inviterName: null });
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-signed-out');
    expect(screen.getByRole('heading', { name: 'Sign in or create an account' })).toBeTruthy();
    expect(card.textContent).toContain('Use ana@example.test to accept.');
    expect(card.textContent).toContain('You were invited to join an OpenKnowledge workspace');
    expect(card.textContent).not.toContain('null');
  });

  test('asks a signed-out visitor to sign in to open an accepted invitation', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.me = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    expect((await screen.findByTestId('invitation-signed-out')).textContent).toContain(
      'This invitation to ana@example.test was already accepted. Sign in with that email address to open Acme.',
    );
    expect(screen.getByTestId('invitation-sign-in').getAttribute('href')).toBe(
      `/welcome?invitation=${ID}&mode=login`,
    );
  });

  test.each([
    [
      'a pending',
      'pending',
      'Grace invited ana@example.test to join Acme. Switch to that account to accept it.',
      `/welcome?invitation=${ID}`,
    ],
    [
      'an accepted',
      'accepted',
      'This invitation to ana@example.test was already accepted. Switch to that account to open Acme.',
      `/welcome?invitation=${ID}&mode=login`,
    ],
  ])(
    'names the account and the invited email on %s link for the wrong account, and switches account',
    async (_case, status, ask, destination) => {
      api.preview = async () => preview({ status });
      api.me = async () => ({
        id: 'u2',
        name: 'Bo',
        email: 'bo@example.test',
        deactivatedAt: null,
      });
      api.get = async () => refusal('NOT_FOUND');
      signOutBrowser.mockResolvedValue('/');
      renderInvitation();
      const card = await screen.findByTestId('invitation-wrong-account');
      expect(card.textContent).toContain(ask);
      expect(screen.getByRole('heading').textContent).toBe('This invite is for ana@example.test');
      await userEvent.click(screen.getByTestId('invitation-switch-account'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith(destination));
      expect(signOutBrowser).toHaveBeenCalledTimes(1);
    },
  );

  test('stays put and says so when signing out fails', async () => {
    api.me = async () => ({
      id: 'u2',
      name: 'Bo',
      email: 'bo@example.test',
      deactivatedAt: null,
    });
    api.get = async () => refusal('NOT_FOUND');
    signOutBrowser.mockResolvedValue(null);
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-switch-account'));
    expect(await screen.findByText('Sign-out did not finish. Try again.')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  test('reports an unknown link and an unreachable service differently, and retries the latter', async () => {
    quietWarnings();
    api.preview = async () => refusal('NOT_FOUND');
    renderInvitation();
    expect(await screen.findByTestId('invitation-not-found')).toBeTruthy();
    cleanup();

    api.preview = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const retry = await screen.findByTestId('invitation-retry');
    api.preview = async () => preview();
    await userEvent.click(retry);
    expect(await screen.findByTestId('invitation-pending')).toBeTruthy();
  });
});

describe('the signed-in account on an invitation for another account', () => {
  test('is named in the line under the heading', async () => {
    api.get = async () => refusal('NOT_FOUND');
    api.me = async () => ({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.test',
      image: null,
      deactivatedAt: null,
    });
    renderInvitation();
    const card = await screen.findByTestId('invitation-wrong-account');
    expect(card.textContent).toContain('Signed in as');
    expect(card.textContent).toContain('ada@example.test');
  });
});

describe('an invitation the service never answers', () => {
  test('stops waiting at the client deadline and offers to try again', async () => {
    quietWarnings();
    const sent = Promise.withResolvers<void>();
    let requests = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        requests += 1;
        if (requests === 4) sent.resolve();
        return new Promise<Response>(() => {});
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    renderWithI18n(<InvitationApp invitationId={ID} navigation={{ assign }} />);
    await sent.promise;

    await act(() => vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1));
    expect(screen.getByTestId('invitation-loading')).toBeTruthy();
    expect(screen.queryByTestId('invitation-unavailable')).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1));
    await vi.waitFor(() => expect(screen.getByTestId('invitation-unavailable')).toBeTruthy());
    expect(screen.getByTestId('invitation-retry')).toBeTruthy();
    expect(requests).toBe(4);
  });
});

const DELETED_ADA = {
  id: 'user_ada_lovelace_000000000000000000',
  name: 'Ada',
  email: 'ada@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: new Date(2026, 10, 13, 12).toISOString(),
} as const;

describe('an invitation opened by a deleted account', () => {
  test('shows the deleted-account screen instead of the invitation, and the invitation once the account is reactivated', async () => {
    const fake = installSettingsApi({
      account: DELETED_ADA,
      workspaces: [{ workspaceId: 'ws_other', name: 'Other', alias: 'other' }],
    });
    onTestFinished(() => {
      queryClient.clear();
      fake.uninstall();
    });
    api.me = async () => DELETED_ADA;
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <InvitationApp invitationId={ID} connect={async () => client()} navigation={{ assign }} />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(screen.queryByTestId('invitation-pending')).toBeNull();
    expect(calls).not.toContain('accept');

    api.me = async () => ({ ...DELETED_ADA, deactivatedAt: null });
    await userEvent.click(screen.getByRole('button', { name: 'Reactivate account' }));

    expect(await screen.findByTestId('invitation-pending')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /This account was deleted/ })).toBeNull();
  });
});

describe('a pending invitation after the browser translates the page', () => {
  test('Accept shows Joining, then offers Join again when it cannot reach the service', async () => {
    quietWarnings();
    api.get = async () => detail({ workspaceName: 'Acme' });
    const answer = Promise.withResolvers<void>();
    api.accept = () => answer.promise.then(() => refusal('SERVICE_UNAVAILABLE'));
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    translateTextLikeChrome(document.body);

    await userEvent.click(accept);
    await waitFor(() => expect(accept.getAttribute('aria-busy')).toBe('true'));
    expect(accept.textContent).toBe('Joining');
    translateTextLikeChrome(document.body);
    answer.resolve();

    await screen.findByTestId('invitation-action-unavailable');
    expect(accept.isConnected).toBe(true);
    expect(accept.getAttribute('aria-busy')).toBe('false');
    expect(accept.textContent).toBe('Join Acme');
  });
});
