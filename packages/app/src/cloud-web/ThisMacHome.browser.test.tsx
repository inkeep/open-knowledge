import type { LocalBrainAvailability } from '@inkeep/openknowledge-core/local-api';
import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { takeNewDocumentIntent } from '@/lib/new-doc-intent';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { requestArrivalFocus, resetBrainSwitchForTests } from './brain-switch';
import {
  ATLAS_FOLDER,
  folderArrival,
  localBrain,
  renderThisMacHome,
  SYNCED_BRAIN,
  syncedFolderArrival,
  THIS_MAC_HOME_PATH,
  thisMacHomeInputs,
} from './this-mac-home.test-helper';

const NOT_A_BRAIN = "Atlas isn't a brain on this device.";
const SYNCED = 'Atlas syncs with a cloud brain. Sign in to open it.';
const UNREADABLE = "Couldn't read Atlas.";
const WAITING = 'Continue in your browser to sign in';

const AFTERNOON = new Date(2026, 10, 16, 15, 0, 0).getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function openedAgo(elapsed: number): string {
  return new Date(AFTERNOON - elapsed).toISOString();
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: AFTERNOON });
});

afterEach(() => {
  vi.useRealTimers();
  resetBrainSwitchForTests();
});

function page() {
  return within(screen.getByRole('main'));
}

function findHomeHeading(name: string) {
  return screen.findByRole('heading', { level: 1, name });
}

function jumpBackIn() {
  return within(screen.getByRole('region', { name: 'Jump back in' }));
}

function cardNames() {
  return jumpBackIn()
    .getAllByRole('link')
    .map((link) => link.textContent);
}

function buttonNames() {
  return page()
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);
}

function saying(role: 'status' | 'alert', text: string) {
  return screen.queryAllByRole(role).filter((region) => region.textContent === text);
}

function noticeButtons(message: string) {
  return screen
    .getAllByRole('button', { description: message })
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);
}

function noticeButton(name: string, message: string) {
  return screen.getByRole('button', { name, description: message });
}

describe('This Mac Home with brains', () => {
  test('shows the three brains opened most recently, newest first', async () => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [
          localBrain('atlas', 'Atlas', { lastOpenedAt: openedAgo(3 * DAY) }),
          localBrain('beta', 'Beta', { lastOpenedAt: openedAgo(HOUR) }),
          localBrain('cedar', 'Cedar', { lastOpenedAt: openedAgo(10 * DAY) }),
          localBrain('delta', 'Delta'),
          localBrain('echo', 'Echo', { lastOpenedAt: openedAgo(2 * DAY) }),
        ],
      }),
    );

    await findHomeHeading('Good afternoon');
    expect(cardNames()).toEqual(['Beta', 'Echo', 'Atlas']);
    expect(
      jumpBackIn()
        .getAllByRole('listitem')
        .map((card) => within(card).getByText(/^You opened/).textContent),
    ).toEqual(['You opened 1 hour ago', 'You opened 2 days ago', 'You opened 3 days ago']);
  });

  test('puts a brain never opened after the opened ones, saying it was not opened yet', async () => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [
          localBrain('wiki', 'Wiki'),
          localBrain('notes', 'Notes', { lastOpenedAt: openedAgo(5 * DAY) }),
          localBrain('handbook', 'Handbook'),
        ],
      }),
    );

    await findHomeHeading('Good afternoon');
    expect(cardNames()).toEqual(['Notes', 'Handbook', 'Wiki']);
    const [, handbook, wiki] = jumpBackIn().getAllByRole('listitem');
    expect(within(handbook as HTMLElement).getByText('Not opened yet')).toBeVisible();
    expect(within(wiki as HTMLElement).getByText('Not opened yet')).toBeVisible();
  });

  test('shows two cards and no placeholder for two brains', async () => {
    renderThisMacHome(
      thisMacHomeInputs({ brains: [localBrain('wiki', 'Wiki'), localBrain('notes', 'Notes')] }),
    );

    await findHomeHeading('Good afternoon');
    expect(jumpBackIn().getAllByRole('listitem')).toHaveLength(2);
    expect(document.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    expect(jumpBackIn().queryByText('Loading')).toBeNull();
  });
});

