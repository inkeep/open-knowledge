import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { notificationKeys } from '@/notifications/notification-queries';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectHighlighted } from './switcher-search.test-helper';
import {
  expectSwitcherClosed,
  groupNames,
  renderSignedInSwitcher,
  switcherList,
  thisComputerPlace,
} from './this-computer-switchers.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const CORP = {
  id: 'ws_corp',
  name: 'Corp',
  alias: 'corp',
  domain: 'example.com',
};
const NORTHWIND = { workspaceId: 'ws_northwind', alias: 'northwind', name: 'Northwind', files: [] };

async function openSwitcher(name?: string) {
  await userEvent.click(
    await screen.findByRole('button', name === undefined ? { expanded: false } : { name }),
  );
  return switcherList();
}

function markedCurrent(list: HTMLElement) {
  return within(list)
    .getAllByRole('option')
    .filter((option) => option.dataset.current === 'true')
    .map((option) => option.textContent);
}

function glyphOf(element: HTMLElement) {
  const glyph = element.querySelector('[aria-hidden="true"]');
  if (!(glyph instanceof HTMLElement)) throw new Error('no glyph in the element');
  return glyph;
}

function unreadDotOf(element: HTMLElement) {
  return glyphOf(element).querySelector<HTMLElement>('[data-slot="avatar-badge"]');
}

async function openLoadedSwitcher(button: HTMLElement) {
  button.focus();
  await userEvent.keyboard('{Enter}');
  const list = await switcherList();
  await within(list).findByRole('option', { name: /Docs/ });
  return list;
}

async function closeSwitcher() {
  await userEvent.keyboard('{Escape}');
  await expectSwitcherClosed();
}

test("the Cloud web's switcher, handed nothing for this computer, lists only workspaces", async () => {
  onTestFinished(() => {
    try {
      cleanupCloudWeb();
    } finally {
      localStorage.clear();
      sessionStorage.clear();
    }
  });
  renderCloudWebAt('/acme', { workspaces: [ACME, DOCS] });
  const list = await openSwitcher('Workspace: Acme. Switch workspace');
  await within(list).findByRole('option', { name: /Docs/ });

  expect(within(list).getByRole('listbox', { name: 'Your workspaces' })).toBeTruthy();
  expect(groupNames(list)).toEqual(['Your workspaces', '']);
});

test('signed in, this computer is listed under Local only after Your workspaces and Shared with you, before Join or create workspace, with no unread dot of its own', async () => {
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS], companyWorkspaces: [CORP] },
    currentAlias: ACME.alias,
    guests: [NORTHWIND],
    unread: new Map([[DOCS.workspaceId, 2]]),
    thisComputer: thisComputerPlace(),
  });
  const list = await openSwitcher(
    'Workspace: Acme. Other workspaces have unread notifications, and workspaces are available to join. Switch workspace',
  );
  const join = await within(list).findByRole('option', {
    name: 'Join or create workspace 1 available',
  });

  expect(groupNames(list)).toEqual(['Your workspaces', 'Shared with you', 'Local only', '']);
  const thisMac = within(within(list).getByRole('group', { name: 'Local only' })).getByRole(
    'option',
  );
  expect(thisMac.textContent).toBe('This Mac');
  expect(thisMac.compareDocumentPosition(join) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(list).getByRole('option', { name: /Docs/ }).textContent).toContain(
    'Unread notifications',
  );
});

test('signed in with only shared workspaces, this computer comes after Shared with you, then Create workspace', async () => {
  renderSignedInSwitcher({
    api: { workspaces: [] },
    guests: [NORTHWIND],
    thisComputer: thisComputerPlace(),
  });
  const list = await openSwitcher();
  await within(list).findByRole('option', { name: 'Create workspace' });

  expect(groupNames(list)).toEqual(['Shared with you', 'Local only', '']);
});

test('signed in with no workspace, this computer comes first under Local only, then Create workspace', async () => {
  renderSignedInSwitcher({
    api: { workspaces: [] },
    thisComputer: thisComputerPlace({ current: true }),
  });
  const list = await openSwitcher();
  await within(list).findByRole('option', { name: 'Create workspace' });

  expect(groupNames(list)).toEqual(['Local only', '']);
  expect(
    within(list)
      .getAllByRole('option')
      .map((option) => option.textContent),
  ).toEqual(['This MacCurrent place', 'Create workspace']);
});

