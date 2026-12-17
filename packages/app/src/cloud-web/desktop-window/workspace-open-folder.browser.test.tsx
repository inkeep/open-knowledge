import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type {
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { CREATOR_PLAN, TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { documentItem, filesAnswer } from '@/test-utils/file-items.test-helper';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN_ID = issued(parseDeviceBrainId('5d0b7c3e-8a14-4f62-9b2d-6e1f0a7c4b93'));
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000a1'));
const CREATED: CreateFromFolderAnswer = {
  kind: 'created',
  brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: CLOUD_BRAIN_ID },
};
const FOLDER = '/Users/ada/Documents/Field notes';

type ListedWorkspace = PublicApiOutputs['workspaces']['list']['items'][number];

function workspace(
  fields: Pick<ListedWorkspace, 'id' | 'name' | 'alias'> & { readonly kind: 'personal' | 'team' },
): ListedWorkspace {
  return {
    ...fields,
    description: '',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    role: 'member',
    plan: fields.kind === 'personal' ? CREATOR_PLAN : TEAMS_PRO_PLAN,
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          workspaceKind: fields.kind,
          permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
        }),
      ).capabilities,
      leave: { allowed: true, reasons: [] },
    },
  };
}

const ACME = workspace({ id: 'org-acme', name: 'Acme', alias: 'acme', kind: 'team' });
const ADA = workspace({ id: 'org-ada', name: 'Ada', alias: 'ada', kind: 'personal' });

interface FolderWindow {
  readonly startAddress: '/acme' | '/ada' | '/this-device/';
  readonly folder?: string;
  readonly createFromFolder?: (
    request: CreateFromFolderRequest,
  ) => CreateFromFolderAnswer | Promise<CreateFromFolderAnswer>;
}

async function folderWindow({
  startAddress,
  folder = FOLDER,
  createFromFolder = () => CREATED,
}: FolderWindow): Promise<OpenedDesktopWindow> {
  const brain = { WebSocket: brainDocumentSocket('A note') };
  serveBrainToThePage(brain);
  let picks = 0;
  const shell = await openDesktopWindow({
    windowKind: 'main',
    startAddress,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(LOCAL_BRAIN_ID, 'Field notes', { folder: FOLDER })],
        nextCursor: null,
      }));
      endpoint.answerCloud('workspaces.list', () =>
        Response.json({ items: [ACME, ADA], nextCursor: null }),
      );
      endpoint.answerCloud('brains.list', () => Response.json({ items: [], nextCursor: null }));
      const tripJournal = () =>
        Response.json(
          cloudBrainAnswer({
            brainId: CLOUD_BRAIN_ID,
            workspaceId: ACME.id,
            alias: 'trip-journal',
          }),
        );
      endpoint.answerCloud('brains.get', tripJournal);
      endpoint.answerCloud('workspaces.brains.get', tripJournal);
      endpoint.answerCloud('me.brains.markOpened', () => ({
        brainId: CLOUD_BRAIN_ID,
        lastOpenedAt: '2026-12-04T12:00:00Z',
      }));
      endpoint.answerCloud('brains.server.get', () => ({
        serverInstanceId: 'trip-journal',
        runtimeVersion: '0.0.0-unknown',
        protocolVersion: 1,
        serves: {
          history: false,
          comments: false,
          search: false,
          uploads: false,
          trash: false,
          deleteUndo: false,
          linkGraph: false,
          agentThreads: false,
          skillMoves: false,
        },
        uploadLimits: null,
        trashRetentionDays: null,
        collaborationKeepAlive: null,
        editorOpenByteLimit: null,
      }));
      endpoint.answerCloud(
        'brains.files.list',
        filesAnswer([documentItem('note.md', { size: 1, title: 'note' })]),
      );
      endpoint.answerCloud('brains.settings.get', () => ({ settings: {} }));
      endpoint.answerCloud('brains.usage.get', () => ({
        state: 'ok',
        usedBytes: 1,
        sampledAt: '2026-12-04T12:00:00Z',
        stopBytes: null,
        warnAtBytes: null,
        resumeBelowBytes: null,
      }));
      endpoint.answerCloud('brains.skills.list', () => ({
        items: [],
        nextCursor: null,
        etag: null,
        hostAliases: {},
      }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      endpoint.answerCloud('workspaces.get', () => endpoint.stateAnswer('cloud_unreachable'));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const) {
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
      }
    },
    answers: {
      openFolder: (request): FolderOpenAnswer => {
        if (request.selection !== undefined)
          return { kind: 'ready', origin: BRAIN_SERVER, brainId: LOCAL_BRAIN_ID };
        picks += 1;
        return { kind: 'selected', id: `pick-${picks}`, folder };
      },
      createFromFolder,
      open: () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    beforeStart() {
      const desktop = window.okDesktop;
      if (!desktop) throw new Error('Expected an installed window bridge');
      Object.assign(desktop.config, { mcpLauncher: 'cloud' });
    },
  });
  await shell.shownAt(startAddress);
  return shell;
}

