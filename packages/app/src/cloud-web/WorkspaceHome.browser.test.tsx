import {
  type BrainServer,
  brainCapabilities,
  classifyPublicApiError,
} from '@inkeep/openknowledge-core/public-api';
import { notifyManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import {
  cleanupCloudWeb,
  renderCloudWebAt,
  type UnroutedAnswer,
} from './cloud-web-shell.test-helper';
import { findOpenedBrain } from './opened-brain.test-helper';
import { sidebarBrainRow, sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import { shellQueries } from './shell-data';
import { SETTING_UP_POLL_AFTER_FAILURE_MS, SETTING_UP_POLL_MS } from './workspace-home-state';

async function showAtDesktopWidth(): Promise<void> {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
}

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const ROADMAP_BRAIN_ID = 'b000001f-0000-4000-8000-000000000000';
const BETA = { workspaceId: 'ws_beta', name: 'Beta', alias: 'beta' };

const TWO_WORKSPACES_WITH_BRAINS: SettingsApiOptions = {
  workspaces: [ACME, BETA],
  brains: [
    {
      brainId: 'b0000019-0000-4000-8000-000000000000',
      workspaceId: ACME.workspaceId,
      name: 'Handbook',
      alias: 'handbook',
      role: 'editor',
    },
    {
      brainId: 'b0000024-0000-4000-8000-000000000000',
      workspaceId: BETA.workspaceId,
      name: 'Wiki',
      alias: 'wiki',
      role: 'editor',
    },
  ],
};

const TWO_EMPTY_WORKSPACES: SettingsApiOptions = { workspaces: [ACME, BETA], brains: [] };

afterEach(cleanupCloudWeb);

function home() {
  return within(screen.getByRole('main'));
}

function homeStatusSaying(text: string): HTMLElement {
  const saying = home()
    .getAllByRole('status')
    .filter((region) => region.textContent === text);
  const [shown] = saying;
  if (shown === undefined || saying.length > 1)
    throw new Error(
      `expected one status region on the Home saying "${text}", found ${saying.length}`,
    );
  return shown;
}

function findHomeAction(name: string | RegExp) {
  return waitFor(() => home().getByRole('button', { name }));
}

function homeHeading() {
  return screen.getByRole('heading', { level: 1, hidden: true });
}

async function openAcmeHomeAfterBeta(options: SettingsApiOptions, unrouted?: UnroutedAnswer) {
  const shell = renderCloudWebAt('/beta', options, unrouted);
  await shell.shownAt('/beta');
  await findHomeAction(/New brain/);
  act(() => shell.router.history.push('/acme'));
  await shell.shownAt('/acme');
  await findHomeAction(/New brain/);
  return shell;
}

function recordHeadingFocus() {
  const insideInert: boolean[] = [];
  const onFocusIn = (event: FocusEvent) => {
    if (event.target instanceof HTMLHeadingElement && event.target.tagName === 'H1')
      insideInert.push(event.target.closest('[inert]') !== null);
  };
  document.addEventListener('focusin', onFocusIn, true);
  return {
    insideInert,
    stop: () => document.removeEventListener('focusin', onFocusIn, true),
  };
}

function afterPendingFocusRestores() {
  return act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe('a dialog opened on one workspace Home', () => {
  test.each([
    { action: 'New file', dialog: 'New file' },
    { action: 'New brain', dialog: 'Create new brain' },
    { action: 'Invite people', dialog: 'Invite people to Acme' },
  ])(
    '$dialog is not open after Back shows another workspace Home, nor after Forward returns',
    async ({ action, dialog }) => {
      const { router, shownAt } = await openAcmeHomeAfterBeta(TWO_WORKSPACES_WITH_BRAINS);
      await userEvent.click(await findHomeAction(action));
      await screen.findByRole('dialog', { name: dialog });

      act(() => router.history.back());
      await shownAt('/beta');
      expect(screen.queryByRole('dialog')).toBeNull();

      act(() => router.history.forward());
      await shownAt('/acme');
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  test('New brain on an empty workspace Home is not open after Back shows another empty workspace Home', async () => {
    const { router, shownAt } = await openAcmeHomeAfterBeta(TWO_EMPTY_WORKSPACES, (url) => {
      if (url.pathname === `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
        return Promise.resolve(Response.json({ alias: 'roadmap' }));
      return undefined;
    });
    await userEvent.click(await findHomeAction(/New brain/));
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');

    act(() => router.history.back());
    await shownAt('/beta');

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a brain creation still under way when Back leaves its Home is cancelled and does not open the brain', async () => {
    let createSignal: AbortSignal | null = null;
    let answerCreate = () => {};
    const statusReads: string[] = [];
    const { router, shownAt } = await openAcmeHomeAfterBeta(
      TWO_WORKSPACES_WITH_BRAINS,
      (url, init) => {
        if (url.pathname === `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
          return Promise.resolve(Response.json({ alias: 'roadmap' }));
        if (
          init.method === 'POST' &&
          url.pathname === `/v1/workspaces/${ACME.workspaceId}/brains`
        ) {
          createSignal = init.signal ?? null;
          return new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
            answerCreate = () =>
              resolve(
                Response.json(
                  { kind: 'cloud', id: ROADMAP_BRAIN_ID, status: 'pending' },
                  { status: 201 },
                ),
              );
          });
        }
        if (url.pathname === `/v1/brains/${ROADMAP_BRAIN_ID}`) {
          statusReads.push(url.pathname);
          return Promise.resolve(
            Response.json({ kind: 'cloud', id: ROADMAP_BRAIN_ID, status: 'ready' }),
          );
        }
        return undefined;
      },
    );
    await userEvent.click(await findHomeAction('New brain'));
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), 'Roadmap');
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain('/acme/roadmap'),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    await waitFor(() => expect(createSignal).not.toBeNull());

    act(() => router.history.back());
    await shownAt('/beta');
    await act(async () => answerCreate());
    await waitFor(() =>
      expect(createSignal?.aborted === true || router.state.location.pathname !== '/beta').toBe(
        true,
      ),
    );

    expect(router.state.location.pathname).toBe('/beta');
    expect(statusReads).toEqual([]);
  });
});

describe('focus after Back or Forward between workspace Homes', () => {
  test('moves to the page heading of the Home shown', async () => {
    const { router, shownAt } = await openAcmeHomeAfterBeta(TWO_WORKSPACES_WITH_BRAINS);
    act(() => home().getByRole('button', { name: 'New file' }).focus());
    const headingFocus = recordHeadingFocus();

    act(() => router.history.back());
    await shownAt('/beta');
    await waitFor(() => expect(document.activeElement).toBe(homeHeading()));
    headingFocus.stop();
    expect(headingFocus.insideInert).toEqual([false]);

    act(() => home().getByRole('button', { name: 'New file' }).focus());
    act(() => router.history.forward());
    await shownAt('/acme');
    await waitFor(() => expect(document.activeElement).toBe(homeHeading()));
  });

  test.each([
    { action: 'Invite people', dialog: 'Invite people to Acme', focused: 'Add people by email' },
    { action: 'New brain', dialog: 'Create new brain', focused: 'Brain name' },
  ])(
    'moves to the page heading of the Home shown when Back closes $dialog while it holds focus',
    async ({ action, dialog, focused }) => {
      const { router, shownAt } = await openAcmeHomeAfterBeta(TWO_WORKSPACES_WITH_BRAINS);
      await userEvent.click(await findHomeAction(action));
      const open = await screen.findByRole('dialog', { name: dialog });
      await waitFor(() =>
        expect(document.activeElement).toBe(within(open).getByRole('textbox', { name: focused })),
      );

      act(() => router.history.back());
      await shownAt('/beta');
      await waitFor(() => expect(document.activeElement).toBe(homeHeading()));
      await afterPendingFocusRestores();

      expect(document.activeElement).toBe(homeHeading());
    },
  );
});

describe('focus after choosing another workspace in the switcher', () => {
  test('stays on the switcher when the other workspace opens on its Home', async () => {
    await showAtDesktopWidth();
    const { shownAt } = renderCloudWebAt('/acme', TWO_WORKSPACES_WITH_BRAINS);
    await shownAt('/acme');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: /Beta/ }));

    await shownAt('/beta');
    const switcher = await screen.findByRole('button', {
      name: 'Workspace: Beta. Switch workspace',
    });
    await findHomeAction('Invite people');
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Switch workspace' })).toBeNull(),
    );
    await afterPendingFocusRestores();

    expect(document.activeElement).toBe(switcher);
  });
});