describe('the greeting', () => {
  test('greets by first name, and without a name when the person has none', async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({ personName: 'Ana Lima', brains: [localBrain('wiki', 'Wiki')] }),
    );

    expect(await findHomeHeading('Good afternoon, Ana')).toBeVisible();
    home.update({ personName: null });
    expect(await findHomeHeading('Good afternoon')).toBeVisible();
  });

  test('takes the arrival focus while the list loads and keeps it on the greeting once the list is known, when the shell asked for it on arrival', async () => {
    requestArrivalFocus(THIS_MAC_HOME_PATH);
    const home = renderThisMacHome(thisMacHomeInputs({ personName: 'Ana', brains: null }));
    const loading = await findHomeHeading('Good afternoon, Ana');
    await waitFor(() => expect(loading).toHaveFocus());

    home.update({ brains: [localBrain('wiki', 'Wiki')] });

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 1, name: 'Good afternoon, Ana' }),
    );
  });

  test('leaves focus where it is once the list is known, when the shell did not ask for it', async () => {
    const home = renderThisMacHome(thisMacHomeInputs({ personName: 'Ana', brains: null }));
    await findHomeHeading('Good afternoon, Ana');

    home.update({ brains: [localBrain('wiki', 'Wiki')] });

    expect(screen.getByRole('heading', { level: 1, name: 'Good afternoon, Ana' })).toHaveAttribute(
      'data-slot',
      'arrival-heading',
    );
    expect(document.activeElement).toBe(document.body);
  });
});