async function chooseFolder(
  name?: string,
  folderName = 'Field notes',
): Promise<ReturnType<typeof within>> {
  const openFolder = await waitFor(() =>
    within(screen.getByRole('main', { hidden: true })).getByRole('button', {
      name: /^Open folder/,
    }),
  );
  await userEvent.click(openFolder);
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const field = dialog.getByRole('textbox', { name: 'Brain name' });
  await waitFor(() => expect(field).toHaveValue(folderName));
  if (name !== undefined) {
    await userEvent.clear(field);
    await userEvent.type(field, name);
  }
  return dialog;
}

const THREE_FILES: CreateFromFolderAnswer = {
  kind: 'consent-needed',
  files: 3,
  bytes: 32_841,
  countComplete: true,
};

test('Continue on a workspace Home asks before anything uploads, then Upload makes the Cloud brain from the folder and the window lands on it', async () => {
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => (request.uploadConsent ? CREATED : THREE_FILES),
  });
  const dialog = await chooseFolder('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  const summary = await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload makes a new brain named Trip journal in Acme from the folder. Everyone in Acme can open it.',
  });
  await waitFor(() => expect(summary).toHaveFocus());
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Acme.',
  );
  expect(dialog.getAllByText(/can open it\./)).toHaveLength(1);
  expect(
    dialog.getByText('The folder stays where it is and keeps syncing with the brain.'),
  ).toBeVisible();
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({
      selection: { id: 'pick-1' },
      name: 'Trip journal',
      workspaceId: 'org-acme',
      uploadConsent: false,
    }),
  ]);

  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(screen.queryByRole('dialog', { name: 'Open a folder' })).toBeNull();
  expect(shell.bridge.requests.createFromFolder.at(-1)).toEqual(
    expect.objectContaining({ selection: { id: 'pick-1' }, uploadConsent: true }),
  );
  expect(shell.bridge.requests.openFolder.map((request) => request.selection)).toEqual([undefined]);
});

test('Back from the upload question returns to the folder and name as they were, and nothing is created', async () => {
  const shell = await folderWindow({ startAddress: '/acme', createFromFolder: () => THREE_FILES });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });

  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));

  await waitFor(() => expect(dialog.getByRole('button', { name: 'Browse' })).toHaveFocus());
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');
  expect(dialog.getByText(/Field notes$/)).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
  expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  expect(shell.bridge.requests.createFromFolder.map((request) => request.uploadConsent)).toEqual([
    false,
  ]);
});

test('an empty folder becomes the Cloud brain on Continue, with no upload question, after the dialog has said who can open it', async () => {
  const shell = await folderWindow({ startAddress: '/acme' });
  const dialog = await chooseFolder();
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Acme. Everyone in Acme can open it.',
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({ name: 'Field notes', uploadConsent: false }),
  ]);
});

test('in a personal workspace the upload question says only the person can open the brain', async () => {
  await folderWindow({ startAddress: '/ada', createFromFolder: () => THREE_FILES });
  const dialog = await chooseFolder();

  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Ada. Only you can open it.',
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload makes a new brain named Field notes in Ada from the folder. Only you can open it.',
  });
  expect(dialog.getAllByText(/can open it\./)).toHaveLength(1);
});