function titleRow(title: HTMLElement) {
  const titleSpan = title.parentElement;
  const row = titleSpan?.parentElement;
  if (!(row instanceof HTMLElement) || row.closest('li') !== title.closest('li'))
    throw new Error('the card has no title row');
  expect(row.firstElementChild).toBe(titleSpan);
  return row;
}

describe('brain cards on a workspace Home', () => {
  test('lead with the name rather than an icon, and mark a shared brain Shared after its name', async () => {
    const { shownAt } = renderCloudWebAt('/acme', {
      workspaces: [ACME],
      brains: [
        {
          brainId: 'b0000019-0000-4000-8000-000000000000',
          workspaceId: ACME.workspaceId,
          name: 'Handbook',
          alias: 'handbook',
          audience: 'team',
        },
        {
          brainId: 'b000001a-0000-4000-8000-000000000000',
          workspaceId: ACME.workspaceId,
          name: 'Hiring',
          alias: 'hiring',
          audience: 'restricted',
        },
      ],
    });
    await shownAt('/acme');

    const shared = await waitFor(() => home().getByRole('link', { name: 'Handbook' }));
    const sharedRow = titleRow(shared);
    const sharedIcon = within(sharedRow).getByRole('img', { name: 'Shared' });
    expect(sharedIcon.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      shared.getBoundingClientRect().right,
    );
    expect(sharedRow.querySelectorAll('svg')).toHaveLength(1);

    const restrictedRow = titleRow(home().getByRole('link', { name: 'Hiring' }));
    expect(restrictedRow.querySelector('svg')).toBeNull();
  });

  test("show a brain's description under its name", async () => {
    const { shownAt } = renderCloudWebAt('/acme', {
      workspaces: [ACME],
      brains: [
        {
          brainId: 'b0000019-0000-4000-8000-000000000000',
          workspaceId: ACME.workspaceId,
          name: 'Handbook',
          alias: 'handbook',
          description: 'Runbooks and on-call notes for the payments service',
        },
      ],
    });
    await shownAt('/acme');

    const described = await waitFor(() => home().getByRole('link', { name: 'Handbook' }));
    const describedCard = described.closest('li');
    assert(describedCard !== null);
    expect(
      within(describedCard).getByText('Runbooks and on-call notes for the payments service'),
    ).toBeVisible();
  });
});

const LIST_READ_AGAIN_WITHIN_MS = 6_000;

const BRAIN_SERVER: BrainServer = {
  serverInstanceId: 'server-instance',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: true,
    comments: true,
    search: true,
    uploads: true,
    trash: true,
    deleteUndo: true,
    linkGraph: true,
    agentThreads: false,
    skillMoves: false,
  },
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: null,
  editorOpenByteLimit: null,
};

const ACME_EMPTY: SettingsApiOptions = {
  workspaces: [ACME, BETA],
  brains: [
    {
      brainId: 'b0000024-0000-4000-8000-000000000000',
      workspaceId: BETA.workspaceId,
      name: 'Wiki',
      alias: 'wiki',
    },
  ],
};

interface NewBrain {
  readonly brainId: string;
  readonly name: string;
  readonly alias: string;
}

function newBrain(name: string): NewBrain {
  const alias = name.toLowerCase().replaceAll(' ', '-');
  return { brainId: crypto.randomUUID(), name, alias };
}

interface SentCreation {
  readonly alias: unknown;
  readonly idempotencyKey: unknown;
}

