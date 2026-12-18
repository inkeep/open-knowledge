import {
  classifyPublicApiError,
  createPublicApiClient,
  type PublicApiInputs,
  type PublicApiOutputs,
  publicApiCallMayHaveApplied,
  WORKSPACE_ACTIONS,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DESKTOP_CLOUD_SERVER } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { installShellClients } from '@/cloud-web/shell-data';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import type { OfferedPlan, TrialOffer } from '@/lib/plan-offers';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  OFFERED_PLANS,
  OFFERED_PLANS_WITHOUT_BILLING,
  PLAN_IDS,
  SIGN_UP_TRIALS,
  TEAMS_PRO_PLAN,
} from '@/lib/plan-offers.test-helper';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  flaggedTagPillEntries,
  pasteText,
  tagPillEntries,
} from '@/test-utils/chip-fields.test-helper';
import {
  type DocumentNavigations,
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { applyTheme, colorContrastOf } from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { LauncherSetupWorkspaceApp } from './SetupWorkspaceApp';

const api = vi.hoisted(() => ({ fake: {} as Record<string, unknown> }));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApi: async () =>
    Object.assign(() => {
      throw new Error('the client is a callable proxy and must never be invoked directly');
    }, api.fake),
}));

const submitSubscribe = vi.hoisted(() => vi.fn<typeof import('@/lib/subscribe').submitSubscribe>());

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

const host = window.location.host;
let navigations: DocumentNavigations;
const TRIAL_END = '2027-01-01T00:00:00.000Z';

const LAUNCH_TRIAL_OVER = SIGN_UP_TRIALS.map((offer) => ({
  ...offer,
  endsAt: '2026-01-01T12:00:00.000Z',
}));

function visit(search: string) {
  history.replaceState(history.state, '', `/setup${search}`);
}

type Call = (input: Record<string, unknown>) => Promise<unknown>;
type CreateCall = (input: PublicApiInputs['workspaces']['create']) => Promise<unknown>;

function ownerRead(workspaceId: string, mayManageCompanyDomains: boolean) {
  const allowed = { allowed: true, reasons: [] };
  return {
    id: workspaceId,
    kind: 'team',
    capabilities: {
      ...Object.fromEntries(WORKSPACE_ACTIONS.map((action) => [action, allowed])),
      manageCompanyDomains: mayManageCompanyDomains
        ? allowed
        : { allowed: false, reasons: ['membership_pending'] },
    },
  };
}

function signedIn({
  email = 'sarah@inkeep.test',
  name = 'Sarah Lee',
  companyDomain = 'inkeep.test',
  workspaces = [],
  create = async (input) => ({
    workspace: {
      kind: input.body.kind,
      id: input.body.kind === 'team' ? 'w-team' : 'w-personal',
      name: String(input.body.name ?? name),
      alias: 'alias',
      role: 'owner',
      plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
    },
    membershipState: 'applied',
  }),
  getWorkspace = async (input) => ownerRead(String(input.workspaceId), true),
  invite = async () => invitation(),
  approveDomain = async (input) => ({
    domain: input.domain,
    approvedBy: { id: 'u', name, image: null, email },
    approvedAt: TRIAL_END,
  }),
  joinable = [],
  joinableList,
  join = async (input) => ({ workspaceId: input.workspaceId }),
  invitationsList = servedInvitations([]),
  fileInvitationsList = servedFileInvitations([]),
  accept = async () => ({ kind: 'workspace', workspaceId: 'w-accepted' }),
  decline = async () => ({ id: 'i', status: 'declined' }),
  plansList = servedPlans(OFFERED_PLANS),
  trialOffersList = servedTrialOffers(SIGN_UP_TRIALS),
  workspacesList,
  subscribed = false,
  settingsGet,
  updateMe = async () => ({}),
  updateSettings = async () => ({ settings: {} }),
}: {
  email?: string;
  name?: string;
  companyDomain?: string | null;
  workspaces?: readonly { id: string }[];
  create?: CreateCall;
  invite?: Call;
  approveDomain?: Call;
  getWorkspace?: Call;
  joinable?: readonly {
    id: string;
    name: string;
    alias: string;
    domain: string;
  }[];
  joinableList?: Call;
  join?: Call;
  invitationsList?: Call;
  fileInvitationsList?: Call;
  accept?: Call;
  decline?: Call;
  plansList?: Call;
  trialOffersList?: Call;
  workspacesList?: Call;
  subscribed?: boolean;
  settingsGet?: Call;
  updateMe?: Call;
  updateSettings?: Call;
} = {}) {
  const accepted = new Set<string>();
  const calls = {
    updateMe: vi.fn(updateMe),
    updateSettings: vi.fn(updateSettings),
    create: vi.fn(create),
    invite: vi.fn(invite),
    approveDomain: vi.fn(approveDomain),
    getWorkspace: vi.fn(getWorkspace),
    join: vi.fn(join),
    invitationsList: vi.fn<Call>(async (input) =>
      withoutAccepted(await invitationsList(input), accepted),
    ),
    fileInvitationsList: vi.fn<Call>(fileInvitationsList),
    accept: vi.fn<Call>(async (input) => {
      const answer = await accept(input);
      accepted.add(String(input.invitationId));
      return answer;
    }),
    decline: vi.fn<Call>(decline),
    joinableList: vi.fn<Call>(
      joinableList ?? (async () => ({ items: joinable, nextCursor: null })),
    ),
  };
  api.fake = {
    me: {
      get: async () => ({
        id: 'u',
        name,
        email,
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain,
        deactivatedAt: null,
      }),
      update: calls.updateMe,
      settings: {
        get:
          settingsGet ??
          (async () => ({
            settings: {
              'emails.subscribedToMarketing': {
                value: subscribed,
                source: subscribed ? 'chosen' : 'default',
                capabilities: { change: { allowed: true, reasons: [] } },
              },
            },
          })),
        update: calls.updateSettings,
      },
      joinableWorkspaces: { list: calls.joinableList },
      invitations: {
        list: (input: Record<string, unknown>) =>
          input.kind === 'document'
            ? calls.fileInvitationsList(input)
            : calls.invitationsList(input),
        accept: calls.accept,
        decline: calls.decline,
      },
    },
    plans: { list: plansList },
    trialOffers: { list: trialOffersList },
    workspaces: {
      list:
        workspacesList ??
        (async () => ({
          items: workspaces.map((workspace) => ({
            ...workspace,
            kind: 'team',
            name: 'Acme',
            alias: 'acme',
            role: 'member',
            plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
            membershipState: 'applied',
          })),
          nextCursor: null,
        })),
      create: calls.create,
      get: calls.getWorkspace,
      join: calls.join,
      invitations: { create: calls.invite },
      companyDomains: { approve: calls.approveDomain },
    },
  };
  return calls;
}

function failingApi(code: string) {
  const fail = async () => {
    throw Object.assign(new Error(code), { code });
  };
  return { me: { get: fail }, workspaces: { list: fail } };
}

function invitation() {
  return {
    kind: 'workspace' as const,
    id: 'i',
    workspaceId: 'w-team',
    email: 'ana@acme.com',
    role: 'member',
    invitedBy: { id: 'usr_setup', name: 'Sarah Lee', email: 'sarah@example.com', image: null },
    status: 'pending',
    brains: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    emailDelivery: 'sent',
    invitationUrl: 'https://example.test/i',
    expiresAt: TRIAL_END,
  };
}

function servedPlans(items: readonly OfferedPlan[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).plans.list(input);
}

function servedTrialOffers(items: readonly TrialOffer[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).trialOffers.list(input);
}

type ReceivedInvitation = PublicApiOutputs['me']['invitations']['list']['items'][number];
type InvitationForYou = Extract<ReceivedInvitation, { kind: 'workspace' }>;
type FileInvitationForYou = Extract<ReceivedInvitation, { kind: 'document' }>;

function invitationForYou(
  workspaceId: string,
  fields: Partial<InvitationForYou> = {},
): InvitationForYou {
  return {
    kind: 'workspace',
    id: `i-${workspaceId}`,
    workspaceId,
    workspaceAlias: workspaceId,
    workspaceName: workspaceId,
    invitedBy: {
      id: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    email: 'ana@example.test',
    role: 'member',
    status: 'pending',
    acceptedByYou: false,
    brains: [],
    member: false,
    createdAt: TRIAL_END,
    expiresAt: TRIAL_END,
    ...fields,
  };
}

function withoutAccepted(listed: unknown, accepted: ReadonlySet<string>): unknown {
  if (typeof listed !== 'object' || listed === null || !('items' in listed)) return listed;
  if (!Array.isArray(listed.items)) return listed;
  return {
    ...listed,
    items: listed.items.filter(
      (item: unknown) =>
        !(
          typeof item === 'object' &&
          item !== null &&
          'id' in item &&
          accepted.has(String(item.id))
        ),
    ),
  };
}

function servedInvitations(items: readonly InvitationForYou[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).me.invitations.list(input);
}

function servedFileInvitations(items: readonly FileInvitationForYou[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).me.invitations.list(input);
}

function servedFileAcceptance(path: string): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json({
          ...fileInvitationForYou(),
          id: String(input.invitationId),
          status: 'accepted',
          acceptedByYou: true,
          url: `https://cloud.example.test${path}`,
        }),
    }).me.invitations.accept({ invitationId: String(input.invitationId) });
}

function fileInvitationForYou(fields: Partial<FileInvitationForYou> = {}): FileInvitationForYou {
  return {
    kind: 'document',
    id: 'finv-roadmap',
    documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
    email: 'ana@example.test',
    role: 'viewer',
    status: 'pending',
    acceptedByYou: false,
    workspaceId: 'w-northwind',
    workspaceAlias: 'northwind',
    brainId: '7a1c0e44-2b9d-4f3e-8c51-6d2e9b0a4f17',
    brainAlias: 'handbook',
    workspaceName: 'Northwind',
    invitedBy: {
      id: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    documentTitle: 'Q4 roadmap',
    path: 'Q4 roadmap.md',
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z',
    ...fields,
  };
}

function servedAcceptance(workspaceId: string): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json({
          kind: 'workspace',
          id: String(input.invitationId),
          workspaceId,
          workspaceAlias: workspaceId,
          workspaceName: 'Beta',
          email: 'ana@example.test',
          role: 'member',
          status: 'accepted',
          invitedBy: {
            id: 'user-inviter',
            name: 'Ada Park',
            image: null,
            email: 'inviter@example.test',
          },
          createdAt: '2026-12-01T12:00:00.000Z',
          expiresAt: '2027-01-01T12:00:00.000Z',
          brains: [],
          member: true,
          acceptedByYou: true,
        }),
    }).me.invitations.accept({ invitationId: String(input.invitationId) });
}

function realClient(answer: () => Promise<Response>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: answer,
  });
}

async function caught(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error: unknown) => error,
  );
}

function approvalError(status: number, code: string, data?: unknown): Promise<unknown> {
  return caught(
    realClient(async () =>
      publicApiError(status, code, code, data),
    ).workspaces.companyDomains.approve({ workspaceId: 'w-team', domain: 'inkeep.test' }),
  );
}

async function unansweredApproval(): Promise<unknown> {
  const error = await caught(
    realClient(() =>
      Promise.reject(new TypeError('Failed to fetch')),
    ).workspaces.companyDomains.approve({ workspaceId: 'w-team', domain: 'inkeep.test' }),
  );
  expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(true);
  return error;
}

function createRefusal(status: number, code: string, data?: unknown): Call {
  return async () => {
    throw await caught(
      realClient(async () => publicApiError(status, code, code, data)).workspaces.create({
        body: {
          kind: 'personal',
        },
      }),
    );
  };
}

const refuseInvitations: Call = async () => {
  throw await caught(
    realClient(async () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')).me.invitations.list({}),
  );
};

const SEAT_REFUSALS = {
  seat_payment_failed: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'payment_failed' }],
  seat_billing_blocked: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'billing_blocked' }],
  seat_billing_unavailable: [503, 'BILLING_UNAVAILABLE', { seat: true }],
} as const;

function seatRefusal(reason: keyof typeof SEAT_REFUSALS): Response {
  const [status, code, data] = SEAT_REFUSALS[reason];
  return publicApiError(status, code, code, data);
}

function inviteError(status: number, code: string, data?: unknown): Promise<unknown> {
  return caught(
    realClient(async () => publicApiError(status, code, code, data)).workspaces.invitations.create({
      workspaceId: 'w',
      kind: 'workspace',
      email: 'x@acme.com',
      role: 'member',
      brains: [],
    }),
  );
}

function droppedConnection(): Promise<unknown> {
  return caught(
    realClient(async () => {
      throw new TypeError('Failed to fetch');
    }).workspaces.create({ body: { kind: 'personal' } }),
  );
}

const OFFLINE_MESSAGE = 'You appear to be offline. Check your connection and try again.';

const ACME_JOINABLE = {
  id: 'w-acme',
  name: 'Acme',
  alias: 'acme',
  domain: 'inkeep.test',
};

function goOffline() {
  const reading = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => reading.mockRestore());
}

function renderSetup() {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <LauncherSetupWorkspaceApp />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

async function chooseTeam() {
  await userEvent.click(await screen.findByRole('radio', { name: /^Team/ }));
  await continueToDetails();
  return screen.getByTestId<HTMLInputElement>('setup-team-name');
}

async function continueToDetails() {
  await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await screen.findByTestId('setup-details-form');
}

async function backToTypes() {
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  await screen.findByRole('button', { name: 'Continue' });
}

async function create() {
  if (screen.queryByTestId('setup-details-form') === null) await continueToDetails();
  await userEvent.click(screen.getByTestId('setup-create'));
}

function createFormShown() {
  return screen.queryByRole('button', { name: 'Continue' }) !== null;
}

function detailsShown() {
  return screen.queryByRole('button', { name: 'Create workspace' }) !== null;
}

async function chooseWorkspace(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: `Join ${name}` }));
  await screen.findByRole('heading', { level: 1, name: `Join ${name}` });
}

async function joinFromList(name: string) {
  await chooseWorkspace(name);
  await userEvent.click(screen.getByRole('button', { name: `Join ${name}` }));
}

function goToCreateStep() {
  return userEvent.click(screen.getByRole('button', { name: 'Create new workspace' }));
}