describe('the actions on Home with brains', () => {
  test('offers New file, New brain, Open folder and Open file in that order, each calling what it stands for', async () => {
    const inputs = thisMacHomeInputs({ brains: [localBrain('wiki', 'Wiki')] });
    renderThisMacHome(inputs);
    await findHomeHeading('Good afternoon');

    expect(buttonNames()).toEqual([
      'New file',
      'New brain',
      'Open folder',
      'Open file',
      'More actions for Wiki',
    ]);
    await userEvent.click(page().getByRole('button', { name: 'New brain' }));
    await userEvent.click(page().getByRole('button', { name: 'Open folder' }));
    await userEvent.click(page().getByRole('button', { name: 'Open file' }));
    expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFile).toHaveBeenCalledExactlyOnceWith();
  });

  test('leaves New file out when no listed brain can take a file', async () => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [
          localBrain('wiki', 'Wiki', { availability: { kind: 'setting_up' } }),
          localBrain('notes', 'Notes', { availability: { kind: 'setup_incomplete' } }),
          localBrain('atlas', 'Atlas', {
            availability: { kind: 'unavailable', reason: 'folder-missing' },
          }),
        ],
      }),
    );
    await findHomeHeading('Good afternoon');

    expect(buttonNames().slice(0, 3)).toEqual(['New brain', 'Open folder', 'Open file']);
    expect(page().queryByRole('button', { name: 'New file' })).toBeNull();
  });

  test('New file lists only the brains that can take a file, and opens the chosen one on a new file', async () => {
    const brains = (
      [
        ['alpha', 'Alpha', { kind: 'available' }],
        ['beta', 'Beta', { kind: 'unchecked' }],
        ['gamma', 'Gamma', { kind: 'setting_up' }],
        ['delta', 'Delta', { kind: 'setup_incomplete' }],
        ['echo', 'Echo', { kind: 'unavailable', reason: 'damaged' }],
        ['foxtrot', 'Foxtrot', { kind: 'unknown', raw: { kind: 'unknown' } }],
        ['golf', 'Golf', { kind: 'unknown', raw: { kind: 'archived' } }],
      ] as const satisfies readonly (readonly [string, string, LocalBrainAvailability])[]
    ).map(([brainId, name, availability], index) =>
      localBrain(brainId, name, { availability, lastOpenedAt: openedAgo((index + 1) * HOUR) }),
    );
    const inputs = thisMacHomeInputs({ brains });
    renderThisMacHome(inputs);
    await findHomeHeading('Good afternoon');

    await userEvent.click(page().getByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });
    await userEvent.click(within(dialog).getByRole('combobox'));
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Alpha', 'Beta', 'Foxtrot']);
    await userEvent.click(screen.getByRole('option', { name: 'Beta' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

    expect(inputs.newFileIn).toHaveBeenCalledExactlyOnceWith('beta');
    expect(takeNewDocumentIntent(`${THIS_MAC_HOME_PATH}/beta/`)).toEqual({
      fileName: 'untitled.md',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('keeps an open New file picker open when the last brain that can take a file leaves, and never reopens it by itself', async () => {
    const view = renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('alpha', 'Alpha')] }));
    await findHomeHeading('Good afternoon');

    await userEvent.click(page().getByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });
    view.update({
      brains: [localBrain('alpha', 'Alpha', { availability: { kind: 'setting_up' } })],
    });

    expect(screen.getByRole('dialog', { name: 'New file' })).toBe(dialog);
    expect(within(dialog).getByText("You don't have a brain to add a file to yet.")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    view.update({ brains: [localBrain('alpha', 'Alpha')] });
    await page().findByRole('button', { name: 'New file' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('This Mac Home while the list is read', () => {
  test('shows the greeting, three placeholder cards, and the actions that need no list, each calling what it stands for', async () => {
    const inputs = thisMacHomeInputs({ personName: 'Ana', brains: null });
    renderThisMacHome(inputs);

    const heading = await findHomeHeading('Good afternoon, Ana');
    expect(heading.getAttribute('data-slot')).toBeNull();
    expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
    expect(buttonNames()).toEqual(['New brain', 'Open folder', 'Open file']);
    await userEvent.click(page().getByRole('button', { name: 'New brain' }));
    await userEvent.click(page().getByRole('button', { name: 'Open folder' }));
    await userEvent.click(page().getByRole('button', { name: 'Open file' }));
    expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFile).toHaveBeenCalledExactlyOnceWith();
  });
});

describe('This Mac Home when the list could not be read', () => {
  test('says the brains could not be loaded while the computer is offline too, since the list never leaves it', async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    onlineManager.setOnline(false);
    renderThisMacHome(thisMacHomeInputs({ personName: 'Ana', brains: { tryAgain: vi.fn() } }));

    await findHomeHeading('Good afternoon, Ana');

    expect(jumpBackIn().getByRole('alert')).toHaveTextContent("Brains couldn't be loaded.");
  });
});

describe('the empty Home', () => {
  test('welcomes, and offers exactly New brain, Open folder and Open file, each calling what it stands for', async () => {
    const inputs = thisMacHomeInputs({ brains: [] });
    renderThisMacHome(inputs);

    await findHomeHeading('Welcome to OpenKnowledge');
    const cards = page().getAllByRole('button');
    expect(cards.map((card) => card.textContent)).toEqual([
      'New brainStart a new brain from scratch.',
      'Open folderTurn a folder on this computer into a brain.',
      'Open fileOpen a single Markdown file.',
    ]);
    for (const card of cards) await userEvent.click(card);
    expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith();
    expect(inputs.openFile).toHaveBeenCalledExactlyOnceWith();
  });

  test('while signed out, the sign-in line starts the sign-in, says what the wait is, and Cancel ends the wait', async () => {
    const start = vi.fn<() => void>();
    const stopWaiting = vi.fn<() => void>();
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [],
        signIn: { waiting: false, browserWaiting: false, start, stopWaiting },
      }),
    );
    await findHomeHeading('Welcome to OpenKnowledge');
    const line = within(page().getByRole('status'));
    expect(line.getByText('Have an OpenKnowledge account?')).toBeVisible();

    const signIn = page().getByRole('button', { name: 'Sign in' });
    signIn.focus();
    await userEvent.keyboard('{Enter}');
    expect(start).toHaveBeenCalledExactlyOnceWith();
    home.update({ signIn: { waiting: true, browserWaiting: true, start, stopWaiting } });

    expect(page().getByRole('status').textContent).toBe('Continue in your browser to sign in');
    const cancel = page().getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
    await userEvent.keyboard('{Enter}');
    expect(stopWaiting).toHaveBeenCalledExactlyOnceWith();
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('the notice for an arrival', () => {
  test.each([
    { state: 'while the list is read', brains: null, heading: 'Good afternoon' },
    {
      state: 'when the list could not be loaded',
      brains: { tryAgain: vi.fn<() => void>() },
      heading: 'Good afternoon',
    },
    { state: 'with brains', brains: [localBrain('wiki', 'Wiki')], heading: 'Good afternoon' },
    { state: 'with no brains', brains: [], heading: 'Welcome to OpenKnowledge' },
  ])('sits at the top of the page, above the heading, $state', async ({ brains, heading }) => {
    renderThisMacHome(thisMacHomeInputs({ brains, arrival: folderArrival('folder-not-a-brain') }));

    const title = await findHomeHeading(heading);
    expect(saying('status', NOT_A_BRAIN)).toHaveLength(1);
    const lastLine = screen.getByText('~/Documents/Atlas');
    expect(screen.getByRole('main').contains(lastLine)).toBe(true);
    expect(lastLine.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      title.getBoundingClientRect().top,
    );
  });

  test('names a folder that is not a brain here, with its path under it, and Open folder opens the picker at that folder and leaves the notice', async () => {
    const inputs = thisMacHomeInputs({
      brains: [localBrain('wiki', 'Wiki')],
      arrival: folderArrival('folder-not-a-brain'),
    });
    renderThisMacHome(inputs);
    await findHomeHeading('Good afternoon');

    expect(saying('status', NOT_A_BRAIN)).toHaveLength(1);
    expect(screen.getByText('~/Documents/Atlas')).toHaveAttribute('title', ATLAS_FOLDER);
    expect(noticeButtons(NOT_A_BRAIN)).toEqual(['Open folder', 'Dismiss']);

    await userEvent.click(noticeButton('Open folder', NOT_A_BRAIN));

    expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith({ startAt: ATLAS_FOLDER });
    expect(saying('status', NOT_A_BRAIN)).toHaveLength(1);
    expect(inputs.dismissArrival).not.toHaveBeenCalled();
  });

  test('tells a signed-out person that a folder syncs with a Cloud brain, and Sign in starts the sign-in', async () => {
    const start = vi.fn<() => void>();
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: syncedFolderArrival(),
        signIn: { waiting: false, browserWaiting: false, start, stopWaiting: vi.fn<() => void>() },
      }),
    );
    await findHomeHeading('Good afternoon');

    expect(saying('status', SYNCED)).toHaveLength(1);
    expect(screen.getByText('~/Documents/Atlas')).toHaveAttribute('title', ATLAS_FOLDER);
    expect(noticeButtons(SYNCED)).toEqual(['Sign in', 'Dismiss']);
    expect(document.body.innerHTML).toContain(ATLAS_FOLDER);
    expect(document.body.innerHTML).not.toContain(SYNCED_BRAIN.brainId);
    expect(document.body.innerHTML).not.toContain('cloud.example');

    await userEvent.click(noticeButton('Sign in', SYNCED));

    expect(start).toHaveBeenCalledExactlyOnceWith();
  });

  test('shows no notice for a synced folder once there is no sign-in to offer, and focus moves to the heading if it was on the notice', async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: syncedFolderArrival(),
        signIn: {
          waiting: false,
          browserWaiting: false,
          start: vi.fn<() => void>(),
          stopWaiting: vi.fn<() => void>(),
        },
      }),
    );
    const heading = await findHomeHeading('Good afternoon');
    noticeButton('Sign in', SYNCED).focus();

    home.update({ signIn: undefined });

    expect(saying('status', SYNCED)).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(document.activeElement).toBe(heading);
  });

  test('while the sign-in waits on the browser, says so once and offers Cancel, and stays when the wait ends without an account', async () => {
    const start = vi.fn<() => void>();
    const stopWaiting = vi.fn<() => void>();
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: syncedFolderArrival(),
        signIn: { waiting: false, browserWaiting: false, start, stopWaiting },
      }),
    );
    await findHomeHeading('Good afternoon');
    expect(saying('status', WAITING)).toHaveLength(0);

    home.update({ signIn: { waiting: true, browserWaiting: true, start, stopWaiting } });

    expect(saying('status', WAITING)).toHaveLength(1);
    expect(noticeButtons(SYNCED)).toEqual(['Cancel', 'Dismiss']);
    await userEvent.click(noticeButton('Cancel', SYNCED));
    expect(stopWaiting).toHaveBeenCalledExactlyOnceWith();

    home.update({ signIn: { waiting: false, browserWaiting: false, start, stopWaiting } });

    expect(saying('status', SYNCED)).toHaveLength(1);
    expect(saying('status', WAITING)).toHaveLength(0);
    expect(noticeButtons(SYNCED)).toEqual(['Sign in', 'Dismiss']);
    expect(start).not.toHaveBeenCalled();
  });

  test("on the empty Home, is the page's one sign-in while it shows, and Home's own sign-in line is back once it goes", async () => {
    const start = vi.fn<() => void>();
    const stopWaiting = vi.fn<() => void>();
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [],
        arrival: syncedFolderArrival(),
        signIn: { waiting: false, browserWaiting: false, start, stopWaiting },
      }),
    );
    await findHomeHeading('Welcome to OpenKnowledge');

    expect(screen.getAllByRole('button', { name: 'Sign in' })).toEqual([
      noticeButton('Sign in', SYNCED),
    ]);
    expect(saying('status', 'Have an OpenKnowledge account?')).toHaveLength(0);
    await userEvent.click(noticeButton('Sign in', SYNCED));
    expect(start).toHaveBeenCalledExactlyOnceWith();

    home.update({ signIn: { waiting: true, browserWaiting: true, start, stopWaiting } });

    expect(saying('status', WAITING)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Cancel' })).toEqual([
      noticeButton('Cancel', SYNCED),
    ]);

    home.update({
      arrival: folderArrival('folder-not-a-brain'),
      signIn: { waiting: false, browserWaiting: false, start, stopWaiting },
    });

    expect(saying('status', 'Have an OpenKnowledge account?')).toHaveLength(1);

    home.update({ arrival: null });

    expect(saying('status', 'Have an OpenKnowledge account?')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Sign in' })).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  test("says a folder couldn't be read as an alert, with its path, a dismiss and no other button", async () => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: folderArrival('folder-unreadable'),
      }),
    );
    await findHomeHeading('Good afternoon');

    expect(saying('alert', UNREADABLE)).toHaveLength(1);
    expect(saying('status', UNREADABLE)).toHaveLength(0);
    expect(screen.getByText('~/Documents/Atlas')).toHaveAttribute('title', ATLAS_FOLDER);
    expect(noticeButtons(UNREADABLE)).toEqual(['Dismiss']);
  });

  test.each([
    {
      system: 'a / path',
      platform: 'darwin',
      homeDirectory: '/Users/ana',
      folder: '/Volumes/Work/Q3 Plans',
    },
    {
      system: 'a \\ path',
      platform: 'win32',
      homeDirectory: 'C:\\Users\\ana',
      folder: 'C:\\Users\\ana\\Documents\\Q3 Plans',
    },
  ])(
    'names the folder by its last segment and shows its whole path, for $system',
    async ({ platform, homeDirectory, folder }) => {
      renderThisMacHome(
        thisMacHomeInputs({
          brains: [localBrain('wiki', 'Wiki')],
          platform,
          homeDirectory,
          arrival: folderArrival('folder-not-a-brain', folder),
        }),
      );
      await findHomeHeading('Good afternoon');

      expect(saying('status', "Q3 Plans isn't a brain on this device.")).toHaveLength(1);
      expect(screen.getByText(folder)).toHaveAttribute('title', folder);
    },
  );

  test.each([
    { kind: 'a folder that is not a brain', arrival: folderArrival('folder-not-a-brain') },
    { kind: 'a synced folder', arrival: syncedFolderArrival() },
    { kind: 'a folder that cannot be read', arrival: folderArrival('folder-unreadable') },
  ])('does not take focus when the page first renders with $kind', async ({ arrival }) => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival,
        signIn: {
          waiting: false,
          browserWaiting: false,
          start: vi.fn<() => void>(),
          stopWaiting: vi.fn<() => void>(),
        },
      }),
    );
    await findHomeHeading('Good afternoon');
    await new Promise((frame) => requestAnimationFrame(frame));

    expect(document.activeElement).toBe(document.body);
  });

  test('stays while the host still hands the same arrival after Dismiss, since the page keeps nothing of its own', async () => {
    const inputs = thisMacHomeInputs({
      brains: [localBrain('wiki', 'Wiki')],
      arrival: folderArrival('folder-not-a-brain'),
    });
    renderThisMacHome(inputs);
    await findHomeHeading('Good afternoon');

    await userEvent.click(noticeButton('Dismiss', NOT_A_BRAIN));

    expect(inputs.dismissArrival).toHaveBeenCalledExactlyOnceWith();
    expect(saying('status', NOT_A_BRAIN)).toHaveLength(1);
    expect(noticeButtons(NOT_A_BRAIN)).toEqual(['Open folder', 'Dismiss']);
  });

  test('is one element while the list arrives: an alert shown while the list is read is not inserted again', async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({ brains: null, arrival: folderArrival('folder-unreadable') }),
    );
    await findHomeHeading('Good afternoon');
    const alert = screen.getByRole('alert');

    home.update({ brains: [] });
    await findHomeHeading('Welcome to OpenKnowledge');
    expect(screen.getByRole('alert')).toBe(alert);

    home.update({ brains: [localBrain('wiki', 'Wiki')] });
    await findHomeHeading('Good afternoon');
    expect(screen.getByRole('alert')).toBe(alert);
  });

  test('shows a newer arrival in place of the one showing, never two', async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: folderArrival('folder-not-a-brain'),
        signIn: {
          waiting: false,
          browserWaiting: false,
          start: vi.fn<() => void>(),
          stopWaiting: vi.fn<() => void>(),
        },
      }),
    );
    await findHomeHeading('Good afternoon');

    home.update({ arrival: syncedFolderArrival('/Users/ana/Documents/Beta') });

    expect(saying('status', 'Beta syncs with a cloud brain. Sign in to open it.')).toHaveLength(1);
    expect(saying('status', NOT_A_BRAIN)).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(1);
  });
});

