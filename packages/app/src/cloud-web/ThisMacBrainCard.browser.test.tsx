import type { LocalBrainAvailability } from '@inkeep/openknowledge-core/local-api';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { resetBrainSwitchForTests } from './brain-switch';
import {
  localBrain,
  renderThisMacHome,
  THIS_MAC_HOME_PATH,
  thisMacHomeInputs,
} from './this-mac-home.test-helper';
import type { RevealBrainFolder, ThisMacHomeInputs } from './this-mac-home-inputs';

afterEach(() => {
  toast.clearAll();
  resetBrainSwitchForTests();
});

async function findCard(name: string): Promise<HTMLElement> {
  const link = await screen.findByRole('link', { name });
  const card = link.closest('li');
  if (card === null) throw new Error(`the link ${name} is not inside a card`);
  return card;
}

function moreButton(name: string) {
  return screen.getByRole('button', { name: `More actions for ${name}` });
}

async function findMenuItems(): Promise<string[]> {
  const menu = await screen.findByRole('menu');
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '');
}

async function findMenuGroups(): Promise<string[][]> {
  const menu = await screen.findByRole('menu');
  const groups: string[][] = [[]];
  for (const node of menu.querySelectorAll('[role="menuitem"], [role="separator"]')) {
    if (node.getAttribute('role') === 'separator') groups.push([]);
    else groups.at(-1)?.push(node.textContent ?? '');
  }
  return groups;
}

async function closeMenu() {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
}

function opacityOf(element: HTMLElement): string {
  return getComputedStyle(element).opacity;
}

function recordClicks() {
  const defaultPrevented: boolean[] = [];
  const onClick = (event: MouseEvent) => {
    defaultPrevented.push(event.defaultPrevented);
    event.preventDefault();
  };
  document.addEventListener('click', onClick);
  onTestFinished(() => document.removeEventListener('click', onClick));
  return defaultPrevented;
}

function renderOneBrain(
  overrides: Partial<ThisMacHomeInputs> = {},
  brain = localBrain('wiki', 'Wiki'),
) {
  const inputs = thisMacHomeInputs({ brains: [brain], ...overrides });
  return { inputs, ...renderThisMacHome(inputs) };
}