function pageHeading() {
  return screen.getByRole('heading', { level: 1 });
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  const runnerUrl = location.href;
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  navigations = recordDocumentNavigations();
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
  visit('');
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

describe('SetupWorkspaceApp', () => {
  test('applies the stored language without a personal settings place', async () => {
    await import('@/locales/fr/messages.json');
    signedIn();
    const previousLanguage = document.documentElement.lang;
    const previousCache = localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY);
    onTestFinished(() => {
      cleanup();
      document.documentElement.lang = previousLanguage;
      if (previousCache === null) localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
      else localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, previousCache);
      i18n.activate('en');
    });
    document.documentElement.lang = 'en';
    localStorage.setItem(
      LANGUAGE_CACHE_STORAGE_KEY,
      JSON.stringify({ pref: 'fr', locale: 'fr', dir: 'ltr' }),
    );

    renderSetup();

    await waitFor(() => expect(document.documentElement.lang).toBe('fr'));
  });

  test('still creates a workspace, without plan details, when the plans offered cannot be read', async () => {
    const calls = signedIn({
      plansList: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(500, 'INTERNAL_SERVER_ERROR', 'INTERNAL_SERVER_ERROR'),
          ).plans.list(input),
        );
      },
    });
    renderSetup();
    const personal = await screen.findByTestId('setup-start-personal');
    expect(personal.textContent).toContain('A private workspace for your notes and AI tools.');
    expect(within(personal).queryByTestId('plan-badge')).toBeNull();
    expect(personal.textContent).not.toContain('Free until');
    const team = screen.getByTestId('setup-start-team');
    expect(team.textContent).toContain('Invite teammates and collaborate in a shared workspace.');
    expect(within(team).queryByTestId('plan-badge')).toBeNull();
    expect(screen.queryByTestId('setup-plans-line')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'personal' } });
  });

  test('creates a personal workspace without fields and lands on Home with it shown', async () => {
    const calls = signedIn();
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'personal' } });
    expect(screen.queryByRole('heading', { name: 'Invite teammates' })).toBeNull();
  });

  describe('the details step', () => {
    const newsletter = () =>
      screen.queryByRole('checkbox', { name: 'Email me product updates and tips' });
    const landsOnHome = () =>
      waitFor(() =>
        expect(navigations.urls()).toContain(
          resolvedHref('/~/workspaces/w-personal?arrival=created'),
        ),
      );

    test('asks a Personal workspace for your name and the newsletter, unchecked, and nothing about the workspace', async () => {
      signedIn();
      renderSetup();
      await continueToDetails();

      expect(pageHeading().textContent).toBe('Set up your workspace');
      await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
      expect(screen.getAllByRole<HTMLInputElement>('textbox').map((field) => field.value)).toEqual([
        'Sarah Lee',
      ]);
      expect(newsletter()?.getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByTestId('setup-workspace-url')).toBeNull();
      expect(screen.queryByTestId('setup-company-access')).toBeNull();
    });

    test('goes back to the choice it came from, by its own Back and by the browser’s', async () => {
      signedIn();
      renderSetup();
      await chooseTeam();
      expect(window.location.search).toBe('?step=details');

      await backToTypes();
      expect(window.location.search).toBe('');
      expect(screen.getByRole('radio', { name: /^Team/ }).getAttribute('aria-checked')).toBe(
        'true',
      );

      await continueToDetails();
      history.back();
      await waitFor(() => expect(createFormShown()).toBe(true));
      expect(detailsShown()).toBe(false);
    });

    test('opens on the choice of workspace when the page is loaded at this step', async () => {
      visit('?step=details');
      signedIn();
      renderSetup();
      await screen.findByRole('button', { name: 'Continue' });
      expect(detailsShown()).toBe(false);
      await waitFor(() => expect(window.location.search).toBe('?step=create'));

      await continueToDetails();
      history.back();
      await waitFor(() => expect(createFormShown()).toBe(true));
      expect(window.location.search).toBe('?step=create');
    });

    test('a checked newsletter box subscribes the account’s email and records it before landing on Home', async () => {
      const calls = signedIn();
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      expect(newsletter()?.getAttribute('aria-checked')).toBe('true');
      await create();
      await landsOnHome();

      expect(submitSubscribe.mock.calls).toEqual([['sarah@inkeep.test', 'onboarding']]);
      expect(calls.updateSettings.mock.calls).toEqual([
        [{ set: { 'emails.subscribedToMarketing': true } }],
      ]);
    });

    test('an unchecked newsletter box subscribes nobody and records nothing', async () => {
      const calls = signedIn();
      renderSetup();
      await create();
      await landsOnHome();

      expect(submitSubscribe).not.toHaveBeenCalled();
      expect(calls.updateSettings).not.toHaveBeenCalled();
    });

    test('a newsletter sign-up that fails records nothing and still lands on Home', async () => {
      submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
      const calls = signedIn();
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      await create();
      await landsOnHome();

      expect(calls.updateSettings).not.toHaveBeenCalled();
    });

    test('a workspace that could not be created subscribes nobody', async () => {
      signedIn({ create: createRefusal(503, 'SERVICE_UNAVAILABLE') });
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      await create();
      await screen.findByTestId('setup-create-error');

      expect(submitSubscribe).not.toHaveBeenCalled();
    });

    test('a Team’s checked newsletter box subscribes before asking for teammates', async () => {
      signedIn();
      renderSetup();
      await chooseTeam();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      await create();
      await screen.findByRole('heading', { name: 'Invite teammates' });

      expect(submitSubscribe.mock.calls).toEqual([['sarah@inkeep.test', 'onboarding']]);
    });

    test('does not offer the newsletter to an account that already subscribed', async () => {
      signedIn({ subscribed: true });
      renderSetup();
      await continueToDetails();
      await waitFor(() => expect(newsletter()).toBeNull());
    });

    test('signs nobody up from a box that went away because the account already subscribed', async () => {
      const settings = Promise.withResolvers<unknown>();
      signedIn({ settingsGet: () => settings.promise });
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      settings.resolve({
        settings: {
          'emails.subscribedToMarketing': {
            value: true,
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      });
      await waitFor(() => expect(newsletter()).toBeNull());
      await create();
      await landsOnHome();

      expect(submitSubscribe).not.toHaveBeenCalled();
    });

    test('does not wait to learn whether the account subscribed', async () => {
      signedIn({ settingsGet: () => new Promise(() => {}) });
      renderSetup();
      await create();
      await landsOnHome();
    });

    test('saves the name in the field again when it changes back after a failed try', async () => {
      const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
      let tries = 0;
      const calls = signedIn({
        create: async (input) => {
          tries += 1;
          if (tries === 1) return refuse(input);
          return {
            workspace: {
              kind: 'personal',
              id: 'w-personal',
              name: 'Sarah Lee',
              alias: 'alias',
              role: 'owner',
              plan: { id: 'max', name: 'Max', trialEndsAt: TRIAL_END },
            },
            membershipState: 'applied',
          };
        },
      });
      renderSetup();
      await continueToDetails();
      const name = screen.getByRole('textbox', { name: 'Your name' });
      await userEvent.fill(name, 'Sarah Park');
      await create();
      await screen.findByTestId('setup-create-error');

      await userEvent.fill(name, 'Sarah Lee');
      await create();
      await landsOnHome();
      expect(calls.updateMe.mock.calls).toEqual([
        [{ name: 'Sarah Park' }],
        [{ name: 'Sarah Lee' }],
      ]);
    });

    test('saves a changed name before creating the workspace', async () => {
      const calls = signedIn();
      renderSetup();
      await continueToDetails();
      await userEvent.fill(screen.getByRole('textbox', { name: 'Your name' }), ' Sarah Park ');
      await create();
      await landsOnHome();

      expect(calls.updateMe.mock.calls).toEqual([[{ name: 'Sarah Park' }]]);
      expect(calls.updateMe.mock.invocationCallOrder[0]).toBeLessThan(
        calls.create.mock.invocationCallOrder[0] ?? 0,
      );
    });

    test('leaves an unchanged name alone', async () => {
      const calls = signedIn();
      renderSetup();
      await create();
      await landsOnHome();
      expect(calls.updateMe).not.toHaveBeenCalled();
    });

    test('suggests a name from the email address for an account that has none', async () => {
      signedIn({ email: 'priya.nair@example.test', name: 'priya.nair@example.test' });
      renderSetup();
      await continueToDetails();
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' }).value).toBe(
        'Priya Nair',
      );
    });

    describe('for an account that already has a workspace', () => {
      const existing = { workspaces: [{ id: 'w1' }] };

      test('creates a Personal workspace from the first screen, asking nothing', async () => {
        const calls = signedIn(existing);
        renderSetup();
        await userEvent.click(await screen.findByRole('button', { name: 'Create workspace' }));
        await landsOnHome();

        expect(calls.create.mock.calls).toEqual([[{ body: { kind: 'personal' } }]]);
        expect(calls.updateMe).not.toHaveBeenCalled();
        expect(submitSubscribe).not.toHaveBeenCalled();
      });

      test('says on the first screen why a Personal workspace was not created', async () => {
        signedIn({
          ...existing,
          create: createRefusal(409, 'PERSONAL_WORKSPACE_LIMIT'),
        });
        renderSetup();
        await userEvent.click(await screen.findByRole('button', { name: 'Create workspace' }));

        expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
          'You already have a personal workspace.',
        );
        expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
        expect(window.location.search).toBe('');
      });

      test('asks a Team for its name alone, with no name or newsletter of your own', async () => {
        const calls = signedIn(existing);
        renderSetup();
        await chooseTeam();

        expect(screen.queryByRole('textbox', { name: 'Your name' })).toBeNull();
        expect(newsletter()).toBeNull();
        expect(screen.getByTestId('setup-workspace-url')).toBeVisible();
        expect(screen.getByTestId('setup-company-access')).toBeVisible();

        await create();
        await screen.findByRole('heading', { name: 'Invite teammates' });
        expect(calls.updateMe).not.toHaveBeenCalled();
        expect(submitSubscribe).not.toHaveBeenCalled();
      });

      test('shows no empty details step when the browser goes forward to it as Personal', async () => {
        signedIn(existing);
        renderSetup();
        await chooseTeam();
        history.back();
        await userEvent.click(await screen.findByRole('radio', { name: /^Personal/ }));
        history.forward();
        await waitFor(() => expect(window.location.search).toBe('?step=create'));

        expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
        expect(screen.queryByTestId('setup-details-form')).toBeNull();
      });
    });

    test('keeps asking when a workspace turns up in another tab partway through', async () => {
      let items: readonly Record<string, unknown>[] = [];
      signedIn({ workspacesList: async () => ({ items, nextCursor: null }) });
      renderSetup();
      await continueToDetails();
      items = [{ id: 'w1', name: 'Acme', alias: 'acme', role: 'member', plan: CREATOR_PLAN }];
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await userEvent.click(screen.getByText('Email me product updates and tips'));

      await backToTypes();
      await screen.findByTestId('setup-open-projects');
      await continueToDetails();
      expect(newsletter()?.getAttribute('aria-checked')).toBe('true');
    });

    test('asks for a missing name next to the field and creates nothing', async () => {
      const calls = signedIn();
      renderSetup();
      await continueToDetails();
      const name = screen.getByRole('textbox', { name: 'Your name' });
      await userEvent.clear(name);
      await create();

      expect((await screen.findByTestId('setup-person-name-error')).textContent).toBe(
        'Enter your name.',
      );
      expect(document.activeElement).toBe(name);
      expect(calls.create).not.toHaveBeenCalled();
    });

    test('still creates the workspace when the name cannot be saved', async () => {
      signedIn({
        updateMe: async () => {
          throw await caught(
            realClient(async () =>
              publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
            ).me.update({ name: 'Sarah Park' }),
          );
        },
      });
      renderSetup();
      await continueToDetails();
      await userEvent.fill(screen.getByRole('textbox', { name: 'Your name' }), 'Sarah Park');
      await create();
      await landsOnHome();
    });
  });

  describe('joining a workspace from the list', () => {
    const NEWSLETTER = 'Email me product updates and tips';
    const BETA = {
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      accept: servedAcceptance('w-beta'),
    };
    const nameField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' });
    const clickJoin = (name: string) =>
      userEvent.click(screen.getByRole('button', { name: `Join ${name}` }));
    const landsIn = (path: string) =>
      waitFor(() => expect(navigations.urls()).toContain(resolvedHref(path)));

    test('opens the invitation, with the name filled in and the newsletter unchecked, and joins nothing yet', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');

      await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
      const page = screen.getByTestId('setup-workspace');
      expect(page.textContent).toContain('Ada Park invited you to join as a member.');
      expect(page.textContent).toMatch(/This invitation expires on .+\./);
      expect(nameField().value).toBe('Sarah Lee');
      expect(screen.getByRole('checkbox', { name: NEWSLETTER }).getAttribute('aria-checked')).toBe(
        'false',
      );
      expect(window.location.search).toBe('?step=join-details');
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('opens a company workspace, which nobody invited them to', async () => {
      signedIn({ joinable: [ACME_JOINABLE] });
      renderSetup();
      await chooseWorkspace('Acme');
      expect(screen.getByTestId('setup-workspace').textContent).not.toContain('invited you');
      expect(nameField()).toBeTruthy();
    });

    test('someone who already has a workspace joins from the list itself', async () => {
      const calls = signedIn({ ...BETA, workspaces: [{ id: 'w-mine' }] });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
      await landsIn('/~/workspaces/w-beta?arrival=invited');
      expect(calls.updateMe).not.toHaveBeenCalled();
    });

    test('saves a changed name before joining', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), ' Sarah Park ');
      await clickJoin('Beta');
      await landsIn('/~/workspaces/w-beta?arrival=invited');
      expect(calls.updateMe.mock.calls).toEqual([[{ name: 'Sarah Park' }]]);
      expect(calls.updateMe.mock.invocationCallOrder[0]).toBeLessThan(
        calls.accept.mock.invocationCallOrder[0] ?? 0,
      );
    });

    test('a checked newsletter box subscribes the account’s email once they have joined', async () => {
      const calls = signedIn({ joinable: [ACME_JOINABLE] });
      submitSubscribe.mockImplementation(async () => {
        expect(calls.join).toHaveBeenCalled();
        return { ok: true };
      });
      renderSetup();
      await chooseWorkspace('Acme');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Acme');
      await landsIn('/~/workspaces/w-acme?arrival=joined');
      expect(submitSubscribe.mock.calls).toEqual([['sarah@inkeep.test', 'onboarding']]);
      expect(calls.updateSettings.mock.calls).toEqual([
        [{ set: { 'emails.subscribedToMarketing': true } }],
      ]);
    });

    test('keeps the Join step on screen while the newsletter sign-up finishes after joining an invitation', async () => {
      const calls = signedIn(BETA);
      const subscribe = Promise.withResolvers<{ ok: true }>();
      submitSubscribe.mockImplementation(() => subscribe.promise);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Beta');
      await waitFor(() => expect(submitSubscribe).toHaveBeenCalled());
      expect(calls.accept).toHaveBeenCalled();
      expect(pageHeading().textContent).toBe('Join Beta');
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
      subscribe.resolve({ ok: true });
      await landsIn('/~/workspaces/w-beta?arrival=invited');
    });

    test('an unchecked newsletter box subscribes nobody', async () => {
      signedIn(BETA);
      renderSetup();
      await joinFromList('Beta');
      await landsIn('/~/workspaces/w-beta?arrival=invited');
      expect(submitSubscribe).not.toHaveBeenCalled();
    });

    test('asks for a missing name next to the field and does not join', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), ' ');
      await clickJoin('Beta');
      expect((await screen.findByTestId('setup-person-name-error')).textContent).toBe(
        'Enter your name.',
      );
      expect(document.activeElement).toBe(nameField());
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('goes back to the list, saving nothing, and keeps the typed name for creating instead', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), 'Sarah Park');
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(window.location.search).toBe('');
      expect(calls.updateMe).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();

      await goToCreateStep();
      await continueToDetails();
      expect(nameField().value).toBe('Sarah Park');
    });

    test('a requested workspace opens its join form in place of the list, replacing the history entry and joining nothing yet', async () => {
      visit('?join=w-acme');
      const calls = signedIn({ ...BETA, joinable: [ACME_JOINABLE] });
      const entries = history.length;
      renderSetup();

      await screen.findByRole('heading', { level: 1, name: 'Join Acme' });
      expect(nameField().value).toBe('Sarah Lee');
      expect(screen.getByRole('checkbox', { name: NEWSLETTER })).toBeTruthy();
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
      expect(history.length).toBe(entries);
      expect(calls.join).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('a requested workspace that is not open to them leaves the list as it was', async () => {
      visit('?join=w-gone');
      signedIn(BETA);
      renderSetup();

      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
      expect(new URLSearchParams(window.location.search).get('step')).toBeNull();
    });

    test('a requested workspace never joins on its own for someone who already has a workspace', async () => {
      visit('?join=w-acme');
      const calls = signedIn({ joinable: [ACME_JOINABLE], workspaces: [{ id: 'w-mine' }] });
      renderSetup();

      expect(await screen.findByRole('button', { name: 'Join Acme' })).toBeTruthy();
      expect(calls.join).not.toHaveBeenCalled();
      expect(new URLSearchParams(window.location.search).get('step')).toBeNull();
    });

    test('a requested invitation opens its join form once Try again reads the invitations that failed to load', async () => {
      visit('?join=w-beta');
      let reachable = false;
      signedIn({
        invitationsList: async (input) => {
          if (!reachable)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      reachable = true;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));

      await screen.findByRole('heading', { level: 1, name: 'Join Beta' });
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
    });

    test('a requested invitation that arrives on Try again leaves the join form the person has since chosen', async () => {
      visit('?join=w-beta');
      let answer: Promise<void> | null = null;
      const retried = Promise.withResolvers<void>();
      signedIn({
        joinable: [ACME_JOINABLE],
        invitationsList: async (input) => {
          if (answer === null)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          await answer;
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      answer = retried.promise;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
      await screen.findByRole('heading', { level: 1, name: 'Join Acme' });
      retried.resolve();

      await waitFor(() =>
        expect(
          screen
            .queryAllByTestId('join-workspace')
            .some((row) => row.textContent?.includes('Beta')),
        ).toBe(true),
      );
      await new Promise(requestAnimationFrame);
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Join Acme');
    });

    test('a requested invitation that arrives on Try again leaves the creation step the person has since continued to', async () => {
      visit('?join=w-beta');
      let answer: Promise<void> | null = null;
      const retried = Promise.withResolvers<void>();
      signedIn({
        joinable: [ACME_JOINABLE],
        invitationsList: async (input) => {
          if (answer === null)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          await answer;
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      answer = retried.promise;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
      await chooseTeam();
      retried.resolve();

      await waitFor(() =>
        expect(
          screen
            .queryAllByTestId('join-workspace')
            .some((row) => row.textContent?.includes('Beta')),
        ).toBe(true),
      );
      await new Promise(requestAnimationFrame);
      expect(screen.queryByTestId('setup-details-form')).not.toBeNull();
      expect(screen.queryByRole('heading', { level: 1, name: 'Join Beta' })).toBeNull();
    });

    test('opens on the list when the page is loaded at this step', async () => {
      visit('?step=join-details');
      signedIn(BETA);
      renderSetup();
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      await waitFor(() => expect(window.location.search).toBe(''));
    });

    test('returns to the list with the message when the invitation can no longer be used', async () => {
      signedIn({
        ...BETA,
        accept: async (input) => {
          throw await caught(
            realClient(async () =>
              publicApiError(404, 'NOT_FOUND', 'NOT_FOUND'),
            ).me.invitations.accept({
              invitationId: String(input.invitationId),
            }),
          );
        },
      });
      renderSetup();
      await joinFromList('Beta');
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
        'This invitation to Beta can no longer be used. Ask Ada Park to send you a new one.',
      );
      expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
    });

    test('a join that fails stays here, subscribes nobody, and does not follow them back to the list', async () => {
      signedIn({
        joinable: [ACME_JOINABLE],
        join: async () => {
          throw await droppedConnection();
        },
      });
      renderSetup();
      await chooseWorkspace('Acme');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Acme');
      await screen.findByTestId('join-workspace-error');
      expect(pageHeading().textContent).toBe('Join Acme');
      expect(submitSubscribe).not.toHaveBeenCalled();
      expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');

      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(screen.queryByTestId('join-workspace-error')).toBeNull();
    });

    test('does not reopen for an invitation declined after going back', async () => {
      const calls = signedIn({
        invitationsList: servedInvitations([
          invitationForYou('w-beta', { workspaceName: 'Beta' }),
          invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
        ]),
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Decline the invitation to Beta' })).toBeNull(),
      );

      const forward = new Promise((resolve) =>
        window.addEventListener('popstate', resolve, { once: true }),
      );
      history.forward();
      await forward;
      await waitFor(() => expect(window.location.search).toBe(''));
      expect(pageHeading().textContent).toBe('Workspaces you can join');
      expect(screen.getByRole('button', { name: 'Join Gamma' })).toBeTruthy();
      expect(calls.updateMe).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('does not offer the newsletter to an account that already subscribed', async () => {
      signedIn({ ...BETA, subscribed: true });
      renderSetup();
      await chooseWorkspace('Beta');
      expect(nameField().value).toBe('Sarah Lee');
      await waitFor(() => expect(screen.queryByRole('checkbox', { name: NEWSLETTER })).toBeNull());
    });

    test('asks them to sign in again, joining nothing, when the session ended before the name was saved', async () => {
      const calls = signedIn({
        ...BETA,
        updateMe: async () => {
          throw await caught(
            realClient(async () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')).me.update({
              name: 'Sarah Park',
            }),
          );
        },
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), 'Sarah Park');
      await clickJoin('Beta');
      await waitFor(() =>
        expect(navigations.urls().map((url) => new URL(url).pathname)).toEqual(['/welcome']),
      );
      expect(new URL(navigations.urls()[0] ?? '').searchParams.get('mode')).toBe('login');
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('still joins when the name cannot be saved', async () => {
      signedIn({
        ...BETA,
        updateMe: async () => {
          throw await caught(
            realClient(async () =>
              publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
            ).me.update({ name: 'Sarah Park' }),
          );
        },
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), 'Sarah Park');
      await clickJoin('Beta');
      await landsIn('/~/workspaces/w-beta?arrival=invited');
    });
  });

  describe('restored setup', () => {
    const account = {
      name: 'Setup Tester',
      email: 'setup@example.test',
      companyDomain: 'example.test',
    };
    const team = { kind: 'team', name: 'Paper Finch' } as const;
    const held = ':disabled, [aria-disabled="true"]';
    const companyAccess = () =>
      screen.getByRole('switch', { name: 'Let anyone at example.test join' });

    function pageTransition(type: 'pagehide' | 'pageshow') {
      return act(async () => {
        window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
      });
    }

    function expectCreateControls(busy: boolean) {
      const submit = screen.getByTestId<HTMLButtonElement>('setup-create');
      expect(submit.disabled).toBe(busy);
      expect(within(submit).queryByRole('status', { name: 'Loading' }) !== null).toBe(busy);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' }).readOnly).toBe(
        busy,
      );
    }

    async function submitTeam(createWorkspace: Call, access: 'true' | 'false') {
      const calls = signedIn({ ...account, create: createWorkspace });
      renderSetup();
      await userEvent.fill(await chooseTeam(), team.name);
      if (access === 'false') await userEvent.click(companyAccess());
      expect(companyAccess().getAttribute('aria-checked')).toBe(access);
      await create();
      await waitFor(() => expect(calls.create).toHaveBeenCalledWith({ body: team }));
      return calls;
    }

    test('releases the completed Personal create after return', async () => {
      signedIn(account);
      renderSetup();
      await create();
      await waitFor(() =>
        expect(navigations.urls()).toContain(
          resolvedHref('/~/workspaces/w-personal?arrival=created'),
        ),
      );
      expectCreateControls(true);
      await pageTransition('pagehide');
      expectCreateControls(true);
      await pageTransition('pageshow');
      expectCreateControls(false);
    });

    const twoInvitations = {
      invitationsList: servedInvitations([
        invitationForYou('w-beta', { workspaceName: 'Beta' }),
        invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
      ]),
      accept: servedAcceptance('w-beta'),
    };
    const joinGamma = () => screen.getByRole('button', { name: 'Join Gamma' });
    const leftFor = (path: string) =>
      waitFor(() => expect(navigations.urls()).toContain(resolvedHref(path)));

    test('releases a join from the list after return', async () => {
      signedIn({ ...account, ...twoInvitations, workspaces: [{ id: 'w-mine' }] });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
      await leftFor('/~/workspaces/w-beta?arrival=invited');
      await pageTransition('pagehide');
      expect(joinGamma().matches(held)).toBe(true);
      await pageTransition('pageshow');
      await waitFor(() => expect(joinGamma().matches(held)).toBe(false));
      expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
    });

    test('releases a join from the Join step after return, back on the list', async () => {
      signedIn({ ...account, ...twoInvitations });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
      await screen.findByRole('heading', { level: 1, name: 'Join Beta' });
      await userEvent.click(screen.getByTestId('setup-join'));
      await leftFor('/~/workspaces/w-beta?arrival=invited');
      await pageTransition('pagehide');
      expect(pageHeading().textContent).toBe('Join Beta');
      await pageTransition('pageshow');
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(joinGamma().matches(held)).toBe(false);
      expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
      await waitFor(() => expect(window.location.search).toBe(''));
    });

    test('releases an opened shared file after return', async () => {
      signedIn({
        ...account,
        workspaces: [{ id: 'w-mine' }],
        fileInvitationsList: servedFileInvitations([
          fileInvitationForYou(),
          fileInvitationForYou({
            id: 'finv-launch',
            documentTitle: 'Launch plan',
            path: 'Launch plan.md',
          }),
        ]),
        accept: servedFileAcceptance('/northwind/plans/~/Q4%20roadmap'),
      });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
      await leftFor('/northwind/plans/~/Q4%20roadmap');
      const openLaunchPlan = () => screen.getByRole('button', { name: 'Open Launch plan' });
      await pageTransition('pagehide');
      expect(openLaunchPlan().matches(held)).toBe(true);
      await pageTransition('pageshow');
      expect(openLaunchPlan().matches(held)).toBe(false);
    });

    test.each(['true', 'false'] as const)(
      'keeps a pending Team create locked on return with company access %s',
      async (access) => {
        const creation = Promise.withResolvers<unknown>();
        try {
          await submitTeam(() => creation.promise, access);
          await pageTransition('pagehide');
          await pageTransition('pageshow');
          expectCreateControls(true);
          const name = screen.getByRole<HTMLInputElement>('textbox', { name: 'Team name' });
          expect(name.value).toBe(team.name);
          expect(name.readOnly).toBe(true);
          expect(companyAccess().getAttribute('aria-checked')).toBe(access);
          expect(companyAccess().matches(held)).toBe(true);
        } finally {
          await act(async () => {
            creation.resolve({
              workspace: {
                id: 'w-team',
                ...team,
                alias: 'paper-finch',
                role: 'owner',
                plan: { id: PLAN_IDS.teamsPro, trialEndsAt: TRIAL_END },
              },
              membershipState: 'applied',
            });
          });
        }
      },
    );

    test('keeps the unconfirmed Team details and blocks retry on return', async () => {
      const gateway = realClient(async () => new Response('Bad Gateway', { status: 502 }));
      const calls = await submitTeam(() => gateway.workspaces.create({ body: team }), 'false');
      const warning =
        'OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.';
      expect((await screen.findByTestId('setup-create-error')).textContent).toBe(warning);
      await userEvent.click(screen.getByRole('button', { name: 'Check your workspaces' }));
      expect(navigations.urls()).toContain(resolvedHref('/'));
      await pageTransition('pagehide');
      await pageTransition('pageshow');
      expect(screen.getByTestId('setup-create-error').textContent).toBe(warning);
      expect(screen.getByRole('button', { name: 'Check your workspaces' })).toBeVisible();
      const name = screen.getByRole<HTMLInputElement>('textbox', { name: 'Team name' });
      expect(name.value).toBe(team.name);
      expect(companyAccess().getAttribute('aria-checked')).toBe('false');
      expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(true);
      await userEvent.click(name);
      await userEvent.keyboard('{Enter}');
      expect(calls.create.mock.calls).toEqual([[{ body: team }]]);
    });
  });

  test('tells company workspaces with the same name apart by their address', async () => {
    signedIn({
      joinable: [
        {
          id: 'w-two',
          name: 'inkeep',
          alias: 'inkeep-2',
          domain: 'inkeep.test',
        },
        {
          id: 'w-three',
          name: 'inkeep',
          alias: 'inkeep-3',
          domain: 'inkeep.test',
        },
      ],
    });
    renderSetup();
    const section = await screen.findByTestId('join-workspaces');
    expect(
      within(section)
        .getAllByTestId('join-workspace')
        .map((row) => row.textContent),
    ).toEqual([
      'Iinkeepinkeep-2 · Anyone at inkeep.testJoin',
      'Iinkeepinkeep-3 · Anyone at inkeep.testJoin',
    ]);
  });

  test('opens on the join step when there is something to join, and Join lands in the joined workspace', async () => {
    const calls = signedIn({
      joinable: [
        {
          id: 'w-acme',
          name: 'Acme',
          alias: 'acme',
          domain: 'inkeep.test',
        },
        {
          id: 'w-docs',
          name: 'Docs Team',
          alias: 'docs-team',
          domain: 'inkeep.test',
        },
      ],
    });
    renderSetup();
    const section = await screen.findByTestId('join-workspaces');
    expect(pageHeading().textContent).toBe('Workspaces you can join');
    expect(screen.getAllByRole('heading', { name: 'Workspaces you can join' })).toHaveLength(1);
    expect(
      within(section)
        .getAllByTestId('join-workspace')
        .map((row) => row.textContent),
    ).toEqual([
      'AAcmeacme · Anyone at inkeep.testJoin',
      'DDocs Teamdocs-team · Anyone at inkeep.testJoin',
    ]);
    expect(createFormShown()).toBe(false);
    expect(screen.queryByRole('radio', { name: /^Personal/ })).toBeNull();
    await joinFromList('Docs Team');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-docs?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledWith({ workspaceId: 'w-docs' });
    expect(calls.create).not.toHaveBeenCalled();
  });

  test('lists invitations to you first, then company workspaces, then Create new workspace, and Join lands in the invited workspace', async () => {
    const calls = signedIn({
      joinable: [
        {
          id: 'w-acme',
          name: 'Acme',
          alias: 'acme',
          domain: 'inkeep.test',
        },
        {
          id: 'w-docs',
          name: 'Docs Team',
          alias: 'docs-team',
          domain: 'inkeep.test',
        },
      ],
      invitationsList: servedInvitations([
        invitationForYou('w-beta', {
          workspaceName: 'Beta',
          role: 'admin',
        }),
        invitationForYou('w-acme', {
          workspaceName: 'Acme',
          invitedBy: {
            id: 'user-grace',
            name: 'Grace Hopper',
            image: null,
            email: 'grace@example.test',
          },
        }),
        invitationForYou('w-own', { workspaceName: 'Own', member: true }),
      ]),
      accept: servedAcceptance('w-beta'),
    });
    renderSetup();
    const section = await screen.findByTestId('join-workspaces');
    expect(
      within(section)
        .getAllByTestId('join-workspace')
        .map((row) => row.textContent),
    ).toEqual([
      'BBetaInvited by Ada Park · as an adminDeclineJoin',
      'AAcmeInvited by Grace HopperDeclineJoin',
      'DDocs Teamdocs-team · Anyone at inkeep.testJoin',
    ]);
    expect(
      section.compareDocumentPosition(
        screen.getByRole('button', { name: 'Create new workspace' }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(calls.invitationsList.mock.calls.map(([input]) => input)).toEqual([
      { kind: 'workspace', limit: 100, includeTotalCount: true },
    ]);
    await joinFromList('Beta');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-beta?arrival=invited')),
    );
    expect(calls.accept).toHaveBeenCalledWith({ invitationId: 'i-w-beta' });
    expect(calls.join).not.toHaveBeenCalled();
  });

  test('lists files shared with you above the workspaces you can join, and Open accepts one and opens the file', async () => {
    const calls = signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
      accept: servedFileAcceptance('/northwind/plans/~/Q4%20roadmap'),
    });
    renderSetup();
    const shared = await screen.findByTestId('file-invitations-for-you');
    expect(within(shared).getByRole('heading', { name: 'Shared with you' })).toBeTruthy();
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.getByRole('heading', { level: 2, name: 'Workspaces you can join' })).toBeTruthy();
    expect(
      within(shared)
        .getAllByTestId('file-invitation-for-you')
        .map((row) => row.textContent),
    ).toEqual(['Q4 roadmapShared by Ada Park · NorthwindGuestOpen']);
    expect(
      shared.compareDocumentPosition(await screen.findByTestId('join-workspaces')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(within(shared).getByRole('button', { name: 'Open Q4 roadmap' }));

    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/northwind/plans/~/Q4%20roadmap')),
    );
    expect(calls.accept).toHaveBeenCalledWith({ invitationId: 'finv-roadmap' });
  });

  test('a shared file the server refuses as unusable says who to ask and stays on setup', async () => {
    signedIn({
      fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
      accept: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'INVITATION_UNUSABLE', 'Document invitation cannot be accepted'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
    expect((await screen.findByTestId('file-invitation-for-you-error')).textContent).toBe(
      'This invitation to Q4 roadmap can no longer be used. Ask Ada Park to share it again.',
    );
    expect(navigations.urls()).toEqual([]);
  });

  test('moves between the steps, keeps what was typed, and browser Back returns to the previous step', async () => {
    signedIn({ joinable: [ACME_JOINABLE] });
    renderSetup();
    await screen.findByTestId('join-workspaces');

    await goToCreateStep();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
    expect(window.location.search).toBe('?step=create');
    expect(pageHeading().textContent).toBe('Create a workspace');
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
    const teamName = await chooseTeam();
    await userEvent.clear(teamName);
    await userEvent.type(teamName, 'Kept team');
    await backToTypes();

    await userEvent.click(
      screen.getByRole('button', { name: 'Join an existing workspace instead' }),
    );

    expect(await screen.findByRole('button', { name: 'Join Acme' })).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(window.location.search).toBe('');
    expect(pageHeading().textContent).toBe('Workspaces you can join');
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));

    history.back();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.getByRole('radio', { name: /^Team/ }).getAttribute('aria-checked')).toBe('true');
    await continueToDetails();
    expect(screen.getByTestId<HTMLInputElement>('setup-team-name').value).toBe('Kept team');
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
  });

  test('opens on the create step with the way back when the URL names that step', async () => {
    visit('?step=create&notice=invitation-ended');
    signedIn({ joinable: [ACME_JOINABLE] });
    renderSetup();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
    expect(screen.getByTestId('setup-notice').textContent).toBe(
      'That invitation is no longer available.',
    );
    expect(screen.getByRole('button', { name: 'Join an existing workspace instead' })).toBeTruthy();
  });

  test('shows neither step until it knows whether there is something to join', async () => {
    const invitations = Promise.withResolvers<unknown>();
    const calls = signedIn({ invitationsList: () => invitations.promise });
    renderSetup();

    await waitFor(() => expect(calls.invitationsList).toHaveBeenCalled());
    expect(screen.getByTestId('setup-loading')).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(screen.queryByTestId('join-workspaces')).toBeNull();

    invitations.resolve({
      items: [invitationForYou('w-beta', { workspaceName: 'Beta' })],
      nextCursor: null,
    });

    expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(screen.queryByTestId('setup-loading')).toBeNull();
  });

  test('keeps a refusal that empties the join step on screen, and offers no way back once past it', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND')).workspaces.join({
            workspaceId: 'w-acme',
          }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');

    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      'You can no longer join Acme. Ask one of its admins for an invitation.',
    );
    expect(createFormShown()).toBe(false);

    await goToCreateStep();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('says a join blocked by a brain in the pending invitation needs a fix, not a retry', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'BRAIN_ACCESS_BLOCKED', "This brain's access can't change", {}),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');

    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      "A brain in this invitation to Acme can't be shared until we fix a problem with it. Your invitation still works once it's fixed.",
    );
  });

  test('keeps Create available when the invitations cannot be read, and opens the join step once Try again reads them', async () => {
    let reachable = false;
    const calls = signedIn({
      invitationsList: async (input) => {
        if (!reachable)
          throw await caught(
            realClient(async () =>
              publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
            ).me.invitations.list({}),
          );
        return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
      },
    });
    renderSetup();
    const notice = await screen.findByTestId('invitations-for-you-unavailable');
    expect(screen.queryAllByTestId('join-workspace')).toEqual([]);
    expect(createFormShown()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Create new workspace' })).toBeNull();
    reachable = true;
    await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    expect((await screen.findAllByTestId('join-workspace')).map((row) => row.textContent)).toEqual([
      'BBetaInvited by Ada ParkDeclineJoin',
    ]);
    expect(screen.queryByTestId('invitations-for-you-unavailable')).toBeNull();
    expect(createFormShown()).toBe(false);
    expect(calls.invitationsList.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test('stays on the failed check, with focus on Try again, while Try again reads the invitations and when it fails again', async () => {
    let answer: Call = refuseInvitations;
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      invitationsList: (input) => answer(input),
    });
    renderSetup();
    const notice = await screen.findByTestId('invitations-for-you-unavailable');
    const tryAgain = within(notice).getByRole('button', { name: 'Try again' });
    const held = Promise.withResolvers<void>();
    answer = async (input) => {
      await held.promise;
      return refuseInvitations(input);
    };
    const readsBefore = calls.invitationsList.mock.calls.length;

    await userEvent.click(tryAgain);
    await waitFor(() =>
      expect(calls.invitationsList.mock.calls.length).toBeGreaterThan(readsBefore),
    );

    expect(notice.isConnected).toBe(true);
    expect(createFormShown()).toBe(true);
    expect(screen.getAllByTestId('join-workspace').map((row) => row.textContent)).toEqual([
      'AAcmeacme · Anyone at inkeep.testJoin',
    ]);
    expect(document.activeElement).toBe(tryAgain);

    answer = refuseInvitations;
    held.resolve();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(notice.isConnected).toBe(true);
    expect(createFormShown()).toBe(true);
    expect(document.activeElement).toBe(tryAgain);
  });

  test('leaves the create form and its focus alone when a later read of the invitations fails', async () => {
    let answer: Call = servedInvitations([]);
    let files: Call = servedFileInvitations([]);
    signedIn({
      invitationsList: (input) => answer(input),
      fileInvitationsList: (input) => files(input),
    });
    renderSetup();
    const team = await screen.findByRole('radio', { name: /^Team/ });
    await userEvent.click(team);
    expect(document.activeElement).toBe(team);
    answer = refuseInvitations;
    files = servedFileInvitations([fileInvitationForYou()]);

    await queryClient.refetchQueries();
    await screen.findByTestId('file-invitations-for-you');

    expect(screen.queryByTestId('invitations-for-you-unavailable')).toBeNull();
    expect(createFormShown()).toBe(true);
    expect(document.activeElement).toBe(team);
  });

  test('keeps the create form open when an invitation arrives, and offers the join step for it', async () => {
    let answer: Call = servedInvitations([]);
    signedIn({ invitationsList: (input) => answer(input) });
    renderSetup();
    const team = await screen.findByRole('radio', { name: /^Team/ });
    await userEvent.click(team);
    answer = servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]);

    await queryClient.refetchQueries();
    const wayToJoin = await screen.findByRole('button', {
      name: 'Join an existing workspace instead',
    });

    expect(createFormShown()).toBe(true);
    expect(pageHeading().textContent).toBe('Create a workspace');
    expect(document.activeElement).toBe(team);

    await userEvent.click(wayToJoin);

    expect((await screen.findAllByTestId('join-workspace')).map((row) => row.textContent)).toEqual([
      'BBetaInvited by Ada ParkDeclineJoin',
    ]);
    expect(createFormShown()).toBe(false);
  });

  test('returns to the join step with the message when a join fails after moving to the create step', async () => {
    const held = Promise.withResolvers<void>();
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        await held.promise;
        throw await caught(
          realClient(async () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND')).workspaces.join({
            workspaceId: 'w-acme',
          }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');
    await waitFor(() =>
      expect(screen.getByTestId('setup-join').getAttribute('aria-busy')).toBe('true'),
    );
    history.back();
    await screen.findByRole('button', { name: 'Joining Acme' });
    await goToCreateStep();
    await waitFor(() => expect(createFormShown()).toBe(true));

    held.resolve();

    await waitFor(() => expect(createFormShown()).toBe(false));
    const message = screen.getByTestId('join-workspace-error');
    expect(message.textContent).toBe(
      'You can no longer join Acme. Ask one of its admins for an invitation.',
    );
    expect(message.checkVisibility()).toBe(true);
    expect(window.location.search).toBe('');
  });

  test('returns to the details step with the message when creating fails after moving to the join step', async () => {
    const held = Promise.withResolvers<void>();
    const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
    signedIn({
      joinable: [ACME_JOINABLE],
      create: async (input) => {
        await held.promise;
        return refuse(input);
      },
    });
    renderSetup();
    await screen.findByRole('button', { name: 'Join Acme' });
    await goToCreateStep();
    await create();
    history.back();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Join an existing workspace instead' }),
    );
    await waitFor(() => expect(createFormShown()).toBe(false));

    held.resolve();

    await waitFor(() => expect(detailsShown()).toBe(true));
    expect(screen.getByTestId('setup-create-error').checkVisibility()).toBe(true);
    expect(window.location.search).toBe('?step=details');

    await backToTypes();
    expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
  });

  test('says when files shared with you cannot be read, and lists them once Try again reads them', async () => {
    let reachable = false;
    signedIn({
      fileInvitationsList: async (input) => {
        if (!reachable)
          throw await caught(
            realClient(async () =>
              publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
            ).me.invitations.list({ kind: 'document' }),
          );
        return servedFileInvitations([fileInvitationForYou()])(input);
      },
    });
    renderSetup();
    const notice = await screen.findByTestId('file-invitations-for-you-unavailable');
    expect(notice.textContent).toContain('We could not check for files shared with you.');
    expect(screen.queryAllByTestId('file-invitation-for-you')).toEqual([]);
    expect(screen.getByTestId('setup-continue')).toBeTruthy();
    reachable = true;
    await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    expect(
      (await screen.findAllByTestId('file-invitation-for-you')).map((row) => row.textContent),
    ).toEqual(['Q4 roadmapShared by Ada Park · NorthwindGuestOpen']);
    expect(screen.queryByTestId('file-invitations-for-you-unavailable')).toBeNull();
  });

  test('declining an invitation removes its row and reads the invitations again', async () => {
    const calls = signedIn({
      invitationsList: servedInvitations([
        invitationForYou('w-beta', { workspaceName: 'Beta' }),
        invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
      ]),
    });
    renderSetup();
    await screen.findAllByTestId('join-workspace');
    const reads = calls.invitationsList.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
    await waitFor(() =>
      expect(screen.getAllByTestId('join-workspace').map((row) => row.textContent)).toEqual([
        'GGammaInvited by Ada ParkDeclineJoin',
      ]),
    );
    expect(calls.decline).toHaveBeenCalledWith({ invitationId: 'i-w-beta' });
    await waitFor(() => expect(calls.invitationsList.mock.calls.length).toBeGreaterThan(reads));
    expect(navigations.urls()).toEqual([]);
  });

  test('declining the last invitation moves to the create step with focus on the page heading', async () => {
    signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
    });
    renderSetup();
    await screen.findAllByTestId('join-workspace');
    await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('keeps a file shared with you on the create step when there is nothing to join', async () => {
    signedIn({ fileInvitationsList: servedFileInvitations([fileInvitationForYou()]) });
    renderSetup();

    const shared = await screen.findByTestId('file-invitations-for-you');
    expect(within(shared).getByRole('button', { name: 'Open Q4 roadmap' })).toBeTruthy();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(
      shared.compareDocumentPosition(screen.getByTestId('setup-create-form')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test('removes an invitation that can no longer be used and names who can send a new one', async () => {
    signedIn({
      invitationsList: servedInvitations([
        invitationForYou('w-beta', {
          workspaceName: 'Beta',
          invitedBy: {
            id: 'user-grace',
            name: 'Grace Hopper',
            image: null,
            email: 'grace@example.test',
          },
        }),
      ]),
      accept: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'INVITATION_UNUSABLE', 'CONFLICT'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await joinFromList('Beta');
    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      'This invitation to Beta can no longer be used. Ask Grace Hopper to send you a new one.',
    );
    expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
    expect(navigations.urls()).toEqual([]);
  });

  test('says it is joining while an invitation is accepted, then lands in the invited workspace', async () => {
    let release = () => {};
    signedIn({
      workspaces: [{ id: 'w-mine' }],
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      accept: () =>
        new Promise((resolve) => {
          release = () => resolve({ kind: 'workspace', workspaceId: 'w-beta' });
        }),
    });
    renderSetup();
    const join = await screen.findByRole('button', { name: 'Join Beta' });
    const status = screen.getByTestId('join-workspace-status');
    expect(status.textContent).toBe('');
    await userEvent.click(join);
    const joining = await screen.findByRole('button', { name: 'Joining Beta' });
    expect(joining.textContent).toBe('Joining');
    expect(status.textContent).toBe('Joining Beta…');
    release();
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-beta?arrival=invited')),
    );
  });

  test.each([
    [
      'seat_payment_failed',
      "The payment for your seat in Beta didn't go through. We've let the owners know. Try again later.",
    ],
    [
      'seat_billing_blocked',
      "Billing for Beta needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.",
    ],
    ['seat_billing_unavailable', 'We could not add you to Beta right now. Try again in a moment.'],
  ] as const)(
    'explains a seat refused with %s when joining through an invitation, and keeps the invitation',
    async (reason, message) => {
      signedIn({
        invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
        accept: async (input) => {
          throw await caught(
            realClient(async () => seatRefusal(reason)).me.invitations.accept({
              invitationId: String(input.invitationId),
            }),
          );
        },
      });
      renderSetup();
      await joinFromList('Beta');
      const error = await screen.findByTestId('join-workspace-error');
      expect(error.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(error));
      expect(screen.getByRole('button', { name: 'Join Beta' })).toBeTruthy();
      expect(navigations.urls()).toEqual([]);
    },
  );

  test.each([
    [
      409,
      'CONCURRENT_OPERATION',
      {},
      "Another change to Beta was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    ],
    [
      409,
      'ADMINISTRATOR_REQUIRED',
      undefined,
      'An administrator of Beta needs to make a change before you can join. Your invitation still works, so try again once they have.',
    ],
    [
      409,
      'WORKSPACE_READ_ONLY',
      { reasons: ['workspace_read_only'] },
      'Beta is read-only until a workspace owner subscribes. Your invitation still works once they do.',
    ],
  ] as const)(
    'keeps an invitation whose Join is refused with %i %s and %o in the list, saying what the invitation page says',
    async (status, code, data, message) => {
      signedIn({
        workspaces: [{ id: 'w-mine' }],
        invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
        accept: async (input) => {
          throw await caught(
            realClient(async () => publicApiError(status, code, code, data)).me.invitations.accept({
              invitationId: String(input.invitationId),
            }),
          );
        },
      });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
      const error = await screen.findByTestId('join-workspace-error');
      expect(error.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(error));
      expect(pageHeading().textContent).toBe('Workspaces you can join');
      expect(screen.getByRole('button', { name: 'Join Beta' })).toBeTruthy();
      expect(navigations.urls()).toEqual([]);
    },
  );

  test('sends a signed-out visitor straight to log-in and back to setup with its notice', async () => {
    api.fake = failingApi('UNAUTHORIZED');
    visit('?notice=invitation-declined');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('mode')).toBe('login');
    expect(target.searchParams.get('next')).toBe('/setup?notice=invitation-declined');
  });

  test('offers Personal on Max and Team on Teams Pro, with the trial end under the button rather than on the cards', async () => {
    signedIn();
    renderSetup();
    expect((await screen.findByTestId('setup-account')).textContent).toBe('sarah@inkeep.test');
    const personal = await screen.findByTestId('setup-start-personal');
    expect(within(personal).getByTestId('plan-badge').textContent).toBe('Max');
    expect(personal.textContent).toContain('A private workspace for your notes and AI tools.');
    const team = screen.getByTestId('setup-start-team');
    expect(within(team).getByTestId('plan-badge').textContent).toBe('Teams Pro');
    expect(personal.textContent).not.toContain('Free until');
    expect(team.textContent).not.toContain('Free until');
    expect(screen.getByTestId('setup-plans-line').textContent).toBe(
      'Free until Jan 1, 2099. No card required. See details',
    );
    expect(screen.getByRole('radio', { name: /^Personal/ }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.queryByTestId('setup-team-fields')).toBeNull();
  });

  test.each([
    { choice: 'personal', initialChoice: 'team', plan: 'Max' },
    { choice: 'team', initialChoice: 'personal', plan: 'Teams Pro' },
  ])(
    'keeps the $plan plan badge text readable in light theme across selection',
    async ({ choice, initialChoice, plan }) => {
      const previousTheme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
      onTestFinished(() => applyTheme(previousTheme));
      applyTheme('light');
      signedIn({
        email: 'setup@example.test',
        name: 'Setup Tester',
        companyDomain: 'example.test',
      });
      visit(`?step=create&start=${initialChoice}`);
      renderSetup();

      const card = page.getByTestId(`setup-start-${choice}`);
      const badge = card.getByText(plan, { exact: true });
      expect(matchMedia('(hover: hover)').matches).toBe(true);

      const contrastFailures = async (checked: boolean) => {
        await expect.element(card.getByRole('radio', { checked })).toBeVisible();
        await card.hover();
        expect(card.element().matches(':hover')).toBe(true);
        await expect.element(badge).toBeVisible();
        await settleAnimations();
        const contrast = await colorContrastOf(badge.element());
        expect(contrast.checked.length, 'the visible plan text was measured').toBeGreaterThan(0);
        expect(contrast.undetermined).toEqual([]);
        return contrast.failing.map(({ ratio }) => ratio);
      };

      const unchecked = await contrastFailures(false);
      await card.getByRole('radio').click();
      const checked = await contrastFailures(true);
      expect({ unchecked, checked }, 'WCAG AA plan text contrast').toEqual({
        unchecked: [],
        checked: [],
      });
    },
  );

  test('says no card is needed and links to the plan details in a new tab', async () => {
    signedIn();
    renderSetup();
    const line = await screen.findByTestId('setup-plans-line');
    expect(line.textContent).toContain('No card required.');
    const link = within(line).getByRole('link', { name: 'See details about plans' });
    expect(link.getAttribute('href')).toBe('https://openknowledge.com/pricing');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
  });

  test('does not mention cards or plans on a deployment without billing', async () => {
    signedIn({
      plansList: servedPlans(OFFERED_PLANS_WITHOUT_BILLING),
      trialOffersList: servedTrialOffers([]),
    });
    renderSetup();
    await screen.findByTestId('setup-start-personal');
    expect(screen.queryByTestId('setup-plans-line')).toBeNull();
  });

  test('starts on Team when the link it came from asks for a team workspace', async () => {
    signedIn();
    visit('?start=team');
    renderSetup();
    expect((await screen.findByRole('radio', { name: /^Team/ })).getAttribute('aria-checked')).toBe(
      'true',
    );
    await continueToDetails();
    expect(screen.getByTestId<HTMLInputElement>('setup-team-name').value).toBe('inkeep');
  });

  test('starts on Personal when the link asks for a choice it does not offer', async () => {
    signedIn();
    visit('?start=enterprise');
    renderSetup();
    expect(
      (await screen.findByRole('radio', { name: /^Personal/ })).getAttribute('aria-checked'),
    ).toBe('true');
    await continueToDetails();
    expect(screen.queryByTestId('setup-team-fields')).toBeNull();
  });

  test('keeps the choice a link asked for when the join step comes first', async () => {
    signedIn({ joinable: [ACME_JOINABLE] });
    visit('?start=team');
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Create new workspace' }));
    expect((await screen.findByRole('radio', { name: /^Team/ })).getAttribute('aria-checked')).toBe(
      'true',
    );
    const search = new URLSearchParams(window.location.search);
    expect(search.get('step')).toBe('create');
    expect(search.get('start')).toBe('team');
  });

  test('keeps the choice a link asked for through log-in', async () => {
    api.fake = failingApi('UNAUTHORIZED');
    visit('?start=team');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.searchParams.get('next')).toBe('/setup?start=team');
  });

  test('names the paid plans from the API', async () => {
    signedIn({
      plansList: servedPlans([
        { ...CREATOR_PLAN, name: 'Starter' },
        MAX_PLAN,
        { ...TEAMS_PRO_PLAN, name: 'Teams Plus' },
      ]),
    });
    renderSetup();
    const team = await screen.findByTestId('setup-start-team');
    expect(within(team).getByTestId('plan-badge').textContent).toBe('Teams Plus');
    const personal = screen.getByTestId('setup-start-personal');
    expect(within(personal).getByTestId('plan-badge').textContent).toBe('Max');
  });

  test('names the plan a new workspace starts on, with no trial, once the launch trial is over', async () => {
    signedIn({
      trialOffersList: servedTrialOffers(LAUNCH_TRIAL_OVER),
    });
    renderSetup();
    const personal = await screen.findByTestId('setup-start-personal');
    expect(personal.textContent).toContain('A private workspace for your notes and AI tools.');
    expect(within(personal).getByTestId('plan-badge').textContent).toBe('Creator');
    expect(personal.textContent).not.toContain('Free until');
    const team = screen.getByTestId('setup-start-team');
    expect(within(team).getByTestId('plan-badge').textContent).toBe('Teams Pro');
    expect(team.textContent).not.toContain('Free until');
    expect(screen.getByTestId('setup-plans-line').textContent).toBe(
      'No card required. See details',
    );
  });

  test('says a new team is read-only until an owner subscribes, and promises no card-free start for it, once the launch trial is over', async () => {
    signedIn({
      trialOffersList: servedTrialOffers(LAUNCH_TRIAL_OVER),
    });
    renderSetup();
    const team = await screen.findByTestId('setup-start-team');
    expect(team.textContent).toContain('Read-only until an owner subscribes in Billing.');
    const personal = screen.getByTestId('setup-start-personal');
    expect(personal.textContent).not.toContain('Read-only');
    expect(screen.getByTestId('setup-plans-line').textContent).toContain('No card required');

    await userEvent.click(screen.getByRole('radio', { name: /^Team/ }));

    const line = screen.getByTestId('setup-plans-line');
    expect(line.textContent).not.toContain('No card required');
    expect(within(line).getByRole('link', { name: 'See details about plans' })).toBeTruthy();
  });

  test('still says no card is needed for a new team during the launch trial', async () => {
    signedIn();
    renderSetup();
    await userEvent.click(await screen.findByRole('radio', { name: /^Team/ }));

    expect(screen.getByTestId('setup-plans-line').textContent).toContain('No card required');
    expect(screen.getByTestId('setup-start-team').textContent).not.toContain('Read-only');
  });

  test('prefills a company team name from the email domain and previews its URL', async () => {
    signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    const name = await chooseTeam();
    expect(name.value).toBe('inkeep');
    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(`${host}/inkeep`);
    await userEvent.fill(name, 'Acme Research');
    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(`${host}/acme-research`);
    expect(screen.queryByRole('textbox', { name: /Workspace URL/ })).toBeNull();
  });

  test('uses the configured Cloud server host for a desktop workspace URL preview', async () => {
    const endpoint = createLocalEndpointStandIn();
    const desktop = createDesktopClients({
      cloudServer: DESKTOP_CLOUD_SERVER,
      ...endpoint.inputs,
    });
    installClients(desktop);
    onTestFinished(() => installShellClients());
    expect(location.origin).not.toBe(DESKTOP_CLOUD_SERVER);

    signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    await chooseTeam();

    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(
      `${new URL(DESKTOP_CLOUD_SERVER).host}/inkeep`,
    );
  });

  test.each([
    ['sarah@gmail.com', 'Sarah Lee', "Sarah's Team"],
    ['sarah.k@outlook.com', '', "Sarah's Team"],
  ])('prefills %s at a consumer domain with the first name', async (email, name, expected) => {
    signedIn({ email, name, companyDomain: null });
    renderSetup();
    expect((await chooseTeam()).value).toBe(expected);
    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(`${host}/sarahs-team`);
  });

  test('creates a team workspace with the typed name, then asks for teammates', async () => {
    const calls = signedIn();
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, '  Acme Research ');
    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'team', name: 'Acme Research' } });
    expect(calls.approveDomain).toHaveBeenCalledWith({
      workspaceId: 'w-team',
      domain: 'inkeep.test',
    });
    expect(screen.getByTestId('setup-invite-form').textContent).toContain(
      'Invite people to Acme Research. Everyone you invite joins as a member. People at inkeep.test can also join on their own.',
    );
    expect(navigations.urls()).toEqual([]);
  });

  test('offers company access for the domain the sign-in proves on the team card, on by default', async () => {
    signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    await screen.findByTestId('setup-account');
    expect(screen.queryByTestId('setup-company-access')).toBeNull();
    await chooseTeam();
    expect(screen.getByTestId('setup-company-access').textContent).toBe(
      'Let anyone at inkeep.test joinAnyone with a Google Workspace account at inkeep.test can join as a member, without an invitation. Each person who joins adds a seat. You can remove this later in Settings › Members.',
    );
    const toggle = screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  test('creates a team workspace without company access when the toggle is off', async () => {
    const calls = signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    await chooseTeam();
    await userEvent.click(screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' }));
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'team', name: 'inkeep' } });
    expect(calls.approveDomain).not.toHaveBeenCalled();
    const step = screen.getByTestId('setup-invite-form').textContent;
    expect(step).toContain('Invite people to');
    expect(step).not.toContain('can also join on their own');
    expect(screen.queryByTestId('setup-company-access-not-on')).toBeNull();
  });

  const NOT_YET =
    "Your workspace was created, but people at inkeep.test can't join on their own yet.";

  test.each([
    [
      'refuses an unproven domain',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'domain_not_proven' }),
      `${NOT_YET} Sign in with Google using your Google Workspace account at inkeep.test, then turn it on in Settings › Members.`,
    ],
    [
      'refuses an unverified email',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'email_unverified' }),
      `${NOT_YET} Verify your email address, then turn it on in Settings › Members.`,
    ],
    [
      'refuses a school domain',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'school_domain' }),
      `${NOT_YET} School domains can't be used for company access.`,
    ],
    [
      "refuses a domain that is not the owner's own",
      () =>
        approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'not_your_email_domain' }),
      `${NOT_YET} Only the domain of your own email can be approved.`,
    ],
    [
      'is refused for another reason',
      () => approvalError(403, 'FORBIDDEN'),
      `${NOT_YET} Once your workspace is ready, you can turn that on in Settings › Members.`,
    ],
    [
      'finds the session expired',
      () => approvalError(401, 'UNAUTHORIZED'),
      `${NOT_YET} Sign in again, then turn that on in Settings › Members.`,
    ],
    [
      'is refused while the owner grant is still being applied',
      () => approvalError(503, 'SERVICE_UNAVAILABLE', { reason: 'membership_pending' }),
      `${NOT_YET} Once your workspace is ready, you can turn that on in Settings › Members.`,
    ],
    [
      'times out at the gateway, so it may have applied',
      () => approvalError(504, 'GATEWAY_TIMEOUT'),
      'Your workspace was created, but OpenKnowledge did not confirm whether people at inkeep.test can join on their own. Check Company access in Settings › Members.',
    ],
    [
      'gets no answer, so it may have applied',
      unansweredApproval,
      'Your workspace was created, but OpenKnowledge did not confirm whether people at inkeep.test can join on their own. Check Company access in Settings › Members.',
    ],
  ] as const)(
    'keeps the created workspace and says what to do when the company access approval %s',
    async (_, failing, notice) => {
      const failure = await failing();
      const calls = signedIn({
        approveDomain: async () => {
          throw failure;
        },
      });
      renderSetup();
      await chooseTeam();
      await create();
      expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
      expect(calls.create).toHaveBeenCalledTimes(1);
      expect(calls.approveDomain).toHaveBeenCalledTimes(1);
      const shown = screen.getByTestId('setup-company-access-not-on');
      expect(shown.textContent).toBe(notice);
      expect(shown.checkVisibility()).toBe(true);
      expect(screen.getByTestId('setup-invite-form').textContent).not.toContain(
        'can also join on their own',
      );
      expect(navigations.urls()).toEqual([]);
    },
  );

  const PENDING_TEAM = {
    workspace: {
      kind: 'team',
      id: 'w-team',
      name: 'inkeep',
      alias: 'alias',
      role: 'owner',
      plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
    },
    membershipState: 'pending',
  };

  async function notFound(): Promise<unknown> {
    return caught(
      realClient(async () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND')).workspaces.get({
        workspaceId: 'w-team',
      }),
    );
  }

  function settleWithoutTime() {
    return act(() => vi.advanceTimersByTimeAsync(0));
  }

  async function settledWithoutTime(reached: () => boolean) {
    for (let frame = 0; frame < 50 && !reached(); frame += 1) {
      await settleWithoutTime();
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    expect(reached()).toBe(true);
  }

  async function pendingTeamUntilFirstRead(laterReads: Call) {
    const creation = Promise.withResolvers<unknown>();
    const firstRead = Promise.withResolvers<unknown>();
    let reads = 0;
    const calls = signedIn({
      create: () => creation.promise,
      getWorkspace: (input) => {
        reads += 1;
        return reads === 1 ? firstRead.promise : laterReads(input);
      },
    });
    renderSetup();
    await chooseTeam();
    await create();
    await waitFor(() => expect(calls.create).toHaveBeenCalledTimes(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    creation.resolve(PENDING_TEAM);
    await settledWithoutTime(() => calls.getWorkspace.mock.calls.length === 1);
    return { calls, firstRead };
  }

  test('approves the domain only once the new workspace lets its owner manage company domains', async () => {
    let laterReads = 0;
    const { calls, firstRead } = await pendingTeamUntilFirstRead(async () => {
      laterReads += 1;
      return ownerRead('w-team', laterReads > 1);
    });
    firstRead.reject(await notFound());
    await settledWithoutTime(() => vi.getTimerCount() === 2);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await settledWithoutTime(
      () => calls.getWorkspace.mock.calls.length === 2 && vi.getTimerCount() === 2,
    );
    await act(() => vi.advanceTimersByTimeAsync(1_999));
    expect(calls.getWorkspace).toHaveBeenCalledTimes(2);
    expect(calls.approveDomain).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    await settledWithoutTime(() => calls.approveDomain.mock.calls.length === 1);
    vi.useRealTimers();

    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(calls.getWorkspace.mock.calls.map(([input]) => input)).toEqual([
      { workspaceId: 'w-team' },
      { workspaceId: 'w-team' },
      { workspaceId: 'w-team' },
    ]);
    expect(calls.approveDomain).toHaveBeenCalledTimes(1);
    expect(calls.approveDomain).toHaveBeenCalledWith({
      workspaceId: 'w-team',
      domain: 'inkeep.test',
    });
    expect(screen.getByTestId('setup-invite-form').textContent).toContain(
      'People at inkeep.test can also join on their own.',
    );
  });

  test('stops waiting 30 seconds after it started, with a later read still open, and never approves late', async () => {
    const laterRead = Promise.withResolvers<unknown>();
    const { calls, firstRead } = await pendingTeamUntilFirstRead(() => laterRead.promise);
    firstRead.reject(await notFound());
    await settledWithoutTime(() => vi.getTimerCount() === 2);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(calls.getWorkspace).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(27_999));
    expect(screen.queryByRole('heading', { name: 'Invite teammates' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    vi.useRealTimers();

    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(screen.getByTestId('setup-company-access-not-on').textContent).toBe(
      `${NOT_YET} Once your workspace is ready, you can turn that on in Settings › Members.`,
    );
    await act(async () => {
      laterRead.resolve(ownerRead('w-team', true));
    });
    expect(calls.getWorkspace).toHaveBeenCalledTimes(2);
    expect(calls.create).toHaveBeenCalledTimes(1);
    expect(calls.approveDomain).not.toHaveBeenCalled();
  });

  test('sends no approval when the ready answer arrives after the 30 second cutoff but before its timer fires', async () => {
    const { calls, firstRead } = await pendingTeamUntilFirstRead(async () => {
      throw new Error('only the first read is expected');
    });
    const started = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(started + 30_001);
    onTestFinished(() => clock.mockRestore());
    firstRead.resolve(ownerRead('w-team', true));
    await settledWithoutTime(
      () => screen.queryByRole('heading', { name: 'Invite teammates' }) !== null,
    );
    clock.mockRestore();
    vi.useRealTimers();

    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(screen.getByTestId('setup-company-access-not-on').textContent).toBe(
      `${NOT_YET} Once your workspace is ready, you can turn that on in Settings › Members.`,
    );
    expect(calls.getWorkspace).toHaveBeenCalledTimes(1);
    expect(calls.approveDomain).not.toHaveBeenCalled();
  });

  test('stops waiting and says to sign in again when the session ends before the owner grant applies', async () => {
    const { calls, firstRead } = await pendingTeamUntilFirstRead(async () => {
      throw new Error('only the first read is expected');
    });
    vi.useRealTimers();
    firstRead.reject(
      await caught(
        realClient(async () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')).workspaces.get({
          workspaceId: 'w-team',
        }),
      ),
    );

    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(screen.getByTestId('setup-company-access-not-on').textContent).toBe(
      `${NOT_YET} Sign in again, then turn that on in Settings › Members.`,
    );
    expect(calls.getWorkspace).toHaveBeenCalledTimes(1);
    expect(calls.approveDomain).not.toHaveBeenCalled();
  });

  test('holds every choice until the create and the approval are answered', async () => {
    const creation = Promise.withResolvers<unknown>();
    const approval = Promise.withResolvers<unknown>();
    const calls = signedIn({
      create: () => creation.promise,
      approveDomain: () => approval.promise,
    });
    renderSetup();
    await chooseTeam();
    await create();
    const held = ':disabled, [aria-disabled="true"]';
    const shownToggle = () =>
      screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' });
    const choiceIsHeld = () => {
      const toggle = shownToggle();
      expect(toggle.matches(held)).toBe(true);
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('button', { name: 'Back' }).matches(held)).toBe(true);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' }).readOnly).toBe(
        true,
      );
      expect(
        screen.getByRole('checkbox', { name: 'Email me product updates and tips' }).matches(held),
      ).toBe(true);
      expect(screen.getByTestId<HTMLInputElement>('setup-team-name').readOnly).toBe(true);
    };
    await waitFor(() => expect(shownToggle().matches(held)).toBe(true));
    choiceIsHeld();
    history.back();
    for (const radio of await screen.findAllByRole('radio')) expect(radio.matches(held)).toBe(true);
    await continueToDetails();

    await act(async () => {
      creation.resolve({
        workspace: {
          kind: 'team',
          id: 'w-team',
          name: 'inkeep',
          alias: 'alias',
          role: 'owner',
          plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
        },
        membershipState: 'applied',
      });
    });
    await waitFor(() =>
      expect(calls.approveDomain).toHaveBeenCalledWith({
        workspaceId: 'w-team',
        domain: 'inkeep.test',
      }),
    );
    choiceIsHeld();
    approval.resolve({
      domain: 'inkeep.test',
      approvedBy: { id: 'u', name: 'Sarah Lee', image: null, email: 'sarah@inkeep.test' },
      approvedAt: TRIAL_END,
    });

    await screen.findByRole('heading', { name: 'Invite teammates' });
  });

  test.each([
    ['a company email without a Google Workspace sign-in', 'sarah@inkeep.test', 'inkeep'],
    ['a personal Google account', 'sarah@gmail.com', "Sarah's Team"],
  ])('offers no company access for %s', async (_, email, name) => {
    const calls = signedIn({ email, companyDomain: null });
    renderSetup();
    await chooseTeam();
    expect(screen.queryByTestId('setup-company-access')).toBeNull();
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'team', name } });
    expect(calls.approveDomain).not.toHaveBeenCalled();
  });

  test('follows the joinable list across pages', async () => {
    const workspace = (id: string) => ({
      id,
      name: `Team ${id}`,
      alias: id,
      domain: 'inkeep.test',
    });
    const calls = signedIn({
      joinableList: async (input) =>
        input.cursor === undefined
          ? { items: [workspace('a')], nextCursor: 'a' }
          : { items: [workspace('b')], nextCursor: null },
    });
    renderSetup();
    const section = await screen.findByTestId('join-workspaces');
    expect(within(section).getAllByTestId('join-workspace')).toHaveLength(2);
    expect(calls.joinableList.mock.calls.map(([input]) => input)).toEqual([
      { limit: 100 },
      { limit: 100, cursor: 'a' },
    ]);
    expect(screen.queryByTestId('join-workspaces-truncated')).toBeNull();
  });

  test('says when the list was cut short after the page bound', async () => {
    let page = 0;
    signedIn({
      joinableList: async () => {
        page += 1;
        return {
          items: Array.from({ length: 100 }, (_, index) => ({
            id: `w${page}-${index}`,
            name: `W${page}-${index}`,
            alias: `w${page}-${index}`,
            domain: 'inkeep.test',
          })),
          nextCursor: `page-${page}`,
        };
      },
    });
    renderSetup();
    expect((await screen.findByTestId('join-workspaces-truncated')).textContent).toBe(
      'Only the first 500 are listed. There may be more workspaces you can join.',
    );
    expect(screen.getAllByTestId('join-workspace')).toHaveLength(500);
    expect(page).toBe(5);
  });

  test('says when it could not check for joinable workspaces', async () => {
    signedIn({
      joinableList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).me.joinableWorkspaces.list({}),
        );
      },
    });
    renderSetup();
    const notice = await screen.findByTestId('join-workspaces-unavailable');
    expect(notice.textContent).toContain(
      'We could not check for workspaces you can join. Reload this page to check again before you create a new one.',
    );
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Create new workspace' })).toBeNull();
  });

  test('shows invitations with its warning and the create form when the company check failed', async () => {
    signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      joinableList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).me.joinableWorkspaces.list({}),
        );
      },
    });
    renderSetup();

    expect(await screen.findByTestId('join-workspaces-unavailable')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.getByRole('heading', { level: 2, name: 'Workspaces you can join' })).toBeTruthy();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Create new workspace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('opens on the create step with no join list or way back when nothing can be joined', async () => {
    signedIn();
    renderSetup();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(pageHeading().textContent).toBe('Create a workspace');
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test.each([
    [
      404,
      'NOT_FOUND',
      'You can no longer join Acme. Ask one of its admins for an invitation.',
      false,
    ],
    [
      403,
      'FORBIDDEN',
      "Your pending invitation to Acme can't be used yet. Ask one of its admins to check the invitation.",
      true,
    ],
    [409, 'CONFLICT', "Couldn't join Acme. Try again.", true],
    [
      503,
      'SERVICE_UNAVAILABLE',
      'OpenKnowledge is temporarily unavailable. Try again in a few minutes.',
      true,
    ],
  ])('explains a %i refusal to join', async (status, code, message, stillListed) => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () => publicApiError(status, code, code)).workspaces.join({
            workspaceId: 'w-acme',
          }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');
    const error = await screen.findByTestId('join-workspace-error');
    expect(error.textContent).toBe(message);
    await waitFor(() => expect(document.activeElement).toBe(error));
    expect(screen.queryByRole('button', { name: 'Join Acme' }) !== null).toBe(stillListed);
    expect(navigations.urls()).toEqual([]);
  });

  test('says it is joining while the seat is processed, then lands in the joined workspace', async () => {
    let release = () => {};
    signedIn({
      workspaces: [{ id: 'w-mine' }],
      joinable: [ACME_JOINABLE],
      join: (input) =>
        new Promise((resolve) => {
          release = () => resolve({ workspaceId: input.workspaceId });
        }),
    });
    renderSetup();
    const join = await screen.findByRole('button', { name: 'Join Acme' });
    const status = screen.getByTestId('join-workspace-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('');
    await userEvent.click(join);
    const joining = await screen.findByRole('button', { name: 'Joining Acme' });
    expect(joining).toBe(join);
    expect(joining.textContent).toBe('Joining');
    expect(joining.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe('Joining Acme…');
    expect(document.activeElement).toBe(joining);
    expect(navigations.urls()).toEqual([]);
    release();
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
  });

  test.each([
    [
      'seat_payment_failed',
      "The payment for your seat in Acme didn't go through. We've let the owners know. Try again later.",
    ],
    [
      'seat_billing_blocked',
      "Billing for Acme needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.",
    ],
    ['seat_billing_unavailable', 'We could not add you to Acme right now. Try again in a moment.'],
  ] as const)(
    'explains a seat refused with %s, keeps Join available, and joins when tried again',
    async (reason, message) => {
      let refused = false;
      const calls = signedIn({
        joinable: [ACME_JOINABLE],
        join: async (input) => {
          if (refused) return { workspaceId: input.workspaceId };
          refused = true;
          throw await caught(
            realClient(async () => seatRefusal(reason)).workspaces.join({
              workspaceId: 'w-acme',
            }),
          );
        },
      });
      renderSetup();
      await joinFromList('Acme');
      const error = await screen.findByTestId('join-workspace-error');
      expect(error.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(error));
      expect(navigations.urls()).toEqual([]);

      await userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
      await waitFor(() =>
        expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
      );
      expect(calls.join).toHaveBeenCalledTimes(2);
    },
  );

  test('says a join is held while a brain in the pending invitation is still being set up, keeps Join available, and joins when tried again', async () => {
    let held = false;
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      join: async (input) => {
        if (held) return { workspaceId: input.workspaceId };
        held = true;
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'BRAIN_SETTING_UP', 'CONFLICT'),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');
    const error = await screen.findByTestId('join-workspace-error');
    expect(error.textContent).toBe(
      "A brain in your invitation to Acme is still being set up, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    );
    await waitFor(() => expect(document.activeElement).toBe(error));
    expect(navigations.urls()).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledTimes(2);
  });

  test('joins while the browser reports offline when OpenKnowledge Cloud answers', async () => {
    const calls = signedIn({ joinable: [ACME_JOINABLE] });
    renderSetup();
    await screen.findByRole('button', { name: 'Join Acme' });
    goOffline();
    await joinFromList('Acme');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledWith({ workspaceId: 'w-acme' });
    expect(screen.queryByTestId('join-workspace-error')).toBeNull();
  });

  test('says the browser is offline, and keeps Join available, when joining does not reach OpenKnowledge Cloud while offline', async () => {
    let reachable = false;
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      join: async (input) => {
        if (!reachable) throw await droppedConnection();
        return { workspaceId: input.workspaceId };
      },
    });
    renderSetup();
    await screen.findByRole('button', { name: 'Join Acme' });
    goOffline();
    await joinFromList('Acme');
    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(OFFLINE_MESSAGE);
    expect(calls.join).toHaveBeenCalledTimes(1);

    reachable = true;
    await userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledTimes(2);
  });

  test('says a join was not confirmed when the connection drops while online', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await droppedConnection();
      },
    });
    renderSetup();
    await joinFromList('Acme');
    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      'OpenKnowledge did not confirm whether you joined Acme. Joining again is safe.',
    );
  });

  test('keeps an invitation whose join was not confirmed, with its Join beside the message', async () => {
    signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      accept: async () => {
        throw await droppedConnection();
      },
    });
    renderSetup();
    await joinFromList('Beta');
    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      'OpenKnowledge did not confirm whether you joined Beta. Joining again is safe.',
    );
    expect(screen.getByRole('button', { name: 'Join Beta' })).toBeTruthy();
  });

  test.each([
    ['   ', 'Enter a team name.'],
    ['x'.repeat(121), 'Use 120 characters or fewer.'],
  ])('refuses the team name %j before calling the server', async (value, message) => {
    const calls = signedIn();
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, value);
    await create();
    expect((await screen.findByTestId('setup-team-name-error')).textContent).toBe(message);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(name.getAttribute('aria-describedby')).toContain(
      screen.getByTestId('setup-team-name-error').id,
    );
    expect(calls.create).not.toHaveBeenCalled();
  });

  test('shows a team name the server refused next to the field', async () => {
    signedIn({ create: createRefusal(400, 'BAD_REQUEST') });
    renderSetup();
    await chooseTeam();
    await create();
    expect((await screen.findByTestId('setup-team-name-error')).textContent).toBe(
      'This team name could not be used. Enter a name of 1 to 120 characters.',
    );
  });

  test.each([
    ['PERSONAL_WORKSPACE_LIMIT', 'You already have a personal workspace.'],
    ['WORKSPACE_MEMBERSHIP_LIMIT', "You've reached the workspace membership limit."],
  ])('names the %s refusal and keeps the form open', async (code, message) => {
    signedIn({ create: createRefusal(409, code) });
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(message);
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(false);
  });

  test.each([
    [
      503,
      'SERVICE_UNAVAILABLE',
      'OpenKnowledge is temporarily unavailable. Try again in a few minutes.',
    ],
    [403, 'FORBIDDEN', 'Your workspace could not be created. Try again.'],
  ])('retains the team form after a %i refusal and allows retry', async (status, code, message) => {
    signedIn({ create: createRefusal(status, code) });
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, 'Acme Research');
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(message);
    expect(screen.getByTestId<HTMLInputElement>('setup-team-name').value).toBe('Acme Research');
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(false);
    expect(navigations.urls()).toEqual([]);
  });

  test('does not offer a retry when the create may already have happened', async () => {
    const calls = signedIn({
      create: async () => {
        throw await droppedConnection();
      },
    });
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
      'OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.',
    );
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('setup-create-form'));
    expect(calls.create).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId('setup-check-workspaces'));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('creates the workspace while the browser reports offline when OpenKnowledge Cloud answers', async () => {
    const calls = signedIn();
    renderSetup();
    await chooseTeam();
    goOffline();
    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  test('says the browser is offline, and keeps Create available, when creating does not reach OpenKnowledge Cloud while offline', async () => {
    let reachable = false;
    const calls = signedIn({
      create: async (input) => {
        if (!reachable) throw await droppedConnection();
        return {
          workspace: {
            kind: 'team',
            id: 'w-team',
            name: String(input.body.name),
            alias: 'alias',
            role: 'owner',
            plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
          },
          membershipState: 'applied',
        };
      },
    });
    renderSetup();
    await chooseTeam();
    goOffline();
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(OFFLINE_MESSAGE);
    expect(calls.create).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('setup-check-workspaces')).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(false);

    reachable = true;
    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    expect(calls.create).toHaveBeenCalledTimes(2);
  });

  test('keeps a gateway failure unconfirmed while the browser reports offline, since the network answered', async () => {
    signedIn({
      create: async () => {
        throw await caught(
          realClient(
            async () =>
              new Response('<html>Bad Gateway</html>', {
                status: 502,
                headers: { 'content-type': 'text/html' },
              }),
          ).workspaces.create({ body: { kind: 'personal' } }),
        );
      },
    });
    renderSetup();
    await screen.findByTestId('setup-account');
    goOffline();
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
      'OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.',
    );
    expect(screen.getByTestId('setup-check-workspaces')).toBeTruthy();
  });

  test('sends someone whose session ended while creating back to sign in', async () => {
    signedIn({ create: createRefusal(401, 'UNAUTHORIZED') });
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/welcome?mode=login&next=%2Fsetup%3Fstep%3Ddetails'),
      ),
    );
  });

  test.each([
    ['invitation-declined', 'You declined the invitation.'],
    ['invitation-ended', 'That invitation is no longer available.'],
  ])('shows the fixed message for the %s notice', async (notice, message) => {
    signedIn();
    visit(`?notice=${notice}`);
    renderSetup();
    expect((await screen.findByTestId('setup-notice')).textContent).toBe(message);
  });

  test('ignores a notice outside the closed set instead of echoing it', async () => {
    signedIn();
    visit(`?notice=${encodeURIComponent('Your account was deleted')}`);
    renderSetup();
    await screen.findByTestId('setup-account');
    expect(screen.queryByTestId('setup-notice')).toBeNull();
    expect(document.body.textContent).not.toContain('Your account was deleted');
  });

  test('lets an account that already has a workspace create another or go back', async () => {
    signedIn({ workspaces: [{ id: 'w1' }] });
    renderSetup();
    expect(await screen.findByTestId('setup-create')).toBeTruthy();
    await userEvent.click(screen.getByTestId('setup-open-projects'));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('has no way back for an account without a workspace', async () => {
    signedIn();
    renderSetup();
    await screen.findByTestId('setup-continue');
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();
  });

  test('finds a workspace made in another tab when the person comes back to this one', async () => {
    let items: readonly Record<string, unknown>[] = [];
    signedIn({ workspacesList: async () => ({ items, nextCursor: null }) });
    renderSetup();
    await screen.findByTestId('setup-continue');
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();

    items = [
      {
        id: 'w-other-tab',
        name: "Sarah's",
        alias: 'sarah',
        role: 'owner',
        plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
        membershipState: 'applied',
      },
    ];
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await userEvent.click(await screen.findByTestId('setup-open-projects'));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('keeps the page as it was when the check on coming back cannot reach Cloud', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let reachable = true;
    signedIn({
      workspacesList: async () => {
        if (!reachable)
          throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { code: 'SERVICE_UNAVAILABLE' });
        return {
          items: [
            {
              id: 'w1',
              name: 'Acme',
              alias: 'acme',
              role: 'member',
              plan: {
                id: PLAN_IDS.max,
                name: 'Max',
                trial: { status: 'active', endsAt: TRIAL_END },
              },
              membershipState: 'applied',
            },
          ],
          nextCursor: null,
        };
      },
    });
    renderSetup();
    await screen.findByTestId('setup-open-projects');

    reachable = false;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[setup] workspaces you belong to unavailable',
        expect.anything(),
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByTestId('setup-open-projects')).toBeTruthy();
    expect(screen.getByTestId('setup-create')).toBeTruthy();
  });

  test('keeps the page as it was when the session ended before the check on coming back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let signedOut = false;
    signedIn({
      workspacesList: async () => {
        if (signedOut) throw Object.assign(new Error('UNAUTHORIZED'), { code: 'UNAUTHORIZED' });
        return {
          items: [
            {
              id: 'w1',
              name: 'Acme',
              alias: 'acme',
              role: 'member',
              plan: {
                id: PLAN_IDS.max,
                name: 'Max',
                trial: { status: 'active', endsAt: TRIAL_END },
              },
              membershipState: 'applied',
            },
          ],
          nextCursor: null,
        };
      },
    });
    renderSetup();
    await screen.findByTestId('setup-open-projects');

    signedOut = true;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[setup] workspaces you belong to could not be checked again',
        expect.anything(),
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByTestId('setup-open-projects')).toBeTruthy();
    expect(navigations.urls()).toEqual([]);
  });

  test('switches account by signing out to the welcome page', async () => {
    signedIn();
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    onTestFinished(() => vi.unstubAllGlobals());
    renderSetup();
    await userEvent.click(await screen.findByTestId('setup-account'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/welcome?mode=login&switchAccount=true')),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/auth/sign-out');
  });

  test('a switch account that cannot sign out stays on setup and says so', async () => {
    signedIn();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    onTestFinished(() => vi.unstubAllGlobals());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    renderSetup();
    await userEvent.click(await screen.findByTestId('setup-account'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));

    expect((await screen.findByTestId('setup-sign-out-failed')).textContent).toBe(
      'You could not be signed out. Check your connection and try again.',
    );
    expect(navigations.urls()).toEqual([]);
    expect(screen.getByTestId('setup-account').hasAttribute('disabled')).toBe(false);
  });

  test('reports an outage with a retry instead of treating it as signed out', async () => {
    api.fake = failingApi('SERVICE_UNAVAILABLE');
    renderSetup();
    expect((await screen.findByTestId('setup-unavailable')).textContent).toContain(
      'OpenKnowledge could not be reached.',
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(navigations.urls()).toEqual([]);
  });

  test('loads setup when Try again reaches OpenKnowledge Cloud after an outage', async () => {
    api.fake = failingApi('SERVICE_UNAVAILABLE');
    renderSetup();
    await screen.findByTestId('setup-unavailable');
    const calls = signedIn();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('setup-unavailable')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'personal' } });
  });

  test('sets up a workspace, with no way back, when the list of your workspaces cannot be read', async () => {
    const calls = signedIn({
      workspacesList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).workspaces.list({}),
        );
      },
    });
    renderSetup();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('setup-unavailable')).toBeNull();
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({ body: { kind: 'personal' } });
  });

  test('sends a visitor to log-in when the list of their workspaces says the session ended', async () => {
    signedIn({
      workspacesList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
          ).workspaces.list({}),
        );
      },
    });
    visit('?start=team');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('next')).toBe('/setup?start=team');
  });

  test('keeps the choice a link asked for when the session ends while creating', async () => {
    signedIn({ create: createRefusal(401, 'UNAUTHORIZED') });
    visit('?start=team');
    renderSetup();
    await continueToDetails();
    await create();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('mode')).toBe('login');
    expect(target.searchParams.get('next')).toBe('/setup?start=team&step=details');
  });

  test('keeps the choice a link asked for when the session ends while joining', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    visit('?start=team');
    renderSetup();
    await joinFromList('Acme');
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(new URL(navigations.urls()[0] ?? '').searchParams.get('next')).toBe(
      '/setup?start=team&step=join-details',
    );
  });

  test('keeps a failure that is not about the team on screen when Personal is chosen instead', async () => {
    signedIn({ create: createRefusal(503, 'SERVICE_UNAVAILABLE') });
    renderSetup();
    await chooseTeam();
    await create();
    const message = 'OpenKnowledge is temporarily unavailable. Try again in a few minutes.';
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(message);

    await backToTypes();
    await userEvent.click(screen.getByRole('radio', { name: /^Personal/ }));
    await continueToDetails();

    expect(screen.getByTestId('setup-create-error').textContent).toBe(message);
  });

  test('keeps a create that may already have happened blocked when the workspace type changes', async () => {
    const calls = signedIn({
      create: async () => {
        throw await droppedConnection();
      },
    });
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    await screen.findByTestId('setup-check-workspaces');

    await backToTypes();
    await chooseTeam();

    expect(screen.getByTestId('setup-check-workspaces')).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('setup-details-form'));
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  test('does not create a workspace while a join is in flight, and creates once the join is answered', async () => {
    const held = Promise.withResolvers<void>();
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      invitationsList: refuseInvitations,
      join: async () => {
        await held.promise;
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    renderSetup();
    await screen.findByTestId('invitations-for-you-unavailable');
    await joinFromList('Acme');
    await waitFor(() =>
      expect(screen.getByTestId('setup-join').getAttribute('aria-busy')).toBe('true'),
    );
    history.back();
    await screen.findByRole('button', { name: 'Joining Acme' });

    await continueToDetails();
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('setup-details-form'));
    expect(calls.create).not.toHaveBeenCalled();

    held.resolve();
    await screen.findByTestId('join-workspace-error');
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  test('does not join a workspace while a shared file is opening, and joins once the file is answered', async () => {
    const held = Promise.withResolvers<void>();
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
      accept: async (input) => {
        await held.promise;
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'INVITATION_UNUSABLE', 'Document invitation cannot be accepted'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
    await screen.findByRole('button', { name: 'Opening Q4 roadmap' });

    const join = screen.getByRole('button', { name: 'Join Acme' });
    expect(join.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(join);
    expect(calls.join).not.toHaveBeenCalled();

    held.resolve();
    await screen.findByTestId('file-invitation-for-you-error');
    await waitFor(() => expect(join.getAttribute('aria-disabled')).toBe('false'));
    await joinFromList('Acme');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledTimes(1);
  });
});

describe('invite teammates step', () => {
  async function reachInvites(options: Parameters<typeof signedIn>[0] = {}) {
    const calls = signedIn(options);
    renderSetup();
    await chooseTeam();
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    return calls;
  }

  function invitationsField() {
    return screen.getByRole('textbox', { name: 'Invitations' });
  }

  async function enter(text: string) {
    await userEvent.fill(invitationsField(), text);
    await userEvent.click(screen.getByTestId('setup-invite-send'));
  }

  function chips() {
    return tagPillEntries(invitationsField());
  }

  function results() {
    return screen
      .getAllByTestId('setup-invite-result')
      .map((row) => [row.getAttribute('data-status'), row.textContent]);
  }

  test('skipping lands on Home with the new workspace shown', async () => {
    const calls = await reachInvites();
    await userEvent.click(screen.getByTestId('setup-invite-skip'));
    expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-team?arrival=created'));
    expect(calls.invite).not.toHaveBeenCalled();
  });

  test('invites each address as a member and reports each as sent', async () => {
    const emails = ['ana@acme.com', 'bo@acme.com', 'cy@acme.com'];
    const calls = await reachInvites({ invite: async () => invitation() });
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    const proceed = await screen.findByTestId('setup-invite-continue');
    expect(calls.invite.mock.calls.map(([input]) => input)).toEqual(
      emails.map((email) => ({
        workspaceId: 'w-team',
        kind: 'workspace',
        email,
        role: 'member',
        brains: [],
      })),
    );
    expect(results()).toEqual(emails.map((email) => ['sent', `${email}Invitation created.`]));
    await waitFor(() => expect(document.activeElement).toBe(proceed));
    await userEvent.click(proceed);
    expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-team?arrival=created'));
  });

  test('says when an invitation exists but its email did not send, and copies its link to share', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    await reachInvites({
      invite: async () => ({
        ...invitation(),
        invitationUrl: 'https://example.test/invitations/ana',
        emailDelivery: 'failed',
      }),
    });
    await enter('ana@acme.com');
    await screen.findByTestId('setup-invite-continue');
    const row = screen.getByTestId('setup-invite-result');
    expect(row.getAttribute('data-status')).toBe('not-emailed');
    expect(
      within(row).getByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Copy link for ana@acme.com' }));
    await waitFor(() =>
      expect(written).toHaveBeenCalledWith('https://example.test/invitations/ana'),
    );
  });

  test('says when it cannot confirm an invitation email sent because its delivery is a value this version does not know, and copies its link to share', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    await reachInvites({
      invite: async () => ({
        ...invitation(),
        invitationUrl: 'https://example.test/invitations/ana',
        emailDelivery: 'queued',
      }),
    });
    await enter('ana@acme.com');
    await screen.findByTestId('setup-invite-continue');
    expect(
      within(screen.getByTestId('setup-invite-result')).getByText(
        "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.",
      ),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Copy link for ana@acme.com' }));
    await waitFor(() =>
      expect(written).toHaveBeenCalledWith('https://example.test/invitations/ana'),
    );
  });

  test('a click stopped by a typo after an offline batch shows only the typo and keeps the unsent addresses to send', async () => {
    const lostConnection = () =>
      caught(
        realClient(async () => {
          throw new TypeError('Failed to fetch');
        }).workspaces.invitations.delete({ workspaceId: 'w', invitationId: 'i' }),
      );
    let sends = 0;
    await reachInvites({
      invite: async () => {
        sends += 1;
        if (sends === 1) return invitation();
        throw await lostConnection();
      },
    });
    const reading = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => reading.mockRestore());
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    await screen.findByTestId('setup-invite-offline');
    expect(results()).toEqual([['sent', 'ana@acme.comInvitation created.']]);
    expect(chips()).toEqual(['bo@acme.com', 'cy@acme.com']);

    await enter('not-an-email');

    expect((await screen.findByTestId('setup-invite-problems')).textContent).toBe(
      'not-an-email is not a valid email address.',
    );
    expect(screen.queryByTestId('setup-invite-offline')).toBeNull();
    expect(chips()).toEqual(['bo@acme.com', 'cy@acme.com', 'not-an-email']);
    expect(screen.queryByTestId('setup-invite-continue')).toBeNull();
    expect(sends).toBe(2);
  });

  test('asks for an address when sending with none, then sends one added after it with Enter', async () => {
    const calls = await reachInvites();
    await enter(' ,\n ');
    expect((await screen.findByTestId('setup-invite-problems')).textContent).toBe(
      'Enter at least one email address, or skip for now.',
    );
    expect(calls.invite).not.toHaveBeenCalled();

    await waitFor(() => expect(document.activeElement).toBe(invitationsField()));
    await userEvent.keyboard('ana@acme.com,');
    expect(chips()).toEqual(['ana@acme.com']);
    expect(screen.queryByTestId('setup-invite-problems')).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual(['ana@acme.com']);
    await screen.findByTestId('setup-invite-continue');
  });

  test('Escape keeps the pasted addresses', async () => {
    await reachInvites();
    const field = invitationsField();
    await userEvent.click(field);
    act(() => {
      pasteText(field, 'ana@acme.com, bo@acme.com');
    });
    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.com']);

    await userEvent.keyboard('{Escape}');

    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.com']);
  });

  test('names invalid and own addresses, keeps one chip per address and sends nothing until they are fixed', async () => {
    const calls = await reachInvites();
    await enter('ana@acme.com, not-an-email, Sarah@Inkeep.test, ANA@acme.com, ana@acme.com');
    const problems = await screen.findByTestId('setup-invite-problems');
    expect(
      within(problems)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'not-an-email is not a valid email address.',
      'Sarah@Inkeep.test is your own email address.',
    ]);
    expect(chips()).toEqual(['ana@acme.com', 'not-an-email', 'Sarah@Inkeep.test']);
    expect(flaggedTagPillEntries(invitationsField())).toEqual([
      'not-an-email',
      'Sarah@Inkeep.test',
    ]);
    expect(invitationsField().getAttribute('aria-invalid')).toBe('true');
    expect(calls.invite).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Remove not-an-email' }));
    expect(
      within(screen.getByTestId('setup-invite-problems'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Sarah@Inkeep.test is your own email address.']);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Sarah@Inkeep.test' }));
    expect(screen.queryByTestId('setup-invite-problems')).toBeNull();
    expect(invitationsField().getAttribute('aria-invalid')).toBeNull();

    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual(['ana@acme.com']);
  });

  test('moves focus to the step heading after the team workspace is created', async () => {
    await reachInvites();
    const heading = screen.getByRole('heading', { name: 'Invite teammates' });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  test('reports each send limit, then resends only the failed addresses', async () => {
    const retryAt = '2026-10-13T18:30:00.000Z';
    const time = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(retryAt));
    const addressLimit = await inviteError(409, 'INVITATION_LIMIT', {
      limit: 'email',
      maximum: 10,
      retryAt,
    });
    const inviterLimit = await inviteError(409, 'INVITATION_LIMIT', {
      limit: 'inviter',
      maximum: 100,
      retryAt,
    });
    let limited = true;
    const calls = await reachInvites({
      invite: async (input) => {
        if (limited && input.email === 'cy@acme.com') throw addressLimit;
        if (limited && input.email === 'di@acme.com') throw inviterLimit;
        return invitation();
      },
    });
    await enter('ana@acme.com, cy@acme.com, di@acme.com, ed@acme.com');
    await waitFor(() => expect(results()).toHaveLength(4));
    const inviterMessage = `Not sent: you reached your limit of 100 invitations in 24 hours. Try again after ${time}.`;
    expect(results()).toEqual([
      ['sent', 'ana@acme.comInvitation created.'],
      [
        'limit',
        `cy@acme.comNot sent: this address reached its limit of 10 invitations from this workspace in 24 hours. Try again after ${time}.`,
      ],
      ['limit', `di@acme.com${inviterMessage}`],
      ['limit', `ed@acme.com${inviterMessage}`],
    ]);
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual([
      'ana@acme.com',
      'cy@acme.com',
      'di@acme.com',
    ]);
    expect(chips()).toEqual(['cy@acme.com', 'di@acme.com', 'ed@acme.com']);

    limited = false;
    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(results().map(([status]) => status)).toEqual(['sent', 'sent', 'sent', 'sent']);
  });

  test('when an Enter send leaves addresses to send again, focus comes back to the field', async () => {
    const limited = await inviteError(409, 'INVITATION_LIMIT', {
      limit: 'email',
      maximum: 10,
      retryAt: '2026-10-13T18:30:00.000Z',
    });
    await reachInvites({
      invite: async () => {
        throw limited;
      },
    });
    const field = invitationsField();
    await userEvent.click(field);

    await userEvent.keyboard('ana@acme.com{Enter}{Enter}');

    await waitFor(() => expect(results()).toHaveLength(1));
    expect(chips()).toEqual(['ana@acme.com']);
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  test('names the failed invitation for a settling workspace, and does not offer to resend an unconfirmed invite', async () => {
    const settling = await inviteError(409, 'CONCURRENT_OPERATION');
    const lost = await droppedConnection();
    await reachInvites({
      invite: async (input) => {
        throw input.email === 'ana@acme.com' ? settling : lost;
      },
    });
    await enter('ana@acme.com, bo@acme.com');
    await waitFor(() => expect(results()).toHaveLength(2));
    expect(results()).toEqual([
      ['busy', "ana@acme.comCouldn't send the invitation to ana@acme.com. Try again."],
      [
        'unconfirmed',
        'bo@acme.comNot confirmed: check Members in your workspace settings before you invite this address again.',
      ],
    ]);
    expect(chips()).toEqual(['ana@acme.com']);
    expect(screen.getByTestId('setup-invite-skip').textContent).toBe('Continue');
  });

  test('stops and signs in again when the session ends partway through', async () => {
    const ended = await inviteError(401, 'UNAUTHORIZED');
    const calls = await reachInvites({
      invite: async (input) => {
        if (input.email === 'bo@acme.com') throw ended;
        return invitation();
      },
    });
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/welcome?mode=login&next=%2Fsetup%3Fstep%3Ddetails'),
      ),
    );
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual([
      'ana@acme.com',
      'bo@acme.com',
    ]);
  });

  test('sends invitations while the browser reports offline when OpenKnowledge Cloud answers', async () => {
    const calls = await reachInvites();
    goOffline();
    await enter('ana@acme.com');
    await screen.findByTestId('setup-invite-continue');
    expect(results()).toEqual([['sent', 'ana@acme.comInvitation created.']]);
    expect(calls.invite).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('setup-invite-offline')).toBeNull();
  });

  test('keeps every address to send again when the first invitation does not reach OpenKnowledge Cloud while offline', async () => {
    let reachable = false;
    const calls = await reachInvites({
      invite: async () => {
        if (!reachable) throw await droppedConnection();
        return invitation();
      },
    });
    goOffline();
    await enter('ana@acme.com, bo@acme.com');
    expect((await screen.findByTestId('setup-invite-offline')).textContent).toBe(OFFLINE_MESSAGE);
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual(['ana@acme.com']);
    expect(screen.queryAllByTestId('setup-invite-result')).toEqual([]);
    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.com']);
    expect(screen.getByTestId('setup-invite-skip').textContent).toBe('Skip for now');

    reachable = true;
    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(results().map(([status]) => status)).toEqual(['sent', 'sent']);
    expect(screen.queryByTestId('setup-invite-offline')).toBeNull();
  });

  test('keeps the unsent addresses when invitations stop reaching OpenKnowledge Cloud partway through while offline', async () => {
    let dropped = true;
    const calls = await reachInvites({
      invite: async (input) => {
        if (dropped && input.email !== 'ana@acme.com') throw await droppedConnection();
        return invitation();
      },
    });
    goOffline();
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    expect((await screen.findByTestId('setup-invite-offline')).textContent).toBe(OFFLINE_MESSAGE);
    expect(results()).toEqual([['sent', 'ana@acme.comInvitation created.']]);
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual([
      'ana@acme.com',
      'bo@acme.com',
    ]);
    expect(chips()).toEqual(['bo@acme.com', 'cy@acme.com']);
    expect(screen.queryByTestId('setup-invite-continue')).toBeNull();

    dropped = false;
    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(results().map(([status]) => status)).toEqual(['sent', 'sent', 'sent']);
    expect(screen.queryByTestId('setup-invite-offline')).toBeNull();
  });
});
