import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type {
  BrainCreateAnswer,
  BrainCreateCheckAnswer,
  FolderOpenAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { enterBrain } from '@/lib/brain-scope';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { resetPageAccountForTests } from '@/lib/page-account';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';
import { desktopWindowRouter } from './window-router';

afterEach(resetLeaveRequestsForTests);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const TEAM_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const TEAM: BrainIdentity = { host: 'device', brainId: issued(parseDeviceBrainId(TEAM_ID)) };
const TEAM_FOLDER = '/Users/ada/Documents/team-wiki';
const ATLAS: BrainIdentity = {
  host: 'cloud',
  server: issued(parseCloudServer(DESKTOP_CLOUD_SERVER)),
  brainId: issued(parseCloudBrainId('0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10')),
};
const ATLAS_FOLDER = '/Users/ada/Documents/Atlas';

const LISTED_TEAM: LocalListedBrain = {
  id: TEAM_ID,
  name: 'Team Wiki',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: TEAM_FOLDER,
  availability: { kind: 'available' },
};

const RECIPES_ID = '9a1c2e3f-4b5d-4e6f-8a7b-0c1d2e3f4a5b';
const RECIPES: BrainIdentity = { host: 'device', brainId: issued(parseDeviceBrainId(RECIPES_ID)) };
const LISTED_RECIPES: LocalListedBrain = {
  ...LISTED_TEAM,
  id: RECIPES_ID,
  name: 'Recipes',
  folder: '/Users/ada/Documents/recipes',
};

function signedOutWithTeamWiki(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [LISTED_TEAM], nextCursor: null }));
}

interface DialogMembers {
  readonly folderPicks: number;
}

function addDialogMembers(): DialogMembers {
  const members = { folderPicks: 0 };
  const bridge = window.okDesktop;
  if (bridge === undefined) throw new Error('The window has no desktop bridge.');
  Object.assign(bridge, {
    fs: { defaultProjectsRoot: async () => '/Users/ada/Documents' },
    dialog: {
      openFolder: async () => {
        members.folderPicks += 1;
        return null;
      },
    },
    integrations: {
      status: async () => ({
        available: true,
        editors: [],
        path: { shellDetected: false, rcFilesToTouch: [], state: 'not-installed' },
        skills: [],
        detectedEditorIds: [],
      }),
    },
    project: { recordCreateNewBannerShown: async () => undefined },
  } satisfies Partial<Record<keyof OkDesktopBridge, unknown>>);
  return members;
}

async function openNewBrain(sendMenuAction: (action: 'new-project') => void): Promise<HTMLElement> {
  sendMenuAction('new-project');
  const dialog = await screen.findByTestId('create-project-dialog');
  await waitFor(() =>
    expect(within(dialog).getByTestId('create-location-display').textContent).toBe(
      '/Users/ada/Documents',
    ),
  );
  await userEvent.fill(within(dialog).getByTestId('create-name'), 'Drafts');
  return dialog;
}

function insideAnswer(brain: BrainIdentity, folder: string): () => BrainCreateCheckAnswer {
  return () => ({ kind: 'nested-project', brain, folder });
}

function toastTexts() {
  return shownNotices().map(({ title }) => title);
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  resetPageAccountForTests();
});

test('Enter keeps Brain name focused for selection while creating and for editing after a refusal', async () => {
  const reply = Promise.withResolvers<BrainCreateAnswer>();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { checkCreate: () => ({ kind: 'free' }), create: () => reply.promise },
  });
  await opened.shownAt('/this-device/');
  addDialogMembers();
  const shown = await openNewBrain(opened.sendMenuAction);
  const dialog = within(shown);
  const name = dialog.getByRole<HTMLInputElement>('textbox', { name: 'Brain name' });
  await expect.element(dialog.getByRole('button', { name: 'Create' })).toBeEnabled();
  await expect.element(name).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await dialog.findByRole('button', { name: 'Creating' });
  expect.soft(shown.querySelector(':focus')).toBe(name);
  await userEvent.keyboard('{End}{Shift>}{Home}{/Shift}');
  expect.soft([name.selectionStart, name.selectionEnd]).toEqual([0, name.value.length]);
  await userEvent.keyboard('X');
  expect(name).toHaveValue('Drafts');
  await userEvent.click(name, { force: true });
  expect.soft(shown.querySelector(':focus')).toBe(name);

  reply.resolve({ kind: 'create-failed', reason: 'target-not-empty', message: 'Folder has files' });
  await dialog.findByRole('alert');
  expect.soft(shown.querySelector(':focus')).toBe(name);
  await userEvent.keyboard('{End} 2');
  expect.soft(name).toHaveValue('Drafts 2');
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
});