describe("a brain's card", () => {
  test.each<{ label: string; availability: LocalBrainAvailability; badge: string | null }>([
    {
      label: 'with an unfamiliar status',
      availability: { kind: 'unknown', raw: { kind: 'archived' } },
      badge: 'Unavailable',
    },
    { label: 'available', availability: { kind: 'available' }, badge: null },
    { label: 'whose check did not answer', availability: { kind: 'unchecked' }, badge: null },
    {
      label: 'whose check did not answer on an older host',
      availability: { kind: 'unknown', raw: { kind: 'unknown' } },
      badge: null,
    },
    {
      label: 'whose first import stopped',
      availability: { kind: 'setup_incomplete' },
      badge: null,
    },
    { label: 'being set up', availability: { kind: 'setting_up' }, badge: 'Setting up' },
    {
      label: 'whose folder is missing',
      availability: { kind: 'unavailable', reason: 'folder-missing' },
      badge: 'Not found',
    },
    {
      label: 'changed by a newer version',
      availability: { kind: 'unavailable', reason: 'newer-version' },
      badge: 'Unavailable',
    },
    {
      label: 'whose record cannot be read',
      availability: { kind: 'unavailable', reason: 'damaged' },
      badge: 'Unavailable',
    },
    {
      label: 'unavailable for a reason this version does not know',
      availability: { kind: 'unavailable', reason: 'a-later-reason' },
      badge: 'Unavailable',
    },
  ])(
    'a brain $label carries the badge $badge, and a click on its card opens it',
    async ({ availability, badge }) => {
      const { inputs } = renderOneBrain({}, localBrain('wiki', 'Wiki', { availability }));
      const card = await findCard('Wiki');
      const clicks = recordClicks();

      expect(card.querySelector('[data-slot="badge"]')?.textContent ?? null).toBe(badge);
      const link = within(card).getByRole('link', { name: 'Wiki' });
      expect(link).toHaveAttribute('href', `${THIS_MAC_HOME_PATH}/wiki/`);
      await userEvent.click(link);

      expect(inputs.openBrain).toHaveBeenCalledExactlyOnceWith('wiki');
      expect(clicks).toEqual([true]);
    },
  );

  test('leaves a click with a modifier key to the link', async () => {
    const { inputs } = renderOneBrain();
    const card = await findCard('Wiki');
    const clicks = recordClicks();

    await userEvent.click(within(card).getByRole('link', { name: 'Wiki' }), {
      modifiers: ['ControlOrMeta'],
    });

    expect(clicks).toEqual([false]);
    expect(inputs.openBrain).not.toHaveBeenCalled();
  });

  test("shows the folder's path, with ~ for this computer's home folder, and the full path on hover", async () => {
    const home = renderThisMacHome(
      thisMacHomeInputs({
        brains: [
          localBrain('wiki', 'Wiki', { folder: '/Users/ana/Documents/wiki' }),
          localBrain('home', 'Home folder', { folder: '/Users/ana' }),
          localBrain('notes', 'Notes', { folder: '/Users/anabelle/notes' }),
        ],
      }),
    );
    const wiki = await findCard('Wiki');

    const shown = within(wiki).getByText('~/Documents/wiki');
    expect(shown).toHaveAttribute('title', '/Users/ana/Documents/wiki');
    expect(shown).toHaveAttribute('dir', 'ltr');
    expect(within(await findCard('Home folder')).getByText('~')).toHaveAttribute(
      'title',
      '/Users/ana',
    );
    expect(within(await findCard('Notes')).getByText('/Users/anabelle/notes')).toBeVisible();

    home.update({ homeDirectory: null });

    expect(within(wiki).getByText('/Users/ana/Documents/wiki')).toBeVisible();
  });

  test('shows no path for a brain with no folder', async () => {
    renderOneBrain(
      {},
      localBrain('wiki', 'Wiki', {
        folder: null,
        availability: { kind: 'unavailable', reason: 'damaged' },
      }),
    );
    const card = await findCard('Wiki');

    expect(card.textContent).toBe('WWikiUnavailableNot opened yet');
  });

  test('shows the description under the name, and nothing for a brain with none', async () => {
    renderThisMacHome(
      thisMacHomeInputs({
        brains: [
          localBrain('wiki', 'Wiki', {
            folder: null,
            description: 'Runbooks for the payments team',
          }),
          localBrain('notes', 'Notes', { folder: null }),
        ],
      }),
    );
    const wiki = await findCard('Wiki');
    const notes = await findCard('Notes');

    expect(within(wiki).getByText('Runbooks for the payments team')).toBeVisible();
    expect(wiki.textContent).toBe('WWikiRunbooks for the payments teamNot opened yet');
    expect(notes.textContent).toBe('NNotesNot opened yet');
  });
});