test('when the count stops short, the upload question says the folder holds at least that many files and at least that much data', async () => {
  await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => ({
      kind: 'consent-needed',
      files: 200_000,
      bytes: 3 * 1024 ** 3,
      countComplete: false,
    }),
  });
  const dialog = await chooseFolder();

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds at least 200,000 files (at least 3 GiB). Upload makes a new brain named Field notes in Acme from the folder. Everyone in Acme can open it.',
  });
});

test.each([
  [
    'folder-in-use',
    'This folder already syncs with a brain. Use Browse to choose another folder.',
    'Field notes',
  ],
  ['no-permission', "You can't create a brain in Acme.", 'Field notes'],
  ['folder-gone', 'That folder is no longer there. Use Browse to choose a folder.', ''],
] as const)(
  'a %s refusal keeps the dialog open and says what to do',
  async (reason, message, nameAfter) => {
    await folderWindow({
      startAddress: '/acme',
      createFromFolder: () => ({ kind: 'refused', reason }),
    });
    const dialog = await chooseFolder();

    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(message);
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue(nameAfter);
    expect(dialog.queryByRole('group', { name: /^The folder holds/ })).toBeNull();
  },
);

test('an app too old for the cloud says to update, keeps the folder and name, and Continue after the update makes the brain', async () => {
  const answers: CreateFromFolderAnswer[] = [{ kind: 'refused', reason: 'update-app' }, CREATED];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  expect((await dialog.findByRole('alert')).textContent).toBe(
    'The cloud needs a newer version of OpenKnowledge. Update the app, then try again.',
  );
  expect(dialog.getByText(/Field notes$/)).toBeVisible();
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.name,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', 'Trip journal', false],
    ['pick-1', 'Trip journal', false],
  ]);
});

test.each([
  [
    'a folder that is gone',
    (): CreateFromFolderAnswer => ({ kind: 'refused', reason: 'folder-gone' }),
    'That folder is no longer there. Use Browse to choose a folder.',
    '',
    'Browse',
  ],
  [
    'a brain made but not syncing yet',
    (): CreateFromFolderAnswer => ({ kind: 'made-not-syncing', reason: 'try-again' }),
    "The brain was made, but this folder isn't syncing with it yet. Try again to finish it.",
    'Trip journal',
    'Continue',
  ],
  [
    'a failed request',
    (): CreateFromFolderAnswer => ({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: 'The folder could not be read.' },
    }),
    'The folder could not be read.',
    'Trip journal',
    'Continue',
  ],
  [
    'a request that never answered',
    (): CreateFromFolderAnswer => {
      throw new Error('Control socket closed.');
    },
    "Couldn't create the brain. Try again.",
    'Trip journal',
    'Continue',
  ],
] as const)(
  'after Upload, %s returns to the folder step with the reason shown and focus on a control there',
  async (_answer, uploaded, message, nameAfter, focused) => {
    await folderWindow({
      startAddress: '/acme',
      createFromFolder: (request) => (request.uploadConsent ? uploaded() : THREE_FILES),
    });
    const dialog = await chooseFolder('Trip journal');
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    await dialog.findByRole('group', { name: /^The folder holds/ });

    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(message);
    expect(dialog.queryByRole('group', { name: /^The folder holds/ })).toBeNull();
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue(nameAfter);
    await waitFor(() => expect(dialog.getByRole('button', { name: focused })).toHaveFocus());
  },
);

test.each([
  ['try-again', 'Try again to finish it.'],
  ['no-permission', 'Try again to finish it.'],
  ['folder-gone', 'Try again to finish it.'],
  ['sign-in', 'Sign in to your cloud account, then try again.'],
  [
    'git-branches',
    "A Git repository in this folder can't be synced as it is. Check it in Git, then try again.",
  ],
] as const)(
  'a brain made but not syncing (%s) says the brain was made, and Continue finishes it with the consent already given',
  async (reason, next) => {
    const answers: CreateFromFolderAnswer[] = [
      THREE_FILES,
      { kind: 'made-not-syncing', reason },
      CREATED,
    ];
    const shell = await folderWindow({
      startAddress: '/acme',
      createFromFolder: () => {
        const answer = answers.shift();
        if (answer === undefined) throw new Error('no answer left for this request');
        return answer;
      },
    });
    const dialog = await chooseFolder('Trip journal');
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    await dialog.findByRole('group', { name: /^The folder holds/ });
    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(
      `The brain was made, but this folder isn't syncing with it yet. ${next}`,
    );
    expect(dialog.getByText(/Field notes$/)).toBeVisible();
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');

    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

    await shell.shownAt('/acme/trip-journal/');
    expect(
      shell.bridge.requests.createFromFolder.map((request) => [
        request.selection.id,
        request.uploadConsent,
      ]),
    ).toEqual([
      ['pick-1', false],
      ['pick-1', true],
      ['pick-1', true],
    ]);
  },
);