test('on Home, a location inside a brain names it from the brain list, and Open takes the window to that brain by its id with no folder picker', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { checkCreate: insideAnswer(TEAM, TEAM_FOLDER), open: () => new Promise(() => {}) },
  });
  await opened.shownAt('/this-device/');
  await screen.findByText('Team Wiki');
  const members = addDialogMembers();
  const dialog = await openNewBrain(opened.sendMenuAction);

  await waitFor(() =>
    expect(within(dialog).getByTestId('create-banner-nested').textContent).toContain(
      "This location is inside Team Wiki. A brain can't be made inside another brain.",
    ),
  );
  expect(within(dialog).getByTestId('create-submit')).toHaveProperty('disabled', true);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Open Team Wiki' }));

  await opened.shownAt(`/this-device/${TEAM_ID}/`);
  await waitFor(() => expect(screen.queryByTestId('create-project-dialog')).toBeNull());
  expect(members.folderPicks).toBe(0);
  expect(opened.bridge.requests.openFolder).toEqual([]);
  expect(opened.bridge.requests.checkCreate.at(-1)).toEqual({
    parent: '/Users/ada/Documents',
    name: 'Drafts',
  });
});

test.each([
  ['page', `/this-device/${TEAM_ID}/`],
  ['settings', `/this-device/${TEAM_ID}/?settings=preferences`],
] as const)(
  "in a window showing that brain's %s, the banner says the window is in it and offers no button",
  async (_place, path) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'brain', brain: TEAM },
      prepare: signedOutWithTeamWiki,
      answers: { checkCreate: insideAnswer(TEAM, TEAM_FOLDER), open: () => new Promise(() => {}) },
    });
    await opened.shownAt(`/this-device/${TEAM_ID}/`);
    if (path !== `/this-device/${TEAM_ID}/`) await desktopWindowRouter().navigate({ href: path });
    await waitFor(() =>
      expect(
        `${desktopWindowRouter().state.location.pathname}${desktopWindowRouter().state.location.searchStr}`,
      ).toBe(path),
    );
    addDialogMembers();
    const dialog = await openNewBrain(opened.sendMenuAction);

    await waitFor(() =>
      expect(within(dialog).getByTestId('create-banner-nested').textContent).toContain(
        'This location is inside Team Wiki, the brain this window shows. Choose a location outside it.',
      ),
    );
    expect(within(dialog).queryByRole('button', { name: /^Open / })).toBeNull();
    expect(within(dialog).getByTestId('create-submit')).toHaveProperty('disabled', true);

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('create-project-dialog')).toBeNull());
  },
);

test("signed out, Open on a Cloud brain's synced folder takes the window to This Mac's Home with the sign-in notice", async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { checkCreate: insideAnswer(ATLAS, ATLAS_FOLDER) },
  });
  await opened.shownAt('/this-device/');
  await screen.findByText('Team Wiki');
  const members = addDialogMembers();
  const dialog = await openNewBrain(opened.sendMenuAction);

  await userEvent.click(await within(dialog).findByRole('button', { name: 'Open Atlas' }));

  expect(
    await screen.findByText('syncs with a cloud brain. Sign in to open it.', {
      exact: false,
    }),
  ).toBeTruthy();
  expect(desktopWindowRouter().state.location.pathname).toBe('/this-device/');
  expect(members.folderPicks).toBe(0);
  expect(opened.bridge.requests.openFolder).toEqual([]);
});