test('when this computer is the current place, only its row is marked current, in words that never call it a workspace', async () => {
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS] },
    thisComputer: thisComputerPlace({ current: true }),
  });
  const list = await openSwitcher();
  await within(list).findByRole('option', { name: /Docs/ });

  const marked = markedCurrent(list);
  expect(marked).toEqual(['This MacCurrent place']);
  expect(marked[0]).not.toMatch(/workspace/i);
  expect(within(list).queryByRole('listbox', { name: 'Your workspaces' })).toBeNull();
  expect(within(list).getByRole('listbox', { name: 'Switch workspace' })).toBeTruthy();
});

test("while a workspace is current, its row and the button keep today's marks and names, and this computer's row is not marked", async () => {
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS] },
    currentAlias: ACME.alias,
    thisComputer: thisComputerPlace(),
  });
  const list = await openSwitcher('Workspace: Acme. Switch workspace');
  await within(list).findByRole('option', { name: 'This Mac' });

  const marked = markedCurrent(list);
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain('Acme');
  expect(marked[0]).toContain('Current workspace');
});

test.each([
  { place: 'another place', outcome: 'opens this computer', current: false, opens: 1 },
  { place: 'the current place', outcome: 'opens nothing', current: true, opens: 0 },
])(
  'choosing this computer while it is $place closes the menu and $outcome',
  async ({ current, opens }) => {
    const thisComputer = thisComputerPlace({ current });
    renderSignedInSwitcher({ api: { workspaces: [ACME] }, thisComputer });
    const list = await openSwitcher();

    await userEvent.click(await within(list).findByRole('option', { name: /This Mac/ }));

    await expectSwitcherClosed();
    expect(thisComputer.open).toHaveBeenCalledTimes(opens);
  },
);

test('while the workspaces load, this computer is listed in a list that is not marked busy and opens from the keyboard, and the workspaces say they are loading', async () => {
  const thisComputer = thisComputerPlace();
  let release = () => {};
  renderSignedInSwitcher({
    api: { workspaces: [ACME] },
    prepare: (fake) => {
      release = fake.hold('workspaces.list').release;
    },
    thisComputer,
  });
  onTestFinished(() => release());
  const list = await openSwitcher();

  await expectHighlighted(list, 'This Mac');
  expect(within(list).getByRole('listbox').getAttribute('aria-busy')).not.toBe('true');
  expect(
    within(list)
      .getAllByRole('status')
      .map((status) => status.textContent),
  ).toContain('Loading');
  await userEvent.keyboard('{Enter}');

  await expectSwitcherClosed();
  expect(thisComputer.open).toHaveBeenCalledTimes(1);
});

test('when the workspaces cannot be loaded, this computer is still listed beside the failure and opens', async () => {
  const thisComputer = thisComputerPlace();
  renderSignedInSwitcher({
    api: { workspaces: [ACME] },
    prepare: (fake) => fake.failEvery('workspaces.list', { status: 403 }),
    thisComputer,
  });
  const list = await openSwitcher();

  await within(list).findByText("Couldn't load workspaces.");
  expect(within(list).getByRole('button', { name: 'Try again' })).toBeTruthy();
  await userEvent.click(within(list).getByRole('option', { name: 'This Mac' }));

  await expectSwitcherClosed();
  expect(thisComputer.open).toHaveBeenCalledTimes(1);
});

test.each(['expanded', 'collapsed'] as const)(
  'in the %s sidebar, this computer is reached and chosen from the keyboard',
  async (rail) => {
    const thisComputer = thisComputerPlace();
    renderSignedInSwitcher({
      api: { workspaces: [ACME, DOCS] },
      currentAlias: ACME.alias,
      thisComputer,
      collapsed: rail === 'collapsed',
    });
    (await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' })).focus();
    await userEvent.keyboard('{Enter}');
    const list = await switcherList();

    await expectHighlighted(list, /Acme/);
    await userEvent.keyboard('{ArrowDown}');
    await expectHighlighted(list, /Docs/);
    await userEvent.keyboard('{ArrowDown}');
    await expectHighlighted(list, 'This Mac');
    await userEvent.keyboard('{Enter}');

    await expectSwitcherClosed();
    expect(thisComputer.open).toHaveBeenCalledTimes(1);
  },
);

test.each(['expanded', 'collapsed'] as const)(
  "in the %s sidebar, while this computer is the current place, the button shows its glyph and label where a workspace's would be",
  async (rail) => {
    renderSignedInSwitcher({
      api: { workspaces: [ACME, DOCS] },
      thisComputer: thisComputerPlace({ current: true }),
      collapsed: rail === 'collapsed',
    });
    const button = await screen.findByRole('button', { name: 'This Mac. Switch workspace' });
    const list = await openLoadedSwitcher(button);

    expect(button.textContent).toBe('This Mac');
    const rowIcon = glyphOf(within(list).getByRole('option', { name: /This Mac/ })).querySelector(
      'svg',
    );
    expect(rowIcon).not.toBeNull();
    expect(glyphOf(button).querySelector('svg')?.outerHTML).toBe(rowIcon?.outerHTML);
  },
);

test('while the workspaces load, the button already shows and names this computer as the current place, with the unread notifications counted elsewhere', async () => {
  let release = () => {};
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS] },
    prepare: (fake) => {
      release = fake.hold('workspaces.list').release;
    },
    thisComputer: thisComputerPlace({ current: true }),
    unread: new Map([[DOCS.workspaceId, 2]]),
  });
  onTestFinished(() => release());

  const button = await screen.findByRole('button', {
    name: 'This Mac. Other workspaces have unread notifications. Switch workspace',
  });
  expect(button.textContent).toBe('This Mac');
});