describe("a brain's menu", () => {
  test('opens by right-click on the card and from the more button, with the same items', async () => {
    renderOneBrain();
    const card = await findCard('Wiki');

    await userEvent.click(card, { button: 'right' });
    expect(await findMenuItems()).toEqual([
      'Settings',
      'Reveal in Finder',
      'Copy path',
      'Open in New Window',
    ]);
    await closeMenu();
    await userEvent.click(moreButton('Wiki'));

    expect(await findMenuItems()).toEqual([
      'Settings',
      'Reveal in Finder',
      'Copy path',
      'Open in New Window',
    ]);
  });

  test("puts its more button after the card's link in Tab order, and shows it on hover, on keyboard focus and while its menu is open", async () => {
    renderOneBrain();
    const card = await findCard('Wiki');
    const more = moreButton('Wiki');
    const heading = screen.getByRole('heading', { level: 1 });
    await userEvent.hover(heading);
    await waitFor(() => expect(opacityOf(more)).toBe('0'));

    await userEvent.hover(card);
    await waitFor(() => expect(opacityOf(more)).toBe('1'));
    await userEvent.hover(heading);
    await waitFor(() => expect(opacityOf(more)).toBe('0'));

    screen.getByRole('button', { name: 'Open file' }).focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(within(card).getByRole('link', { name: 'Wiki' }));
    await waitFor(() => expect(opacityOf(more)).toBe('1'));
    await userEvent.tab();
    expect(document.activeElement).toBe(more);

    await userEvent.keyboard('{Enter}');
    await screen.findByRole('menu');
    expect(card.contains(document.activeElement)).toBe(false);
    await waitFor(() => expect(opacityOf(more)).toBe('1'));
  });

  test.each<{
    case: string;
    inputs: Partial<ThisMacHomeInputs>;
    brain: Parameters<typeof localBrain>[2];
    groups: string[][];
  }>([
    {
      case: 'every item',
      inputs: {},
      brain: {},
      groups: [['Settings'], ['Reveal in Finder', 'Copy path'], ['Open in New Window']],
    },
    {
      case: 'Copy path and Delete brain when the folder cannot be found',
      inputs: {},
      brain: { availability: { kind: 'unavailable', reason: 'folder-missing' } },
      groups: [['Copy path'], ['Delete brain']],
    },
    {
      case: 'only Copy path when the folder cannot be found and the page cannot delete',
      inputs: { deleteMissingBrain: undefined },
      brain: { availability: { kind: 'unavailable', reason: 'folder-missing' } },
      groups: [['Copy path']],
    },
    {
      case: 'no Reveal and no Copy path for a brain with no folder',
      inputs: {},
      brain: { folder: null, availability: { kind: 'unavailable', reason: 'damaged' } },
      groups: [['Settings', 'Open in New Window']],
    },
    {
      case: 'no item for an action the page was not handed',
      inputs: { revealBrainFolder: undefined, openInNewWindow: undefined },
      brain: {},
      groups: [['Settings'], ['Copy path']],
    },
    {
      case: "Reveal in the system's own words",
      inputs: { platform: 'win32' },
      brain: {},
      groups: [['Settings'], ['Reveal in File Explorer', 'Copy path'], ['Open in New Window']],
    },
    {
      case: 'every item for a brain still being set up',
      inputs: {},
      brain: { availability: { kind: 'setting_up' } },
      groups: [['Settings'], ['Reveal in Finder', 'Copy path'], ['Open in New Window']],
    },
  ])('holds $case', async ({ inputs, brain, groups }) => {
    renderOneBrain(inputs, localBrain('wiki', 'Wiki', brain));
    await findCard('Wiki');

    await userEvent.click(moreButton('Wiki'));

    expect(await findMenuGroups()).toEqual(groups);
  });

  test("Open in New Window and Settings call what the page was handed with the brain's id", async () => {
    const { inputs } = renderOneBrain();
    const card = await findCard('Wiki');

    await userEvent.click(card, { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open in New Window' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.click(moreButton('Wiki'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));

    expect(inputs.openInNewWindow).toHaveBeenCalledExactlyOnceWith('wiki');
    expect(inputs.openBrainSettings).toHaveBeenCalledExactlyOnceWith('wiki');
    expect(inputs.openBrain).not.toHaveBeenCalled();
  });

  test("Reveal in Finder hands over the brain's id, shows nothing once the folder is revealed, and says so when the folder cannot be found", async () => {
    const revealBrainFolder = vi
      .fn<RevealBrainFolder>()
      .mockResolvedValueOnce('revealed')
      .mockResolvedValueOnce('not-found');
    renderOneBrain({ revealBrainFolder });
    const card = await findCard('Wiki');

    await userEvent.click(card, { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.click(moreButton('Wiki'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

    expect(revealBrainFolder.mock.calls).toEqual([['wiki'], ['wiki']]);
    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't find the folder for Wiki.", description: null },
      ]),
    );
  });

  test("Copy path puts the folder's full path on the clipboard and says so", async () => {
    await commands.writeSystemClipboard('Copied earlier');
    renderOneBrain({}, localBrain('wiki', 'Wiki', { folder: '/Users/ana/Documents/wiki' }));
    const card = await findCard('Wiki');

    await userEvent.click(card, { button: 'right' });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy path' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Full path copied', description: '/Users/ana/Documents/wiki' },
      ]),
    );
    expect((await commands.readSystemClipboard()).text).toBe('/Users/ana/Documents/wiki');
  });
});