test('a brain made from an empty folder that now holds files asks before Continue uploads them, and Upload finishes that same brain', async () => {
  let calls = 0;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => {
      calls += 1;
      if (calls === 1) return { kind: 'made-not-syncing', reason: 'try-again' };
      return request.uploadConsent ? CREATED : THREE_FILES;
    },
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  expect((await dialog.findByRole('alert')).textContent).toBe(
    "The brain was made, but this folder isn't syncing with it yet. Try again to finish it.",
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: "The folder holds 3 files (32.1 KiB). Upload adds the folder's files to the brain named Field notes in Acme. Everyone in Acme can open it.",
  });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', false],
    ['pick-1', false],
    ['pick-1', true],
  ]);
});

test('after a brain was made, a new Browse selection asks again before anything uploads from it', async () => {
  let calls = 0;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => {
      calls += 1;
      if (!request.uploadConsent) return THREE_FILES;
      return calls === 2 ? { kind: 'made-not-syncing', reason: 'try-again' } : CREATED;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await dialog.findByRole('alert');

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() =>
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Field notes'),
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload makes a new brain named Field notes in Acme from the folder. Everyone in Acme can open it.',
  });
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', false],
    ['pick-1', true],
    ['pick-2', false],
  ]);
});

test('Continue after a brain was made takes the reason down while it runs, shows it again when the same reason comes back, and the next Continue still carries the consent already given', async () => {
  const signIn: CreateFromFolderAnswer = { kind: 'made-not-syncing', reason: 'sign-in' };
  const retry = Promise.withResolvers<CreateFromFolderAnswer>();
  const answers: Array<CreateFromFolderAnswer | Promise<CreateFromFolderAnswer>> = [
    THREE_FILES,
    signIn,
    retry.promise,
    CREATED,
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  const message =
    "The brain was made, but this folder isn't syncing with it yet. Sign in to your cloud account, then try again.";
  expect((await dialog.findByRole('alert')).textContent).toBe(message);

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('button', { name: 'Creating' });
  expect(dialog.queryByRole('alert')).toBeNull();
  retry.resolve(signIn);
  expect((await dialog.findByRole('alert')).textContent).toBe(message);

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', false],
    ['pick-1', true],
    ['pick-1', true],
    ['pick-1', true],
  ]);
});

test('a folder name longer than a brain name may be keeps Continue off and says how long the name may be', async () => {
  const long = 'a'.repeat(121);
  await folderWindow({ startAddress: '/acme', folder: `/Users/ada/Documents/${long}` });
  const dialog = await chooseFolder(undefined, long);

  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveAccessibleDescription(
    'Keep the name to 120 characters or fewer.',
  );
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
});

test('Open folder on This Mac still opens the folder as a brain on this computer and never asks Cloud', async () => {
  const shell = await folderWindow({ startAddress: '/this-device/' });
  const dialog = await chooseFolder();

  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.createFromFolder).toEqual([]);
});

test('on This Mac a folder name longer than a brain name may be, left as it is, still opens the folder and sends no name of its own', async () => {
  const long = 'a'.repeat(121);
  const shell = await folderWindow({
    startAddress: '/this-device/',
    folder: `/Users/ada/Documents/${long}`,
  });
  const dialog = await chooseFolder(undefined, long);

  expect(dialog.getByRole('textbox', { name: 'Brain name' })).not.toHaveAttribute(
    'aria-invalid',
    'true',
  );
  expect(dialog.queryByText(/^Keep the name to/)).toBeNull();
  const open = dialog.getByRole('button', { name: 'Open folder' });
  expect(open).toBeEnabled();

  await userEvent.click(open);

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.openFolder.map((request) => request.selection)).toEqual([
    undefined,
    { id: 'pick-1' },
  ]);
});