test.each([
  {
    place: 'this computer, with unread in another workspace',
    current: true,
    unread: new Map([[DOCS.workspaceId, 2]]),
    name: 'This Mac. Other workspaces have unread notifications. Switch workspace',
    text: 'This Mac',
  },
  {
    place: 'this computer, with nothing unread',
    current: true,
    unread: new Map<string, number>(),
    name: 'This Mac. Switch workspace',
    text: 'This Mac',
  },
  {
    place: 'neither this computer nor a workspace',
    current: false,
    unread: new Map<string, number>(),
    name: 'Choose a workspace',
    text: '?Choose a workspace',
  },
])(
  'once the workspaces load, with the current place $place, the button is named "$name"',
  async ({ current, unread, name, text }) => {
    renderSignedInSwitcher({
      api: { workspaces: [ACME, DOCS] },
      thisComputer: thisComputerPlace({ current }),
      unread,
    });
    await openLoadedSwitcher(await screen.findByRole('button', { expanded: false }));
    await closeSwitcher();

    const button = screen.getByRole('button', { name });
    expect(button.textContent).toBe(text);
  },
);

describe('look', () => {
  withAppStylesheet();

  test.each([
    {
      case: 'another workspace has unread',
      unread: new Map([[DOCS.workspaceId, 2]]),
      name: 'This Mac. Other workspaces have unread notifications. Switch workspace',
      dot: true,
    },
    {
      case: 'no workspace has unread',
      unread: new Map<string, number>(),
      name: 'This Mac. Switch workspace',
      dot: false,
    },
  ])(
    "while this computer is the current place and $case, the button's glyph shows the unread dot only then, and this computer's row never does",
    async ({ unread, name, dot }) => {
      notifyManager.setScheduler(queueMicrotask);
      onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
      const { client } = renderSignedInSwitcher({
        api: { workspaces: [ACME, DOCS] },
        thisComputer: thisComputerPlace({ current: true }),
        unread,
      });
      const button = await screen.findByRole('button', { name });
      const list = await openLoadedSwitcher(button);
      const docs = within(list).getByRole('option', { name: /Docs/ });
      if (dot) await waitFor(() => expect(docs.textContent).toContain('Unread notifications'));
      else
        await waitFor(() =>
          expect(
            client.getQueryData(
              notificationKeys(SETTINGS_API_ACCOUNT.userId).unreadCount(DOCS.workspaceId),
            ),
          ).toBe(0),
        );

      const shown = unreadDotOf(button)?.getBoundingClientRect();
      expect(shown !== undefined && shown.width > 0 && shown.height > 0).toBe(dot);
      expect(docs.textContent?.includes('Unread')).toBe(dot);
      expect(unreadDotOf(within(list).getByRole('option', { name: /This Mac/ }))).toBeNull();
    },
  );

  test("right to left, the button's glyph for this computer sits after its name", async () => {
    document.documentElement.dir = 'rtl';
    onTestFinished(() => document.documentElement.removeAttribute('dir'));
    renderSignedInSwitcher({
      api: { workspaces: [ACME] },
      thisComputer: thisComputerPlace({ current: true }),
    });
    const button = await screen.findByRole('button', { name: 'This Mac. Switch workspace' });

    expect(glyphOf(button).getBoundingClientRect().left).toBeGreaterThan(
      within(button).getByText('This Mac').getBoundingClientRect().left,
    );
  });

  test('a long name for this computer is cut short inside the button', async () => {
    const label =
      'This computer, in a language whose name for it runs far wider than the sidebar is';
    renderSignedInSwitcher({
      api: { workspaces: [ACME] },
      thisComputer: thisComputerPlace({ current: true, label }),
    });
    const button = await screen.findByRole('button', { name: `${label}. Switch workspace` });

    const name = within(button).getByText(label);
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      button.getBoundingClientRect().right,
    );
    expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
  });
});