test.each([
  ['Home’s Open folder', 'home'],
  ['the menu’s Open folder', 'menu'],
] as const)(
  'a folder picked from %s that sits inside a brain opens that brain and says so once',
  async (_entry, via) => {
    const picked: FolderOpenAnswer = { kind: 'brain', brain: TEAM, enclosing: true };
    const opened = await openDesktopWindow({
      windowKind: 'main',
      prepare: signedOutWithTeamWiki,
      answers: { openFolder: () => picked, open: () => new Promise(() => {}) },
    });
    await opened.shownAt('/this-device/');
    await screen.findByText('Team Wiki');

    if (via === 'home') await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    else opened.sendMenuAction('open-folder');
    await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));

    await opened.shownAt(`/this-device/${TEAM_ID}/`);
    await waitFor(() =>
      expect(toastTexts()).toEqual(['Opened Team Wiki, the brain that folder is in.']),
    );
  },
);

test('a picked folder that is itself a brain opens it with no toast; a later pick inside another brain says so', async () => {
  const answers: FolderOpenAnswer[] = [
    { kind: 'brain', brain: RECIPES, enclosing: false },
    { kind: 'brain', brain: TEAM, enclosing: true },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      signedOutWithTeamWiki(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [LISTED_TEAM, LISTED_RECIPES],
        nextCursor: null,
      }));
    },
    answers: {
      openFolder: () => issued(answers.shift()),
      open: () => new Promise(() => {}),
    },
  });
  await opened.shownAt('/this-device/');
  await screen.findByText('Recipes');

  await userEvent.click(screen.getByRole('button', { name: 'Open folder' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
  await opened.shownAt(`/this-device/${RECIPES_ID}/`);
  opened.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
  await opened.shownAt(`/this-device/${TEAM_ID}/`);

  await waitFor(() =>
    expect(toastTexts()).toContain('Opened Team Wiki, the brain that folder is in.'),
  );
  expect(toastTexts()).toEqual(['Opened Team Wiki, the brain that folder is in.']);
});

function uploadStillRunning(): void {
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentDocName: 'notes',
  });
  expect(hasPendingCloudUploads()).toBe(true);
}

const PLANS_ID = '0195ca00-0000-7000-8000-000000000001';
const PLANS = {
  host: 'cloud',
  server: issued(parseCloudServer(DESKTOP_CLOUD_SERVER)),
  brainId: issued(parseCloudBrainId(PLANS_ID)),
} as const satisfies BrainIdentity;

function signedInWithTeamPlans(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.get', () => ({
    userId: 'usr_ada',
    email: 'ada@example.com',
    name: 'Ada',
    image: null,
    imageSource: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    companyDomain: null,
    deactivatedAt: null,
  }));
  endpoint.answerCloud('workspaces.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('brains.list', () => ({ items: [], nextCursor: null }));
  for (const operation of [
    'me.sharedDocuments.list',
    'me.invitations.list',
    'me.joinableWorkspaces.list',
    'me.notifications.list',
    'me.settings.get',
    'me.settings.themes.list',
    'workspaces.brains.get',
    'brains.documents.lookup',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
  endpoint.answerCloud('brains.get', () =>
    Response.json({
      id: PLANS_ID,
      workspaceId: 'wsp_acme',
      name: 'Team plans',
      alias: 'team-plans',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      url: 'https://cloud.example/acme/team-plans/',

      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    }),
  );
}

test("in a window showing a Cloud brain, a location inside its synced folder says the window is in it, by the brain's name, with no button", async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: PLANS },
    prepare: signedInWithTeamPlans,
    answers: { checkCreate: insideAnswer(PLANS, '/Users/ada/Documents/plans-copy') },
  });
  await opened.shownAt('/acme/team-plans/');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: PLANS.server, accountId: 'usr_ada' },
      workspaceId: 'wsp_acme',
      brainId: PLANS.brainId,
    },
    name: 'Team plans',
  });
  addDialogMembers();
  const dialog = await openNewBrain(opened.sendMenuAction);

  await waitFor(() =>
    expect(within(dialog).getByTestId('create-banner-nested').textContent).toContain(
      'This location is inside Team plans, the brain this window shows. Choose a location outside it.',
    ),
  );
  expect(within(dialog).queryByRole('button', { name: /^Open / })).toBeNull();
  expect(within(dialog).getByTestId('create-submit')).toHaveProperty('disabled', true);

  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByTestId('create-project-dialog')).toBeNull());
});