describe('dismissing the notice', () => {
  test.each([
    {
      state: 'with brains',
      brains: [localBrain('wiki', 'Wiki')],
      heading: 'Good afternoon',
      arrival: folderArrival('folder-not-a-brain'),
      message: NOT_A_BRAIN,
    },
    {
      state: 'with no brains',
      brains: [],
      heading: 'Welcome to OpenKnowledge',
      arrival: folderArrival('folder-not-a-brain'),
      message: NOT_A_BRAIN,
    },
    {
      state: "with no brains, as Home's own sign-in line comes back",
      brains: [],
      heading: 'Welcome to OpenKnowledge',
      arrival: syncedFolderArrival(),
      message: SYNCED,
    },
  ])(
    'calls dismissArrival once, and once the notice goes, focus is on the heading, $state',
    async ({ brains, heading, arrival, message }) => {
      const inputs = thisMacHomeInputs({
        brains,
        arrival,
        signIn: {
          waiting: false,
          browserWaiting: false,
          start: vi.fn<() => void>(),
          stopWaiting: vi.fn<() => void>(),
        },
      });
      const home = renderThisMacHome(inputs);
      const title = await findHomeHeading(heading);

      noticeButton('Dismiss', message).focus();
      await userEvent.keyboard('{Enter}');
      expect(inputs.dismissArrival).toHaveBeenCalledExactlyOnceWith();
      home.update({ arrival: null });

      expect(saying('status', message)).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
      expect(document.activeElement).toBe(title);
    },
  );

  test('moves focus to the heading while the list is read, and keeps it on the heading when the list arrives', async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({
        personName: 'Ana',
        brains: null,
        arrival: folderArrival('folder-not-a-brain'),
      }),
    );
    const reading = await findHomeHeading('Good afternoon, Ana');

    noticeButton('Dismiss', NOT_A_BRAIN).focus();
    await userEvent.keyboard('{Enter}');
    home.update({ arrival: null });

    expect(document.activeElement).toBe(reading);

    home.update({ brains: [localBrain('wiki', 'Wiki')] });

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 1, name: 'Good afternoon, Ana' }),
    );
    expect(document.activeElement).not.toBe(reading);
  });
});