function pendingBrain(brain: NewBrain) {
  return {
    kind: 'cloud' as const,
    id: brain.brainId,
    audience: 'team' as const,
    workspaceId: ACME.workspaceId,
    name: brain.name,
    alias: brain.alias,
    description: '',
    status: 'pending' as const,
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:00:00.000Z',
    ...brainCapabilities({ kind: 'setting_up' }),
    lastOpenedAt: null,
    owners: [],
  };
}

function failedBrain(brain: NewBrain) {
  return {
    ...pendingBrain(brain),
    alias: brain.brainId,
    status: 'failed' as const,
    updatedAt: '2026-12-05T10:10:00.000Z',
    ...brainCapabilities({ kind: 'creation_failed' }),
  };
}

function creationServer(brain: NewBrain) {
  const creations: SentCreation[] = [];
  let fake: SettingsApiFake | null = null;
  const answer: UnroutedAnswer = (url, init) => {
    if (url.pathname === `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
      return Promise.resolve(Response.json({ alias: brain.alias }));
    if (init.method === 'POST' && url.pathname === `/v1/workspaces/${ACME.workspaceId}/brains`) {
      const { alias, idempotencyKey } = JSON.parse(String(init.body));
      creations.push({ alias, idempotencyKey });
      if (fake !== null) {
        fake.failedCreations.delete(brain.brainId);
        listBrain(fake, brain, 'pending');
      }
      return Promise.resolve(Response.json(pendingBrain(brain), { status: 201 }));
    }
    if (url.pathname.endsWith(`/v1/brains/${brain.brainId}/server`))
      return Promise.resolve(Response.json(BRAIN_SERVER));
    return undefined;
  };
  const settle = (status: 'succeeded' | 'failed') => {
    if (status === 'failed') fake?.failedCreations.set(brain.brainId, failedBrain(brain));
  };
  const listedWhenCreated = (shellFake: SettingsApiFake) => {
    fake = shellFake;
  };
  return { answer, settle, listedWhenCreated, creations };
}

type CreationServer = ReturnType<typeof creationServer>;

function renderHomeCreating(brain: NewBrain, options: SettingsApiOptions = ACME_EMPTY) {
  const server = creationServer(brain);
  const shell = renderCloudWebAt('/acme', options, server.answer);
  server.listedWhenCreated(shell.fake);
  return { ...shell, server };
}

function listBrain(fake: SettingsApiFake, brain: NewBrain, status: 'pending' | 'ready') {
  const [template] = fake.brains.values();
  if (template === undefined) throw new Error('seed one brain for the listed brain to copy');
  fake.brains.set(brain.brainId, {
    ...template,
    brain: {
      ...template.brain,
      id: brain.brainId,
      name: brain.name,
      alias: brain.alias,
      workspaceId: ACME.workspaceId,
      status,
    },
  });
}

function refuseToStorePendingBrains() {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.endsWith(':pending-brains-v1')) throw new DOMException('full', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

function finishBrain(fake: SettingsApiFake, brain: NewBrain, server: CreationServer) {
  listBrain(fake, brain, 'ready');
  act(() => server.settle('succeeded'));
}

async function submitBrain(brain: NewBrain) {
  const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
  await userEvent.type(within(dialog).getByRole('textbox', { name: 'Brain name' }), brain.name);
  await waitFor(() =>
    expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
      `/acme/${brain.alias}`,
    ),
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
  return dialog;
}

async function arriveInNewBrain(
  router: { readonly state: { readonly location: { readonly pathname: string } } },
  dialog: HTMLElement,
  brain: NewBrain,
) {
  await waitFor(() => expect(router.state.location.pathname).toBe(`/acme/${brain.alias}/`));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  await waitFor(() =>
    expect(screen.getByTestId('sync-status-dot').getAttribute('aria-label')).toBe(
      'Setting up this brain',
    ),
  );
}

function switchStatus(): string {
  return document.querySelector('[data-slot="shell-switch-status"]')?.textContent ?? '';
}

function sidebarText(text: string) {
  return screen.queryAllByText(text).filter((element) => element.closest('main') === null);
}

async function failAcmeBrainListRefresh(fake: SettingsApiFake) {
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId);
  const restoreList = fake.failEvery('brains.list', { status: 503 });
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey, exact: true });
    await new Promise<void>((resolve) => notifyManager.schedule(resolve));
  });
  const read = queryClient.getQueryState(queryKey);
  expect(read).toMatchObject({
    status: 'error',
    fetchStatus: 'idle',
  });
  expect(classifyPublicApiError(read?.error).status).toBe(503);
  return restoreList;
}

test('reports a failed refresh on Home and in the sidebar after an empty brain list', async () => {
  await showAtDesktopWidth();
  const brain = newBrain('Field Guide');
  const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY);
  await shownAt('/acme');

  const homePanel = page.getByRole('main');
  const sidebar = page.getByRole('navigation', { name: 'Workspace' });
  const homeEmpty = homePanel.getByText('Start a new brain from scratch.');
  const sidebarEmpty = sidebar.getByText('No brains yet.');
  await expect.element(homeEmpty).toBeVisible();
  await expect.element(sidebarEmpty).toBeVisible();

  listBrain(fake, brain, 'ready');
  const restoreList = await failAcmeBrainListRefresh(fake);

  const homeRetry = homePanel.getByRole('button', { name: 'Try again' });
  const sidebarRetry = sidebar.getByRole('button', { name: 'Try again' });
  await expect
    .poll(() => ({
      home: {
        empty: homeEmpty.query() !== null,
        alert: homePanel.getByRole('alert').query()?.textContent ?? null,
        retry: homeRetry.query() !== null,
      },
      sidebar: {
        empty: sidebarEmpty.query() !== null,
        alert: sidebar.getByRole('alert').query()?.textContent ?? null,
        retry: sidebarRetry.query() !== null,
      },
    }))
    .toEqual({
      home: { empty: false, alert: "Brains couldn't be loaded.", retry: true },
      sidebar: { empty: false, alert: "Brains couldn't be loaded.", retry: true },
    });

  await expect.element(sidebarRetry).toBeEnabled();
  restoreList();
  await homeRetry.click();
  await expect.element(homePanel.getByRole('link', { name: brain.name })).toBeVisible();
  await expect.element(sidebarBrainRowLocator(brain.name)).toBeVisible();
});

test('keeps the last listed brain on Home and in the sidebar after a failed refresh', async () => {
  await showAtDesktopWidth();
  const { fake, shownAt } = renderCloudWebAt('/acme', TWO_WORKSPACES_WITH_BRAINS);
  await shownAt('/acme');

  const card = page.getByRole('main').getByRole('link', { name: 'Handbook' });
  const row = sidebarBrainRowLocator('Handbook');
  await expect.element(card).toBeVisible();
  await expect.element(row).toBeVisible();

  await failAcmeBrainListRefresh(fake);

  await expect.element(card).toBeVisible();
  await expect.element(row).toBeVisible();
});

test('keeps an open Invite people dialog and its addresses when a refresh of an empty brain list fails', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY);
  await shownAt('/acme');
  await userEvent.click(await findHomeAction(/^Invite people/));
  const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
  await userEvent.type(
    within(dialog).getByRole('textbox', { name: 'Add people by email' }),
    'lin@example.com',
  );

  await failAcmeBrainListRefresh(fake);
  const homeBehindDialog = within(screen.getByRole('main', { hidden: true }));
  await waitFor(() =>
    expect(homeBehindDialog.getByText("Brains couldn't be loaded.")).toBeTruthy(),
  );
  expect(homeBehindDialog.queryByText('Start a new brain from scratch.')).toBeNull();

  const stillOpen = screen.getByRole('dialog', { name: 'Invite people to Acme' });
  expect(within(stillOpen).getByRole('textbox', { name: 'Add people by email' })).toHaveProperty(
    'value',
    'lin@example.com',
  );
});

test('dismissing Invite people after a refresh of an empty brain list fails moves focus to the Home heading', async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY);
  await shownAt('/acme');
  const card = await findHomeAction(/^Invite people/);
  await userEvent.click(card);
  const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });

  await failAcmeBrainListRefresh(fake);
  const homeBehindDialog = within(screen.getByRole('main', { hidden: true }));
  await waitFor(() =>
    expect(homeBehindDialog.getByText("Brains couldn't be loaded.")).toBeTruthy(),
  );
  expect(card.isConnected).toBe(false);

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  await afterPendingFocusRestores();

  expect(document.activeElement).toBe(homeHeading());
});

describe('focus when an empty brain list that failed to refresh lists a brain again', () => {
  test.each([
    {
      focus: 'stays on the control the member moved it to',
      moveFocus: () => screen.getByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
      expected: () => screen.getByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
    },
    {
      focus: 'moves to the Home heading when it was left on the page',
      moveFocus: () => null,
      expected: () => homeHeading(),
    },
  ])('$focus', async ({ moveFocus, expected }) => {
    await showAtDesktopWidth();
    const brain = newBrain('Field Guide');
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY);
    await shownAt('/acme');
    const newBrainCard = await findHomeAction(/^New brain/);
    act(() => newBrainCard.focus());
    expect(document.activeElement).toBe(newBrainCard);

    listBrain(fake, brain, 'ready');
    const restoreList = await failAcmeBrainListRefresh(fake);
    await waitFor(() => expect(home().getByText("Brains couldn't be loaded.")).toBeTruthy());
    expect(document.activeElement).toBe(document.body);
    const moved = moveFocus();
    if (moved !== null) act(() => moved.focus());

    restoreList();
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: shellQueries(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId).queryKey,
        exact: true,
      }),
    );
    await expect
      .element(page.getByRole('main').getByRole('link', { name: brain.name }))
      .toBeVisible();
    await afterPendingFocusRestores();

    expect(document.activeElement).toBe(expected());
  });
});

const EMPTY_WORKSPACE_TEXT = ['No brains yet.', 'Start a new brain from scratch.'];

function recordShownText() {
  const texts: string[] = [];
  const collect = (records: readonly MutationRecord[]) => {
    for (const record of records) {
      if (record.type === 'characterData') texts.push(record.target.textContent ?? '');
      for (const node of record.addedNodes) texts.push(node.textContent ?? '');
    }
  };
  const observer = new MutationObserver(collect);
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return {
    texts,
    stop: () => {
      collect(observer.takeRecords());
      observer.disconnect();
    },
  };
}

function showingEmptyWorkspace(texts: readonly string[]) {
  return texts.filter((text) => EMPTY_WORKSPACE_TEXT.some((empty) => text.includes(empty)));
}

function brainListSettled() {
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId);
  const settled = () => queryClient.isFetching({ queryKey, exact: true }) === 0;
  return act(
    () =>
      new Promise<void>((resolve, reject) => {
        if (settled()) {
          resolve();
          return;
        }
        const stop = queryClient.getQueryCache().subscribe(() => {
          if (!settled()) return;
          clearTimeout(limit);
          stop();
          resolve();
        });
        const limit = setTimeout(() => {
          stop();
          reject(new Error('The brain list read did not settle'));
        }, LIST_READ_AGAIN_WITHIN_MS);
      }),
  );
}

function brainListReads(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'brains.list').length;
}

function reopenBrain(fake: SettingsApiFake, brain: NewBrain) {
  listBrain(fake, brain, 'ready');
  const state = fake.brains.get(brain.brainId);
  if (state === undefined) throw new Error('the reopening brain was not listed');
  fake.brains.set(brain.brainId, { ...state, brain: { ...state.brain, status: 'reopening' } });
}

function finishReopening(fake: SettingsApiFake) {
  for (const [brainId, state] of fake.brains) {
    if (state.brain.status !== 'reopening') continue;
    fake.brains.set(brainId, { ...state, brain: { ...state.brain, status: 'ready' } });
  }
}

const SUPPORT_LINE = "If everything isn't back soon, contact support@openknowledge.com.";

function supportLines(container: HTMLElement) {
  return within(container).queryAllByText(
    (_, element) =>
      element?.textContent === SUPPORT_LINE &&
      ![...element.children].some((child) => child.textContent === SUPPORT_LINE),
  );
}

function spyOnReportedErrors() {
  const reported = vi.spyOn(window, 'reportError').mockImplementation(() => undefined);
  onTestFinished(() => reported.mockRestore());
  return reported;
}

describe('a workspace whose brains are reopening after the account came back', () => {
  test('says the brains are being restored on the Home and in the sidebar, then lists them once they reopen without showing an empty workspace in between', async () => {
    const notes = newBrain('Notes');
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY, undefined, (seeded) =>
      reopenBrain(seeded, notes),
    );
    await shownAt('/acme');

    await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    expect(sidebarText('Restoring brains')).toHaveLength(1);
    expect(home().queryByRole('button', { name: /New brain/ })).toBeNull();
    expect(home().queryByRole('link', { name: notes.name })).toBeNull();
    expect(sidebarText('No brains yet.')).toEqual([]);
    const shown = recordShownText();

    finishReopening(fake);

    await waitFor(() => expect(home().getByRole('link', { name: notes.name })).toBeTruthy(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    await waitFor(() => expect(sidebarBrainRow(notes.name)).toBeTruthy());
    shown.stop();
    expect(shown.texts.some((text) => text.includes(notes.name))).toBe(true);
    expect(showingEmptyWorkspace(shown.texts)).toEqual([]);
    expect(screen.queryAllByText('Restoring brains')).toEqual([]);
  });

  test('announces that the brains are being restored from a status region that is on the Home before its text', async () => {
    const insertedWith = new Map<Element, string>();
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const status of [node, ...node.querySelectorAll('[role="status"]')])
            if (status.getAttribute('role') === 'status' && !insertedWith.has(status))
              insertedWith.set(status, status.textContent ?? '');
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    const events = recordLiveRegions();
    const { shownAt } = renderCloudWebAt('/acme', ACME_EMPTY, undefined, (seeded) =>
      reopenBrain(seeded, newBrain('Notes')),
    );
    await shownAt('/acme');

    const status = await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });

    expect(insertedWith.get(status)).toBe('');
    expect(arrivalOf(events(), status, 'Restoring brains')).toBe(AFTER_EMPTY_FRAME);
  });

  test('says who to contact on the Home as soon as the brains are being restored, from a polite live region that was empty for a frame, reports no error, and drops the line once they reopen', async () => {
    const reported = spyOnReportedErrors();
    const events = recordLiveRegions();
    const notes = newBrain('Notes');
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY, undefined, (seeded) =>
      reopenBrain(seeded, notes),
    );
    await shownAt('/acme');

    await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    const [line] = await waitFor(() => {
      const lines = supportLines(screen.getByRole('main'));
      expect(lines).toHaveLength(1);
      return lines;
    });
    const region = line?.closest('[aria-live="polite"]');
    if (!(region instanceof HTMLElement)) throw new Error('the support line is in no live region');
    expect(arrivalOf(events(), region, SUPPORT_LINE)).toBe(AFTER_EMPTY_FRAME);
    expect(
      home().getByRole('link', { name: 'support@openknowledge.com' }).getAttribute('href'),
    ).toBe('mailto:support@openknowledge.com');

    finishReopening(fake);
    await waitFor(() => expect(home().getByRole('link', { name: notes.name })).toBeTruthy(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    expect(supportLines(document.body)).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  test('keeps saying the brains are being restored, not that there are none, while the brain list cannot be read, and lists them on its own once it can', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const notes = newBrain('Notes');
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY, undefined, (seeded) =>
      reopenBrain(seeded, notes),
    );
    await shownAt('/acme');
    await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    await brainListSettled();
    const shown = recordShownText();

    const recover = fake.failEvery('brains.list', { status: 500 });
    finishReopening(fake);
    const failing = brainListReads(fake);
    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS));
    await waitFor(() => expect(brainListReads(fake)).toBeGreaterThan(failing), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    await brainListSettled();
    expect(homeStatusSaying('Restoring brains')).toBeTruthy();
    expect(sidebarText('Restoring brains')).toHaveLength(1);
    recover();
    const afterFailure = brainListReads(fake);

    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_AFTER_FAILURE_MS - 1));
    expect(brainListReads(fake)).toBe(afterFailure);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await waitFor(
      () => {
        expect(home().getByRole('link', { name: notes.name })).toBeTruthy();
        expect(screen.queryAllByText('Restoring brains')).toEqual([]);
      },
      { timeout: LIST_READ_AGAIN_WITHIN_MS },
    );
    shown.stop();
    expect(showingEmptyWorkspace(shown.texts)).toEqual([]);
  });

  test('does not read the brain list again on its own after a first read that could not be made, and reads it when Try again is pressed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let recover = () => {};
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY, undefined, (seeded) => {
      reopenBrain(seeded, newBrain('Notes'));
      recover = seeded.failEvery('brains.list', { status: 500 });
    });
    await shownAt('/acme');
    await waitFor(() => expect(home().getByText("Brains couldn't be loaded.")).toBeTruthy(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    await brainListSettled();
    recover();
    const failed = brainListReads(fake);

    await act(() => vi.advanceTimersByTimeAsync(3 * SETTING_UP_POLL_AFTER_FAILURE_MS));
    await brainListSettled();
    expect(brainListReads(fake)).toBe(failed);
    expect(home().getByText("Brains couldn't be loaded.")).toBeTruthy();

    await userEvent.click(home().getByRole('button', { name: 'Try again' }));
    await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
  });

  test("reads the brain list once per poll when Home opens between two reads by the sidebar's brain list, both saying the brains are being restored", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { fake } = renderCloudWebAt('/acme/~/nope', ACME_EMPTY, undefined, (seeded) =>
      reopenBrain(seeded, newBrain('Notes')),
    );
    await screen.findByRole('heading', { name: 'Page not found' });
    const sidebarRestoring = await screen.findByText(
      'Restoring brains',
      {},
      { timeout: LIST_READ_AGAIN_WITHIN_MS },
    );
    expect(sidebarRestoring.closest('main')).toBeNull();
    await brainListSettled();
    const loaded = brainListReads(fake);
    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS));
    await brainListSettled();
    expect(brainListReads(fake)).toBe(loaded + 1);
    await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS / 2));
    expect(brainListReads(fake)).toBe(loaded + 1);

    await userEvent.click(screen.getByRole('link', { name: 'Go to Home' }));
    await waitFor(() => homeStatusSaying('Restoring brains'), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    expect(sidebarRestoring.isConnected).toBe(true);
    await brainListSettled();
    const homeOpened = brainListReads(fake);
    for (let half = 0; half < 6; half += 1) {
      await act(() => vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS / 2));
      await brainListSettled();
    }

    expect(brainListReads(fake) - homeOpened).toBe(3);
  });
});

describe('creating a brain from a workspace Home', () => {
  test('a Home that starts listing a brain made elsewhere moves focus from its empty state to its heading', async () => {
    const brain = newBrain('Field Guide');
    const { fake, shownAt } = renderCloudWebAt('/acme', ACME_EMPTY);
    await shownAt('/acme');
    const newBrainAction = await findHomeAction(/New brain/);
    act(() => newBrainAction.focus());

    listBrain(fake, brain, 'ready');
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: shellQueries(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId).queryKey,
      }),
    );

    await waitFor(() => expect(home().getByRole('link', { name: brain.name })).toBeTruthy());
    await expect.element(homeHeading()).toHaveFocus();
  });

  test('keeps the dialog waiting for setup, then opens the brain, when this browser cannot store the new brain', async () => {
    refuseToStorePendingBrains();
    const brain = newBrain('Launch Plan');
    const { router, fake, shownAt, server } = renderHomeCreating(brain);
    await shownAt('/acme');
    await userEvent.click(await findHomeAction(/New brain/));
    const openCreatedBrain = async () => {
      finishBrain(fake, brain, server);
      await findOpenedBrain(brain, { timeout: LIST_READ_AGAIN_WITHIN_MS });
    };

    let dialog: HTMLElement;
    try {
      dialog = await submitBrain(brain);
      await waitFor(() => expect(server.creations).toHaveLength(1));
      await expect
        .element(within(dialog).getByTestId('web-create-submit'))
        .toHaveAttribute('aria-busy', 'true');
      expect(router.state.location.pathname).toBe('/acme');
    } catch (firstFailure) {
      if (server.creations.length > 0) await openCreatedBrain().catch(() => undefined);
      throw firstFailure;
    }

    await openCreatedBrain();
    expect(router.state.location.pathname).toBe(`/acme/${brain.alias}/`);
    expect(dialog.isConnected).toBe(false);
  });

  test('shows the brain loading, not the Home, once the address names a created brain whose access is still being read', async () => {
    refuseToStorePendingBrains();
    const brain = newBrain('Bug Bashing');
    const { router, fake, shownAt, server } = renderHomeCreating(brain);
    await shownAt('/acme');
    const newBrainAction = await findHomeAction(/New brain/);
    const homePage = screen.getByRole('main');
    await userEvent.click(newBrainAction);
    const dialog = await submitBrain(brain);
    await waitFor(() => expect(server.creations).toHaveLength(1));
    let brainRead = fake.hold('brains.get', { phase: 'request' });

    finishBrain(fake, brain, server);
    let heldRead = await brainRead.reached;
    while (heldRead.url.endsWith(`/v1/brains/${brain.brainId}`)) {
      const setupRead = brainRead;
      brainRead = fake.hold('brains.get', { phase: 'request' });
      setupRead.release();
      heldRead = await brainRead.reached;
    }

    expect(heldRead.url).toContain(`/${brain.alias}`);
    expect(router.history.location.pathname).toBe(`/acme/${brain.alias}/`);
    await act(async () => {});
    expect(document.querySelector('[data-slot="project-skeleton"]')).not.toBeNull();
    expect(dialog.isConnected).toBe(false);
    expect(homePage.isConnected).toBe(false);

    brainRead.release();
    expect(await findOpenedBrain(brain)).toBeTruthy();
    expect(document.querySelector('[data-slot="project-skeleton"]')).toBeNull();
  });

  test('opens the new brain as soon as the server accepts it, before its setup finishes, and keeps it open once setup finishes', async () => {
    const brain = newBrain('Launch Plan');
    const { router, fake, shownAt, server } = renderHomeCreating(brain);
    await shownAt('/acme');
    await userEvent.click(await findHomeAction(/New brain/));
    const dialog = await submitBrain(brain);

    await arriveInNewBrain(router, dialog, brain);
    expect(server.creations).toHaveLength(1);

    finishBrain(fake, brain, server);
    expect(await findOpenedBrain(brain, { timeout: LIST_READ_AGAIN_WITHIN_MS })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/acme/${brain.alias}/`);
  });

  test('shows the new brain Setting up on the Home when the creator goes back to it before setup finishes', async () => {
    const brain = newBrain('Team Notes');
    const { router, shownAt } = renderHomeCreating(brain);
    await shownAt('/acme');
    await userEvent.click(await findHomeAction(/New brain/));
    const dialog = await submitBrain(brain);
    await arriveInNewBrain(router, dialog, brain);

    act(() => router.history.push('/acme'));
    await shownAt('/acme');

    await waitFor(() => expect(home().getByText('Setting up')).toBeTruthy(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
  });

  test('a brain setting up on a Home shows as ready without a reload once the server finishes it', async () => {
    const brain = newBrain('Roadmap');
    const { fake, shownAt } = renderCloudWebAt('/acme', {
      workspaces: [ACME],
      brains: [
        {
          brainId: 'b0000019-0000-4000-8000-000000000000',
          workspaceId: ACME.workspaceId,
          name: 'Handbook',
          alias: 'handbook',
        },
        {
          brainId: brain.brainId,
          workspaceId: ACME.workspaceId,
          name: brain.name,
          alias: brain.alias,
          status: 'pending',
        },
      ],
    });
    await shownAt('/acme');
    await waitFor(() => expect(home().getByText('Setting up')).toBeTruthy());

    listBrain(fake, brain, 'ready');

    await waitFor(() => expect(home().queryByText('Setting up')).toBeNull(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    expect(home().getByRole('link', { name: brain.name }).hasAttribute('aria-description')).toBe(
      false,
    );
  });

  test("a created brain is handed to the shell switch at the server's accept, which names it, goes to its address and opens it", async () => {
    const brain = newBrain('Design Review');
    const { router, shownAt } = renderHomeCreating(brain, TWO_WORKSPACES_WITH_BRAINS);
    await shownAt('/acme');
    expect(switchStatus()).toBe('');
    await userEvent.click(await findHomeAction('New brain'));
    const dialog = await submitBrain(brain);

    await waitFor(() => expect(switchStatus()).toContain(brain.name));
    await arriveInNewBrain(router, dialog, brain);
  });

  test('a brain created from the sidebar New brain is handed to the shell switch too, and opens', async () => {
    await showAtDesktopWidth();
    const brain = newBrain('Sales Playbook');
    const { router, shownAt } = renderHomeCreating(brain, TWO_WORKSPACES_WITH_BRAINS);
    await shownAt('/acme');
    const sidebarNewBrain = await waitFor(() => {
      const button = screen
        .getAllByRole('button', { name: 'New brain' })
        .find((candidate) => candidate.closest('main') === null);
      if (button === undefined) throw new Error('the sidebar offers no New brain');
      return button;
    });
    act(() => sidebarNewBrain.focus());
    await userEvent.keyboard('{Enter}');
    const dialog = await submitBrain(brain);

    await waitFor(() => expect(switchStatus()).toContain(brain.name));
    await arriveInNewBrain(router, dialog, brain);
    const rechecked = recheckBrainAccess();
    act(() => router.history.push('/acme'));
    await shownAt('/acme');
    await act(async () => {
      await queryClient.cancelQueries();
      await rechecked;
    });
  });
});

async function leaveWhileSettingUp(brain: NewBrain) {
  const shell = renderHomeCreating(brain);
  await shell.shownAt('/acme');
  await userEvent.click(await findHomeAction(/New brain/));
  const form = await screen.findByRole('dialog', { name: 'Create new brain' });
  await userEvent.click(within(form).getByRole('combobox', { name: 'Who has access' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Only people added' }));
  const dialog = await submitBrain(brain);
  await arriveInNewBrain(shell.router, dialog, brain);
  act(() => shell.router.history.push('/acme'));
  await shell.shownAt('/acme');
  await waitFor(() => expect(home().getByText('Setting up')).toBeTruthy());
  return shell;
}

const SETUP_FAILURE_READ_WITHIN = { timeout: 3_000 };

function failSetup(fake: SettingsApiFake, brain: NewBrain, server: CreationServer) {
  fake.brains.delete(brain.brainId);
  act(() => server.settle('failed'));
}

describe('a brain whose setup fails after its creator was taken into it', () => {
  test("turns to Couldn't set up on the Home and in the sidebar, and Create it again opens the form with its name and access and returns focus when closed", async () => {
    const brain = newBrain('Field Notes');
    const { router, fake, server } = await leaveWhileSettingUp(brain);

    failSetup(fake, brain, server);

    await waitFor(
      () => expect(home().getByText("Couldn't set up")).toBeTruthy(),
      SETUP_FAILURE_READ_WITHIN,
    );
    expect(home().getByText(brain.name)).toBeTruthy();
    expect(home().queryByText('Setting up')).toBeNull();
    await waitFor(() =>
      expect(sidebarBrainRow(brain.name).getAttribute('aria-description')).toBe("Couldn't set up"),
    );

    const createAgain = home().getByRole('button', { name: 'Create it again' });
    expect(createAgain.getAttribute('aria-description')).toBe(brain.name);
    await userEvent.click(createAgain);
    const closing = await screen.findByRole('dialog', { name: 'Create new brain' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(closing.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(createAgain));

    await userEvent.click(createAgain);
    const again = await screen.findByRole('dialog', { name: 'Create new brain' });
    expect(within(again).getByRole('textbox', { name: 'Brain name' })).toHaveProperty(
      'value',
      brain.name,
    );
    await expect
      .element(within(again).getByRole('combobox', { name: 'Who has access' }))
      .toHaveTextContent('Only people added');
    await waitFor(() =>
      expect(within(again).getByTestId('web-create-url').textContent).toContain(
        `/acme/${brain.alias}`,
      ),
    );
    await userEvent.click(within(again).getByRole('button', { name: 'Create brain' }));

    await arriveInNewBrain(router, again, brain);
    const [first, second] = server.creations;
    expect(second?.idempotencyKey).not.toEqual(first?.idempotencyKey);
  });

  test('leaves the Home and the sidebar when it is dismissed, keeping focus on the Home heading', async () => {
    const brain = newBrain('Lab Book');
    const { fake, server } = await leaveWhileSettingUp(brain);
    failSetup(fake, brain, server);
    await waitFor(
      () => expect(home().getByText("Couldn't set up")).toBeTruthy(),
      SETUP_FAILURE_READ_WITHIN,
    );

    await userEvent.click(home().getByRole('button', { name: 'Dismiss' }));
    expect(document.activeElement).toBe(homeHeading());

    await waitFor(() => expect(home().queryByText(brain.name)).toBeNull(), {
      timeout: LIST_READ_AGAIN_WITHIN_MS,
    });
    expect(() => sidebarBrainRow(brain.name)).toThrow();
    await waitFor(() => expect(document.activeElement).toBe(homeHeading()));
  });

  async function failWhileInIt(brain: NewBrain, focused: () => HTMLElement) {
    const shell = renderHomeCreating(brain);
    await shell.shownAt('/acme');
    await userEvent.click(await findHomeAction(/New brain/));
    const dialog = await submitBrain(brain);
    await arriveInNewBrain(shell.router, dialog, brain);
    act(() => focused().focus());

    failSetup(shell.fake, brain, shell.server);

    const failed = await screen.findByRole(
      'heading',
      { name: `Couldn't set up ${brain.name}` },
      SETUP_FAILURE_READ_WITHIN,
    );
    return { ...shell, failed };
  }

  test("turns the new brain it was taken into to Couldn't set up, moving focus to its heading, and keeps saying so when the address is opened again, until it is created again there", async () => {
    const brain = newBrain('Field Guide');
    const { router, shownAt, failed } = await failWhileInIt(brain, () => document.body);
    await waitFor(() => expect(document.activeElement).toBe(failed));
    const recovery = await screen.findByRole('link', { name: /^Go to Home$/ });
    await expect.element(recovery).toHaveAttribute('href', '/acme');
    expect(recovery.getAttribute('aria-current')).toBeNull();

    act(() => router.history.push('/acme'));
    await shownAt('/acme');
    act(() => router.history.push(`/acme/${brain.alias}/`));
    await shownAt(`/acme/${brain.alias}/`);
    await screen.findByRole('heading', { name: `Couldn't set up ${brain.name}` });
    expect(screen.queryByRole('heading', { name: "This brain isn't available" })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Create it again' }));
    const again = await screen.findByRole('dialog', { name: 'Create new brain' });
    await waitFor(() =>
      expect(within(again).getByTestId('web-create-url').textContent).toContain(
        `/acme/${brain.alias}`,
      ),
    );
    await userEvent.click(within(again).getByRole('button', { name: 'Create brain' }));

    await arriveInNewBrain(router, again, brain);
    expect(screen.queryByRole('heading', { name: `Couldn't set up ${brain.name}` })).toBeNull();
    expect(screen.queryByRole('heading', { name: "This brain isn't available" })).toBeNull();
  });

  test('leaves focus kept outside the page where it is, and Create it again opens the brain again at once and keeps it open once ready', async () => {
    const brain = newBrain('Field Atlas');
    const outside = document.createElement('button');
    outside.textContent = 'Search';
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    const { router, fake, server } = await failWhileInIt(brain, () => outside);
    expect(document.activeElement).toBe(outside);

    await userEvent.click(screen.getByRole('button', { name: 'Create it again' }));
    const again = await screen.findByRole('dialog', { name: 'Create new brain' });
    expect(within(again).getByRole('textbox', { name: 'Brain name' })).toHaveProperty(
      'value',
      brain.name,
    );
    await waitFor(() =>
      expect(within(again).getByTestId('web-create-url').textContent).toContain(
        `/acme/${brain.alias}`,
      ),
    );
    await userEvent.click(within(again).getByRole('button', { name: 'Create brain' }));
    await arriveInNewBrain(router, again, brain);

    finishBrain(fake, brain, server);

    expect(await findOpenedBrain(brain, { timeout: LIST_READ_AGAIN_WITHIN_MS })).toBeTruthy();
  });
});

type BrainList = 'Home' | 'sidebar';

async function openSettingUpBrainFrom(
  list: BrainList,
  brain: NewBrain,
  { router, shownAt }: Pick<ReturnType<typeof renderCloudWebAt>, 'router' | 'shownAt'>,
) {
  act(() => router.history.push('/acme'));
  await shownAt('/acme');
  if (list === 'Home') {
    await waitFor(() => expect(home().getByText('Setting up')).toBeTruthy());
    const card = home().getByRole('link', { name: brain.name });
    expect(card.getAttribute('aria-description')).toBe('Setting up');
    await userEvent.click(card);
  } else {
    await waitFor(() =>
      expect(sidebarBrainRow(brain.name).getAttribute('aria-description')).toBe('Setting up'),
    );
    expect(sidebarBrainRow(brain.name).hasAttribute('aria-disabled')).toBe(false);
    await userEvent.click(sidebarBrainRowLocator(brain.name));
  }
  return `/acme/${brain.alias}/`;
}

async function expectDrafts() {
  await waitFor(() =>
    expect(screen.getByTestId('sync-status-dot').getAttribute('aria-label')).toBe(
      'Setting up this brain',
    ),
  );
}

describe('a brain still setting up opens from every brain list', () => {
  test.each([
    { list: 'Home', landsOn: 'its drafts', shown: expectDrafts },
    { list: 'sidebar', landsOn: 'its drafts', shown: expectDrafts },
  ] as const)(
    'from the $list list, a brain made on this device opens on $landsOn',
    async ({ list, shown }) => {
      await showAtDesktopWidth();
      const brain = newBrain('Team Notes');
      const shell = renderHomeCreating(brain);
      await shell.shownAt('/acme');
      await userEvent.click(await findHomeAction(/New brain/));
      await arriveInNewBrain(shell.router, await submitBrain(brain), brain);

      const landing = await openSettingUpBrainFrom(list, brain, shell);

      await shell.shownAt(landing);
      await shown();
      expect(screen.queryByRole('heading', { name: `Setting up ${brain.name}` })).toBeNull();
    },
  );

  test.each<BrainList>(['Home', 'sidebar'])(
    'from the %s list, a brain made elsewhere opens on its Setting up page',
    async (list) => {
      await showAtDesktopWidth();
      const brain = newBrain('Roadmap');
      const shell = renderCloudWebAt('/acme', {
        workspaces: [ACME],
        brains: [
          {
            brainId: 'b0000019-0000-4000-8000-000000000000',
            workspaceId: ACME.workspaceId,
            name: 'Handbook',
            alias: 'handbook',
          },
          {
            brainId: brain.brainId,
            workspaceId: ACME.workspaceId,
            name: brain.name,
            alias: brain.alias,
            status: 'pending',
          },
        ],
      });
      await shell.shownAt('/acme');

      const landing = await openSettingUpBrainFrom(list, brain, shell);

      await shell.shownAt(landing);
      expect(await screen.findByRole('heading', { name: `Setting up ${brain.name}` })).toBeTruthy();
      const recovery = await screen.findByRole('link', { name: 'Go to Home' });
      await expect.element(recovery).toHaveAttribute('href', '/acme');
      expect(recovery.getAttribute('aria-current')).toBeNull();
    },
  );
});