test("on a Cloud brain's page, when this computer's brain list cannot be read, a folder picked inside a brain on this Mac opens it and says so without its name", async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: PLANS },
    prepare: (endpoint) => {
      signedInWithTeamPlans(endpoint);
      endpoint.answerLocal('brains.list', () => {
        const failed = publicApiErrorEnvelope(
          'INTERNAL_SERVER_ERROR',
          'This computer’s brains could not be listed.',
        );
        return new Response(failed.body, { status: failed.status, headers: failed.headers });
      });
    },
    answers: {
      openFolder: () => ({ kind: 'brain', brain: TEAM, enclosing: true }),
      open: () => new Promise(() => {}),
    },
  });
  await opened.shownAt('/acme/team-plans/');

  opened.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));

  await opened.shownAt(`/this-device/${TEAM_ID}/`);
  await waitFor(() => expect(toastTexts()).toContain('Opened the brain that folder is in.'));
  expect(toastTexts()).toEqual(['Opened the brain that folder is in.']);
});

function signedInOnTeamPlansWithAtlas(endpoint: LocalEndpointStandIn): void {
  signedInWithTeamPlans(endpoint);
  endpoint.answerLocal('brains.list', () => ({ items: [LISTED_TEAM], nextCursor: null }));
  endpoint.answerCloud('brains.get', (request) =>
    request.url.includes(ATLAS.brainId)
      ? Response.json({
          id: ATLAS.brainId,
          workspaceId: 'wsp_acme',
          name: 'Atlas',
          alias: 'atlas',
          description: '',
          audience: 'team',
          status: 'ready',
          origin: null,
          collabUrl: null,
          createdAt: '2026-09-01T09:00:00.000Z',
          updatedAt: '2026-10-02T10:30:00.000Z',
          url: 'https://cloud.example/acme/atlas/',

          ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
        })
      : Response.json({
          id: PLANS_ID,
          workspaceId: 'wsp_acme',
          name: 'Team plans',
          alias: 'team-plans',
          description: '',
          audience: 'team',
          status: 'ready',
          origin: null,
          collabUrl: null,
          createdAt: '2026-09-01T09:00:00.000Z',
          updatedAt: '2026-10-02T10:30:00.000Z',
          url: 'https://cloud.example/acme/team-plans/',

          ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
        }),
  );
}

test.each([
  [
    'a brain on this Mac',
    TEAM,
    `/this-device/${TEAM_ID}/`,
    'Opened Team Wiki, the brain that folder is in.',
  ],
  ['a Cloud brain', ATLAS, '/acme/atlas/', 'Opened Atlas, the brain that folder is in.'],
] as const)(
  'with an upload running, a folder picked inside %s says nothing while the window stays on its brain, and says so once it gets there',
  async (_kind, brain, arrivedAt, said) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'brain', brain: PLANS },
      prepare: signedInOnTeamPlansWithAtlas,
      answers: {
        openFolder: () => ({ kind: 'brain', brain, enclosing: true }),
        open: () => new Promise(() => {}),
      },
    });
    await opened.shownAt('/acme/team-plans/');
    uploadStillRunning();

    opened.sendMenuAction('open-folder');
    await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByText('Keep uploading'),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(desktopWindowRouter().state.location.pathname).toBe('/acme/team-plans/');
    expect(hasPendingCloudUploads()).toBe(true);

    opened.sendMenuAction('open-folder');
    await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByText('Switch and stop uploads'),
    );
    await opened.shownAt(arrivedAt);
    await waitFor(() => expect(toastTexts()).toContain(said));
    expect(toastTexts()).toEqual([said]);
  },
);