describe('focus when the page changes under it', () => {
  test('moves to the heading when brains arrive while focus is on an empty Home card', async () => {
    const home = renderThisMacHome(thisMacHomeInputs({ brains: [] }));
    await findHomeHeading('Welcome to OpenKnowledge');
    page()
      .getByRole('button', { name: /^Open folder/ })
      .focus();

    home.update({ brains: [localBrain('wiki', 'Wiki')] });

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 1, name: 'Good afternoon' }),
    );
  });

  test('returns to New file when the New file picker closes', async () => {
    renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('alpha', 'Alpha')] }));
    await findHomeHeading('Good afternoon');
    const newFile = page().getByRole('button', { name: 'New file' });

    await userEvent.click(newFile);
    await screen.findByRole('dialog', { name: 'New file' });
    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(newFile));
  });

  test('moves to the heading when the New file picker closes after New file has gone', async () => {
    const home = renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('alpha', 'Alpha')] }));
    await findHomeHeading('Good afternoon');

    await userEvent.click(page().getByRole('button', { name: 'New file' }));
    await screen.findByRole('dialog', { name: 'New file' });
    home.update({
      brains: [localBrain('alpha', 'Alpha', { availability: { kind: 'setting_up' } })],
    });
    expect(screen.queryByRole('button', { name: 'New file', hidden: true })).toBeNull();
    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1, name: 'Good afternoon' }),
      ),
    );
  });

  test('moves to the heading of the empty Home when the list empties while the New file picker is open', async () => {
    const home = renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('alpha', 'Alpha')] }));
    await findHomeHeading('Good afternoon');

    await userEvent.click(page().getByRole('button', { name: 'New file' }));
    const dialog = await screen.findByRole('dialog', { name: 'New file' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    home.update({ brains: [] });

    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1, name: 'Welcome to OpenKnowledge' }),
      ),
    );
  });

  test("moves to the heading of the empty Home when the list empties while a brain card's menu is open, and keeps it there after the menu closes", async () => {
    const home = renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('alpha', 'Alpha')] }));
    await findHomeHeading('Good afternoon');

    await userEvent.click(page().getByRole('button', { name: 'More actions for Alpha' }));
    await screen.findByRole('menuitem', { name: 'Settings' });
    const menu = screen.getByRole('menu');
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    home.update({ brains: [] });

    expect(screen.queryByRole('menu')).toBeNull();
    const heading = screen.getByRole('heading', { level: 1, name: 'Welcome to OpenKnowledge' });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    await new Promise((frame) => requestAnimationFrame(frame));
    expect(document.activeElement).toBe(heading);
  });

  test('moves to the heading when the sign-in line goes while it holds focus', async () => {
    const signIn = { waiting: true, browserWaiting: true, start: vi.fn(), stopWaiting: vi.fn() };
    const home = renderThisMacHome(thisMacHomeInputs({ brains: [], signIn }));
    await findHomeHeading('Welcome to OpenKnowledge');
    page().getByRole('button', { name: 'Cancel' }).focus();

    home.update({ signIn: undefined });

    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 1, name: 'Welcome to OpenKnowledge' }),
    );
  });
});

