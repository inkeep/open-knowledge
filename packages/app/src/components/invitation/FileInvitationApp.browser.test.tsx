import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FileInvitationApp } from './FileInvitationApp';

const { signOutBrowser, endAccountSession } = vi.hoisted(() => ({
  signOutBrowser: vi.fn<() => Promise<string | null>>(),
  endAccountSession: vi.fn(),
}));

vi.mock('@/components/launcher/web-launcher-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher/web-launcher-data')>()),
  signOutBrowser,
}));

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  endAccountSession,
}));

const LINK = { invitationId: 'finv_1', token: 't'.repeat(43) };
const RECIPIENT_LINK = { invitationId: 'finv_01mav2m0g0e008000000000001', token: 'A'.repeat(43) };
const FUTURE = new Date(Date.now() + 7 * 86_400_000).toISOString();

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  INVITATION_UNUSABLE: 409,
  SERVICE_UNAVAILABLE: 503,
};

async function refusal(code: string): Promise<never> {
  const failing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(STATUS[code] ?? 500, code, code),
  });
  throw await failing.me.invitations.get({ invitationId: LINK.invitationId }).then(
    () => new Error('expected the call to fail'),
    (error: unknown) => error,
  );
}

function preview(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'document',
    id: LINK.invitationId,
    email: 'jamie@acme.test',
    status: 'pending',
    expiresAt: FUTURE,
    documentTitle: 'Q4 roadmap',
    inviterName: 'Priya Shah',
    viewer: 'signed-out',
    ...overrides,
  };
}

function invitationForYou(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'document',
    id: LINK.invitationId,
    workspaceId: 'ws_acme',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    brainId: '12345678-1234-4312-8111-123456789abc',
    brainAlias: 'roadmaps',
    documentId: '12345678-1234-4312-8111-123456789abd',
    email: 'jamie@acme.test',
    role: 'viewer',
    status: 'pending',
    invitedBy: { userId: 'user_priya', name: 'Priya Shah', email: 'priya@acme.test', image: null },
    createdAt: '2026-11-01T00:00:00.000Z',
    expiresAt: FUTURE,
    documentTitle: 'Q4 roadmap',
    path: 'Q4 roadmap.md',
    acceptedByYou: false,
    ...overrides,
  };
}

type Viewer = 'signed-out' | 'recipient' | 'other-account';

function readAs(viewer: Viewer): (input: unknown) => Promise<unknown> {
  if (viewer === 'recipient') return vi.fn(async () => invitationForYou());
  return vi.fn(() => refusal(viewer === 'signed-out' ? 'UNAUTHORIZED' : 'NOT_FOUND'));
}

interface FakeApi {
  preview: (input: unknown) => Promise<unknown>;
  mine: (input: unknown) => Promise<unknown>;
  me: () => Promise<unknown>;
  accept: (input: unknown) => Promise<unknown>;
}

let api: FakeApi;
const assign = vi.fn<(href: string) => void>();
const replace = vi.fn<(href: string) => void>();

function client(): PublicApiClient {
  return {
    invitations: { preview: (input: unknown) => api.preview(input) },
    me: {
      get: () => api.me(),
      invitations: {
        get: (input: unknown) => api.mine(input),
        accept: (input: unknown) => api.accept(input),
      },
    },
  } as unknown as PublicApiClient;
}

function renderPage(link = LINK, apiClient = client()) {
  return renderWithI18n(
    <FileInvitationApp
      link={link}
      connect={async () => apiClient}
      navigation={{ assign, replace }}
    />,
  );
}

function renderRecipientInvitation(accept: () => Response) {
  const { invitationId } = RECIPIENT_LINK;
  const apiClient = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === `/v1/invitations/${invitationId}/preview`) {
        expect(url.searchParams.get('token')).toBe(RECIPIENT_LINK.token);
        return Response.json(preview({ id: invitationId, viewer: 'recipient' }));
      }
      expect(url.searchParams.has('token')).toBe(false);
      expect(await request.text()).not.toContain(RECIPIENT_LINK.token);
      if (request.method === 'GET' && url.pathname === `/v1/me/invitations/${invitationId}`)
        return Response.json(invitationForYou({ id: invitationId }));
      if (request.method === 'POST' && url.pathname === `/v1/me/invitations/${invitationId}/accept`)
        return accept();
      throw new Error(`Unexpected invitation request: ${request.method} ${url.pathname}`);
    },
  });
  return renderPage(RECIPIENT_LINK, apiClient);
}