test('a folder picked inside the Cloud brain the window shows at a document says which brain opened', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: PLANS },
    prepare: signedInWithTeamPlans,
    answers: {
      openFolder: () => ({ kind: 'brain', brain: PLANS, enclosing: true }),
      open: () => new Promise(() => {}),
    },
  });
  await opened.shownAt('/acme/team-plans/');
  opened.bridge.sendTarget({
    kind: 'brain',
    brain: PLANS,
    destination: { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') },
  });
  await opened.shownAt('/acme/team-plans/~/plans/q4 review.md');

  opened.sendMenuAction('open-folder');
  await userEvent.click(await screen.findByRole('button', { name: 'Browse' }));

  await waitFor(() =>
    expect(toastTexts()).toContain('Opened Team plans, the brain that folder is in.'),
  );
  expect(toastTexts()).toEqual(['Opened Team plans, the brain that folder is in.']);
});

test('explains in-place editing, keeps a cancelled pick and the edited name, and asks for Browse again when the folder is gone', async () => {
  const answers: FolderOpenAnswer[] = [
    { kind: 'failed', failure: { kind: 'cannot-open', message: 'Choose a folder below Home.' } },
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' },
    { kind: 'dismissed' },
    { kind: 'failed', failure: { kind: 'could-not-start', message: 'It stopped at start.' } },
    {
      kind: 'failed',
      failure: { kind: 'folder-not-found', folder: '/Users/ada/Documents/Notes' },
    },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift()) },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  const explanation =
    'OpenKnowledge works on the files in this folder. Nothing is copied or moved, and your edits change these files.';
  expect(dialog.getByText(explanation)).toBeVisible();
  expect(dialog.getByText('No folder selected. Use Browse to choose a folder.')).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Open folder' })).toBeDisabled();
  const browse = dialog.getByRole('button', { name: 'Browse' });
  await userEvent.click(browse);
  expect(await dialog.findByText('Choose a folder below Home.')).toBeVisible();
  await userEvent.click(browse);
  expect(await dialog.findByText('~/Documents/Notes')).toBeVisible();
  expect(dialog.getByText(explanation)).toBeVisible();
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  expect(name).toHaveValue('Notes');
  await userEvent.fill(name, 'Field notebook');
  await userEvent.click(browse);
  expect(name).toHaveValue('Field notebook');
  const open = dialog.getByRole('button', { name: 'Open folder' });
  await userEvent.click(open);
  expect(await dialog.findByText('It stopped at start.')).toBeVisible();
  expect(name).toHaveValue('Field notebook');
  expect(dialog.getByText('~/Documents/Notes')).toBeVisible();
  expect(opened.bridge.requests.openFolder.at(-1)).toMatchObject({
    selection: { id: 'picked-notes', initialName: 'Field notebook' },
  });
  await waitFor(() => expect(open).toBeEnabled());
  await userEvent.click(open);
  expect(
    await dialog.findByText('That folder is no longer there. Use Browse to choose a folder.'),
  ).toBeVisible();
  expect(dialog.getByText('No folder selected. Use Browse to choose a folder.')).toBeVisible();
  expect(open).toBeDisabled();
  expect(opened.bridge.requests.openFolder).toHaveLength(5);
});