describe('keyboard focus under forced colors', () => {
  async function expectFocusOutlined(control: HTMLElement) {
    await userEvent.keyboard('{Shift}');
    control.focus();
    expect(control.matches(':focus-visible')).toBe(true);
    const style = getComputedStyle(control);
    expect(style.outlineStyle).not.toBe('none');
    expect(Number.parseFloat(style.outlineWidth)).toBeGreaterThanOrEqual(1);
  }

  test("outlines a brain card's more button when it has keyboard focus", async () => {
    await emulateForcedColors('light');
    renderThisMacHome(thisMacHomeInputs({ brains: [localBrain('wiki', 'Wiki')] }));
    await findHomeHeading('Good afternoon');

    await expectFocusOutlined(page().getByRole('button', { name: 'More actions for Wiki' }));
  });

  test("outlines the notice's buttons when they have keyboard focus", async () => {
    await emulateForcedColors('light');
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [localBrain('wiki', 'Wiki')],
        arrival: folderArrival('folder-not-a-brain'),
      }),
    );
    await findHomeHeading('Good afternoon');

    await expectFocusOutlined(noticeButton('Open folder', NOT_A_BRAIN));
    await expectFocusOutlined(noticeButton('Dismiss', NOT_A_BRAIN));
  });

  test('outlines the sign-in link when it has keyboard focus', async () => {
    await emulateForcedColors('light');
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [],
        signIn: {
          waiting: false,
          browserWaiting: false,
          start: vi.fn<() => void>(),
          stopWaiting: vi.fn<() => void>(),
        },
      }),
    );
    await findHomeHeading('Welcome to OpenKnowledge');

    await expectFocusOutlined(page().getByRole('button', { name: 'Sign in' }));
  });
});