function readOnlyRefusal(): Response {
  return publicApiError(
    409,
    'WORKSPACE_READ_ONLY',
    "This file's workspace is read-only until a workspace owner subscribes in Billing.",
    { reasons: ['workspace_read_only'] },
  );
}

function linkQuery(href: string) {
  return new URL(href, 'https://cloud.example.test').searchParams;
}

beforeEach(() => {
  api = {
    preview: vi.fn(async () => preview()),
    mine: readAs('signed-out'),
    me: vi.fn(async () => ({ email: 'jamie.lee@gmail.test', deactivatedAt: null })),
    accept: vi.fn(async () =>
      invitationForYou({
        status: 'accepted',
        acceptedByYou: true,
        url: 'https://cloud.example.test/acme/roadmaps/~/Q4%20roadmap.md',
      }),
    ),
  };
});

afterEach(() => {
  cleanup();
  assign.mockReset();
  replace.mockReset();
  signOutBrowser.mockReset();
  endAccountSession.mockReset();
});

describe('FileInvitationApp', () => {
  test('an unfamiliar signed-in invitation cannot be accepted automatically', async () => {
    api.mine = vi.fn(async () => ({ kind: 'unknown', raw: { kind: 'collection' } }));
    renderPage();
    expect(await screen.findByTestId('file-invitation-unsupported')).toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('an unsupported invitation cannot be accepted automatically', async () => {
    api.preview = vi.fn(async () => ({
      kind: 'unknown',
      raw: { kind: 'collection' },
    }));
    renderPage();
    expect(await screen.findByTestId('file-invitation-unsupported')).toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  test('a signed-out visitor sees who shared which file with which address and can sign in', async () => {
    renderPage();
    const card = await screen.findByTestId('file-invitation-signed-out');
    expect(card.textContent).toContain('Priya Shah shared Q4 roadmap with you');
    expect(card.textContent).toContain('Use jamie@acme.test to open it.');
    const query = linkQuery(
      screen.getByTestId('file-invitation-sign-in').getAttribute('href') ?? '',
    );
    expect(query.get('email')).toBe('jamie@acme.test');
    expect(query.get('next')).toBe(`/file-invitations/finv_1?token=${LINK.token}`);
    expect(api.preview).toHaveBeenCalledWith(LINK);
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a signed-out visitor to an accepted invitation is sent to log in', async () => {
    api.preview = vi.fn(async () => preview({ status: 'accepted' }));
    renderPage();
    await screen.findByTestId('file-invitation-signed-out');
    const href = screen.getByTestId('file-invitation-sign-in').getAttribute('href') ?? '';
    expect(linkQuery(href).get('mode')).toBe('login');
  });

  test('names a file it cannot show as a file', async () => {
    api.preview = vi.fn(async () => preview({ documentTitle: null, inviterName: null }));
    renderPage();
    expect((await screen.findByTestId('file-invitation-signed-out')).textContent).toContain(
      'Someone shared a file with you',
    );
  });

  test('the invited account accepts and lands on the file', async () => {
    api.mine = readAs('recipient');
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/acme/roadmaps/~/Q4%20roadmap.md'));
    expect(assign).not.toHaveBeenCalled();
    expect(api.mine).toHaveBeenCalledWith({ invitationId: LINK.invitationId });
    expect(api.accept).toHaveBeenCalledWith({ invitationId: LINK.invitationId });
  });

  test('another account is told whose invitation it is, and switching returns to the link with the invited address prefilled', async () => {
    api.mine = readAs('other-account');
    signOutBrowser.mockResolvedValue('/');
    renderPage();
    const card = await screen.findByTestId('file-invitation-wrong-account');
    expect(card.textContent).toContain(
      'Priya Shah shared Q4 roadmap with jamie@acme.test. Switch to that account to open it.',
    );
    expect(card.textContent).toContain('jamie.lee@gmail.test');
    expect(api.accept).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('file-invitation-switch-account'));
    await waitFor(() => expect(assign).toHaveBeenCalledOnce());
    const query = linkQuery(assign.mock.calls[0]?.[0] ?? '');
    expect(query.get('email')).toBe('jamie@acme.test');
    expect(query.get('next')).toBe(`/file-invitations/finv_1?token=${LINK.token}`);
  });

  test('a failed sign-out keeps the visitor on the page with an alert', async () => {
    api.mine = readAs('other-account');
    signOutBrowser.mockResolvedValue(null);
    renderPage();
    await userEvent.click(await screen.findByTestId('file-invitation-switch-account'));
    const alert = await screen.findByTestId('file-invitation-sign-out-failed');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(assign).not.toHaveBeenCalled();
  });

  test('an ended session while checking the account ends the account session', async () => {
    api.mine = readAs('other-account');
    api.me = vi.fn(() => refusal('UNAUTHORIZED'));
    renderPage();
    expect(await screen.findByTestId('file-invitation-signed-out')).toBeTruthy();
    expect(endAccountSession).toHaveBeenCalled();
  });

  test('an expired invitation asks the sharer for a new one', async () => {
    api.preview = vi.fn(async () => preview({ status: 'expired' }));
    renderPage();
    const card = await screen.findByTestId('file-invitation-ended-expired');
    expect(card.textContent).toContain('This invitation has expired');
    expect(card.textContent).toContain('Ask Priya Shah for a new invitation.');
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a canceled invitation asks the sharer for a new one', async () => {
    api.preview = vi.fn(async () => preview({ status: 'canceled', documentTitle: null }));
    const rendered = renderPage();
    const heading = await screen.findByRole('heading', {
      name: 'This invitation is no longer valid',
    });
    expect(heading).toBeTruthy();
    expect(rendered.container.textContent).toContain('Ask Priya Shah for a new invitation.');
    expect(api.accept).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  test('a read-only workspace keeps the invitation pending without asking for a replacement', async () => {
    const rendered = renderRecipientInvitation(readOnlyRefusal);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'This invitation is still pending' }),
    ).toBeVisible();
    expect(
      screen.getByText('This workspace is read-only until a workspace owner subscribes.'),
    ).toBeVisible();
    expect(rendered.container.textContent).not.toContain('Your invitation still works');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(rendered.container.textContent).not.toMatch(/new (?:one|invitation)/i);
    expect(rendered.container.textContent).not.toMatch(/acme|roadmap/i);
    expect(replace).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  test('the recipient can retry the same invitation after the workspace owner subscribes', async () => {
    const destination = '/acme/roadmaps/~/Q4%20roadmap.md';
    const pendingTitle = 'This invitation is still pending';
    let readOnly = true;
    const accept = vi.fn(() =>
      readOnly
        ? readOnlyRefusal()
        : Response.json({
            ...invitationForYou({
              id: RECIPIENT_LINK.invitationId,
              status: 'accepted',
              acceptedByYou: true,
            }),
            url: `https://cloud.example.test${destination}`,
          }),
    );
    renderRecipientInvitation(accept);
    expect(await screen.findByRole('heading', { name: pendingTitle })).toBeVisible();
    expect(accept).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('heading', { name: pendingTitle })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(replace).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();

    readOnly = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(destination));
    expect(accept).toHaveBeenCalledTimes(3);
    expect(assign).not.toHaveBeenCalled();
  });

  test('a retry that is held again moves focus to the new card heading, and the first load moves no focus', async () => {
    const pendingTitle = 'This invitation is still pending';
    const accept = vi.fn(readOnlyRefusal);
    renderRecipientInvitation(accept);
    expect(await screen.findByRole('heading', { name: pendingTitle })).toBeVisible();
    expect(document.activeElement).toBe(document.body);

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: pendingTitle })),
    );
  });

  test('a refused acceptance shows the invitation is no longer valid', async () => {
    api.mine = readAs('recipient');
    api.accept = vi.fn(() => refusal('INVITATION_UNUSABLE'));
    renderPage();
    expect(await screen.findByTestId('file-invitation-ended-invalid')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  test.each(['NOT_FOUND', 'BAD_REQUEST'])(
    'a link the server refuses with %s is not found, not an outage',
    async (code) => {
      api.mine = readAs('recipient');
      api.preview = vi.fn(() => refusal(code));
      renderPage();
      expect(await screen.findByTestId('file-invitation-not-found')).toBeTruthy();
      expect(api.mine).not.toHaveBeenCalled();
      expect(api.accept).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['no token', ''],
    ['a cut-off token', 'short'],
  ])('a link with %s is not found without asking the server', async (_case, token) => {
    renderPage({ invitationId: LINK.invitationId, token });
    expect(await screen.findByTestId('file-invitation-not-found')).toBeTruthy();
    expect(api.preview).not.toHaveBeenCalled();
  });

  test('an outage while reading the invitation for the signed-in account can be retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.mine = vi.fn(() => refusal('SERVICE_UNAVAILABLE'));
    renderPage();
    const retry = await screen.findByTestId('file-invitation-retry');
    expect(api.accept).not.toHaveBeenCalled();
    api.mine = readAs('recipient');
    await userEvent.click(retry);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/acme/roadmaps/~/Q4%20roadmap.md'));
  });

  test('an outage can be retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.preview = vi.fn(() => refusal('SERVICE_UNAVAILABLE'));
    renderPage();
    const retry = await screen.findByTestId('file-invitation-retry');
    expect(screen.getByTestId('file-invitation-unavailable')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    api.preview = vi.fn(async () => preview());
    await userEvent.click(retry);
    expect(await screen.findByTestId('file-invitation-signed-out')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Priya Shah shared Q4 roadmap with you' }),
      ),
    );
  });
});