test('a refusal naming a long path wraps inside the dialog instead of running past its edge', async () => {
  const longPath = `/Users/ada/${'abcdefghij'.repeat(30)}/.openknowledge/local/brain.json`;
  const refusal = `The brain for /Users/ada/notes was made by an earlier version of OpenKnowledge and can no longer be opened. To add the folder again as a new brain, delete ${longPath}, then open the folder again.`;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: {
      openFolder: () => ({ kind: 'failed', failure: { kind: 'cannot-open', message: refusal } }),
    },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = await screen.findByRole('dialog', { name: 'Open a folder' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Browse' }));

  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toContain(longPath);
  expect(alert.scrollWidth).toBeLessThanOrEqual(alert.clientWidth);
  expect(alert.getBoundingClientRect().right).toBeLessThanOrEqual(
    dialog.getBoundingClientRect().right,
  );
});

test('a Browse that is refused, or an Open folder whose folder is gone, clears the folder and its name, while a cancelled Browse keeps both', async () => {
  const answers: FolderOpenAnswer[] = [
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' },
    { kind: 'dismissed' },
    { kind: 'failed', failure: { kind: 'cannot-open', message: 'Choose a folder below Home.' } },
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-again' },
    {
      kind: 'failed',
      failure: { kind: 'folder-not-found', folder: '/Users/ada/Documents/Notes' },
    },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift()) },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  const browse = dialog.getByRole('button', { name: 'Browse' });
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  const tooLong = /^Keep the name to \d+ characters or fewer\.$/;
  expect(opened.bridge.requests.openFolder).toHaveLength(0);
  await userEvent.click(browse);
  await waitFor(() => expect(name).toHaveValue('Notes'));
  await userEvent.fill(name, 'n'.repeat(500));
  expect((await dialog.findByRole('alert')).textContent).toMatch(tooLong);

  await userEvent.click(browse);
  await waitFor(() => expect(opened.bridge.requests.openFolder).toHaveLength(2));
  await waitFor(() => expect(browse).toBeEnabled());
  expect(name).toHaveValue('n'.repeat(500));
  expect(dialog.getByRole('alert').textContent).toMatch(tooLong);

  await userEvent.click(browse);
  expect(await dialog.findByText('Choose a folder below Home.')).toBeVisible();
  expect(dialog.getByText('No folder selected. Use Browse to choose a folder.')).toBeVisible();
  expect(name).toHaveValue('');
  expect(name).not.toHaveAttribute('aria-invalid', 'true');
  expect(dialog.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
    'Choose a folder below Home.',
  ]);

  await userEvent.click(browse);
  await waitFor(() => expect(name).toHaveValue('Notes'));
  await userEvent.fill(name, 'Field notebook');
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));
  expect(
    await dialog.findByText('That folder is no longer there. Use Browse to choose a folder.'),
  ).toBeVisible();
  expect(dialog.getByText('No folder selected. Use Browse to choose a folder.')).toBeVisible();
  expect(name).toHaveValue('');
  expect(opened.bridge.requests.openFolder).toHaveLength(5);
});

test('clearing the brain name to retype it shows no error and keeps Open folder off until the name is valid', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: {
      openFolder: () =>
        issued({ kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' }),
    },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  await waitFor(() => expect(name).toHaveValue('Notes'));
  const open = dialog.getByRole('button', { name: 'Open folder' });
  await userEvent.clear(name);
  expect(name).toHaveValue('');
  expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
  expect(name).not.toHaveAttribute('aria-invalid', 'true');
  expect(open).toBeDisabled();
  await userEvent.fill(name, 'n'.repeat(500));
  const tooLong = await dialog.findByRole('alert');
  expect(tooLong.textContent).toMatch(/^Keep the name to \d+ characters or fewer\.$/);
  expect(name).toHaveAttribute('aria-invalid', 'true');
  expect(open).toBeDisabled();
  expect(opened.bridge.requests.openFolder).toHaveLength(1);
});

test('a Browse whose request fails says choosing a folder failed, and an Open folder whose request fails says the brain could not open', async () => {
  const answers: (() => FolderOpenAnswer)[] = [
    () => {
      throw new Error('the picker went away');
    },
    () => ({ kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' }),
    () => {
      throw new Error('the window went away');
    },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift())() },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  const browse = dialog.getByRole('button', { name: 'Browse' });
  await userEvent.click(browse);
  expect((await dialog.findByRole('alert')).textContent).toBe(
    "Couldn't choose a folder. Use Browse to try again.",
  );
  expect(dialog.getByText('No folder selected. Use Browse to choose a folder.')).toBeVisible();
  await waitFor(() => expect(browse).toBeEnabled());
  await userEvent.click(browse);
  await waitFor(() =>
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Notes'),
  );
  expect(dialog.queryByRole('alert')).not.toBeInTheDocument();
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));
  await waitFor(() =>
    expect(dialog.getByRole('alert').textContent).toBe("Couldn't open this brain"),
  );
  expect(dialog.getByText('~/Documents/Notes')).toBeVisible();
  expect(opened.bridge.requests.openFolder).toHaveLength(3);
});