const DELETED_JAMIE = {
  userId: 'user_jamie_lee_00000000000000000000',
  name: 'Jamie Lee',
  email: 'jamie@acme.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: new Date(2026, 10, 13, 12).toISOString(),
} as const;

function renderPageInShell() {
  const fake = installSettingsApi({
    account: DELETED_JAMIE,
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
  });
  onTestFinished(() => {
    queryClient.clear();
    fake.uninstall();
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <FileInvitationApp
        link={LINK}
        connect={async () => client()}
        navigation={{ assign, replace }}
      />
    </QueryClientProvider>,
  );
}

function deletedAccountRefusal(): Promise<never> {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      publicApiError(403, 'FORBIDDEN', 'This account was deleted.', {
        reason: 'account-deactivated',
      }),
  }).me.invitations.accept({ invitationId: LINK.invitationId }) as Promise<never>;
}

describe('a file invitation opened by a deleted account', () => {
  test('the invited account sees the deleted-account screen instead of a refused invitation', async () => {
    api.mine = readAs('recipient');
    api.accept = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByText(/no longer valid/)).toBeNull();
  });

  test('an accept refused as deleted for an account that reads as active is unavailable and logs the refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.mine = readAs('recipient');
    api.accept = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => ({ email: 'jamie@acme.test', deactivatedAt: null }));
    renderPage();

    expect(await screen.findByTestId('file-invitation-unavailable')).toBeTruthy();
    expect(warn).toHaveBeenCalledWith(
      '[file-invitation] accept failed',
      expect.objectContaining({ data: { reason: 'account-deactivated' } }),
    );
  });

  test('another deleted account sees the deleted-account screen instead of being told whose invitation it is', async () => {
    api.mine = readAs('other-account');
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a deleted account whose invitation read is refused as deleted sees the deleted-account screen', async () => {
    api.mine = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(api.accept).not.toHaveBeenCalled();
  });
});