test('while Open folder waits, Escape stops that wait and closes the dialog, and its late answer neither moves the window nor closes a reopened dialog', async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<FolderOpenAnswer>();
  const answers: Array<FolderOpenAnswer | Promise<FolderOpenAnswer>> = [
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' },
    held,
    { kind: 'dismissed' },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift()) },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  expect(await dialog.findByText('~/Documents/Notes')).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));
  const opening = await dialog.findByRole('button', { name: 'Opening' });
  expect(opening).toHaveFocus();
  expect(opening).toHaveAttribute('aria-busy', 'true');
  expect(dialog.getAllByRole('status').map((status) => status.textContent)).toContain('Opening');
  const confirm = issued(opened.bridge.requests.openFolder.at(-1));
  expect(confirm.selection).toMatchObject({ id: 'picked-notes' });

  await userEvent.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Open a folder' })).not.toBeInTheDocument(),
  );
  expect(opened.bridge.requests.cancel).toContainEqual({ waiterId: confirm.waiterId });

  opened.sendMenuAction('open-folder');
  const reopened = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  const teamBrainId = issued(parseDeviceBrainId(TEAM_ID));
  opened.bridge.sendOpenEvent({
    kind: 'identified',
    waiterId: confirm.waiterId,
    brainId: teamBrainId,
  });
  release({ kind: 'ready', origin: 'http://127.0.0.1:45123', brainId: teamBrainId });
  await held;
  await userEvent.click(reopened.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(opened.bridge.requests.openFolder).toHaveLength(3));
  await waitFor(() => expect(reopened.getByRole('button', { name: 'Browse' })).toBeEnabled());
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toBeVisible();
  expect(desktopWindowRouter().state.location.pathname).toBe('/this-device/');
});

test('pressing Enter in Brain name keeps focus in the dialog while Open folder waits and after its request fails', async () => {
  const { promise: held, reject: fail } = Promise.withResolvers<FolderOpenAnswer>();
  const answers: Array<FolderOpenAnswer | Promise<FolderOpenAnswer>> = [
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' },
    held,
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift()) },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const shown = await screen.findByRole('dialog', { name: 'Open a folder' });
  const dialog = within(shown);
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  await waitFor(() => expect(name).toHaveValue('Notes'));
  await userEvent.click(name);
  await userEvent.keyboard('{Enter}');
  await dialog.findByRole('button', { name: 'Opening' });
  await waitFor(() => expect(opened.bridge.requests.openFolder).toHaveLength(2));
  expect(shown).toContainElement(document.activeElement as HTMLElement | null);

  fail(new Error('the window went away'));
  await waitFor(() =>
    expect(dialog.getByRole('alert').textContent).toBe("Couldn't open this brain"),
  );
  expect(shown).toContainElement(document.activeElement as HTMLElement | null);
});

test('pressing Enter in Brain name for a folder that is gone keeps focus in the dialog after the request fails', async () => {
  const answers: FolderOpenAnswer[] = [
    { kind: 'selected', folder: '/Users/ada/Documents/Notes', id: 'picked-notes' },
    {
      kind: 'failed',
      failure: { kind: 'folder-not-found', folder: '/Users/ada/Documents/Notes' },
    },
  ];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    prepare: signedOutWithTeamWiki,
    answers: { openFolder: () => issued(answers.shift()) },
  });
  await opened.shownAt('/this-device/');
  opened.sendMenuAction('open-folder');
  const shown = await screen.findByRole('dialog', { name: 'Open a folder' });
  const dialog = within(shown);
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  await waitFor(() => expect(name).toHaveValue('Notes'));
  await userEvent.click(name);
  await userEvent.keyboard('{Enter}');
  expect(
    await dialog.findByText('That folder is no longer there. Use Browse to choose a folder.'),
  ).toBeVisible();
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Browse' })).toBeEnabled());
  expect(shown).toContainElement(document.activeElement as HTMLElement | null);
});
