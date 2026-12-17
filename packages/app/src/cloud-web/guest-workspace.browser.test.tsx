import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake, SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const REVIEW_CREW = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
const GLOBEX = { workspaceId: 'ws_globex', alias: 'globex', name: 'Globex' };

function sharedFile(title: string, workspace = REVIEW_CREW) {
  return {
    id: `00000000-0000-4000-8000-${title.length.toString().padStart(12, '0')}`,
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
    title,
    sharedBy: {
      userId: 'user-sharer',
      name: 'lead@review.test',
      image: null,
      email: 'sharer@example.test',
    },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspace,
    url: `https://example.com/${workspace.alias}/handbook/~/guides/${title}`,
  };
}

function memberOfAcmeSharedWith(
  ...pages: readonly (readonly ReturnType<typeof sharedFile>[])[]
): SettingsApiOptions {
  return { workspaces: [ACME], brains: [], sharedFilePages: pages };
}

const CEDAR_EAST = sharedFile('east-guide', {
  workspaceId: 'ws_cedar_east',
  alias: 'cedar-2',
  name: 'Cedar',
});
const CEDAR_WEST = sharedFile('west-handbook', {
  workspaceId: 'ws_cedar_west',
  alias: 'cedar-3',
  name: 'Cedar',
});
const SAME_NAMED_GUEST_FILES = [CEDAR_EAST, CEDAR_WEST];

async function openGuestGroupFromAcme() {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
  );
  return within(await screen.findByRole('group', { name: 'Shared with you' }));
}

function optionForWorkspace(options: readonly HTMLElement[], alias: string) {
  const option = options.find(
    (row) => row instanceof HTMLAnchorElement && row.pathname.split('/')[1] === alias,
  );
  assert(option, `The picker offers a destination in /${alias}`);
  return option;
}

function expectGuestDestination(label: HTMLElement, alias: string) {
  const otherAlias =
    alias === CEDAR_EAST.workspace.alias ? CEDAR_WEST.workspace.alias : CEDAR_EAST.workspace.alias;
  expect.soft(label.innerText, `Visible label for /${alias}`).toContain(alias);
  expect.soft(label, `Accessible name for /${alias}`).toHaveAccessibleName(new RegExp(alias));
  expect.soft(label.innerText, `Visible label for /${alias}`).not.toContain(otherAlias);
  expect
    .soft(label, `Accessible name for /${alias}`)
    .not.toHaveAccessibleName(new RegExp(otherAlias));
}

afterEach(cleanupCloudWeb);

describe('guest workspaces', () => {
  test('a workspace that shared files with a non-member opens as its guest Home', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq'), sharedFile('welcome-guide')]),
    );
    await shell.shownAt('/review-crew');

    await screen.findByText(
      (_, element) =>
        element?.textContent ===
        "You're a guest in Review Crew. You see only what's shared with you.",
      { selector: 'p' },
    );
    const cards = within(await screen.findByRole('region', { name: 'Shared with you' }));
    expect(cards.getByRole('link', { name: 'pricing-faq' }).getAttribute('href')).toBe(
      '/review-crew/handbook/~/guides/pricing-faq',
    );
    expect(cards.getByRole('link', { name: 'welcome-guide' })).toBeTruthy();
  });

  test('the switcher names the guest workspace and lists it under Shared with you', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');

    const trigger = await screen.findByRole('button', {
      name: 'Workspace: Review Crew, as a guest. Switch workspace',
    });
    await userEvent.click(trigger);
    const group = await screen.findByRole('group', { name: 'Shared with you' });
    const guest = within(group).getByRole('menuitem', { name: /Review Crew/ });
    expect(guest.dataset.current).toBe('true');
    expect(guest.textContent).toContain('Current workspace');
    expect(screen.getByRole('menuitem', { name: /Acme/ }).dataset.current).toBeUndefined();
  });

  test('a member workspace Home shows no files shared from other workspaces', async () => {
    const shell = renderCloudWebAt('/acme', memberOfAcmeSharedWith([sharedFile('pricing-faq')]));
    await shell.shownAt('/acme');

    await userEvent.click(await screen.findByRole('button', { name: /Workspace: Acme/ }));
    await screen.findByRole('group', { name: 'Shared with you' });
    await screen.findByRole('heading', { level: 1, hidden: true });
    expect(screen.queryByRole('region', { name: 'Shared with you' })).toBeNull();
  });

  test('a guest workspace whose files are only on a later page of shared files is still listed', async () => {
    const shell = renderCloudWebAt(
      '/acme',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')], [], [sharedFile('partner-api', GLOBEX)]),
    );
    await shell.shownAt('/acme');

    await userEvent.click(await screen.findByRole('button', { name: /Workspace: Acme/ }));
    const group = await screen.findByRole('group', { name: 'Shared with you' });
    await waitFor(() =>
      expect(within(group).getByRole('menuitem', { name: /Globex/ })).toBeTruthy(),
    );
    expect(within(group).getByRole('menuitem', { name: /Review Crew/ })).toBeTruthy();
  });

  test('opening a file that is no longer shared shows the no-access page and reads Shared with you again', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    const cards = within(await screen.findByRole('region', { name: 'Shared with you' }));
    const card = await cards.findByRole('link', { name: 'pricing-faq' });
    const sharedFileReads = () =>
      shell.fake.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list').length;
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const before = sharedFileReads();
    shell.fake.sharedFilePages = [[]];

    await userEvent.click(card);

    await screen.findByText("This page isn't available");
    await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(
        queryClient
          .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
          .flatMap(([, data]) => (data === undefined ? [] : [data])),
      ).toEqual([{ items: [] }]),
    );
  });

  test('a refusal that lands while the first read of Shared with you is on its way reads the list again once that read ends', async () => {
    const firstRead: ReturnType<SettingsApiFake['hold']>[] = [];
    const shell = renderCloudWebAt(
      '/acme',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
      undefined,
      (fake) => {
        firstRead.push(fake.hold('me.sharedDocuments.list'));
      },
    );
    const [held] = firstRead;
    assert(held, 'the first read of Shared with you is held');
    await held.reached;
    shell.fake.sharedFilePages = [[]];

    act(() => shell.router.history.push('/review-crew/handbook/~/guides/pricing-faq'));
    await screen.findByText("This page isn't available");
    held.release();

    await waitFor(() =>
      expect(
        queryClient
          .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
          .flatMap(([, data]) => (data === undefined ? [] : [data])),
      ).toEqual([{ items: [] }]),
    );
  });

  test('a guest Home whose last file is unshared says so and keeps the workspace in the switcher', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    await screen.findByRole('region', { name: 'Shared with you' });

    shell.fake.sharedFilePages = [[]];
    await queryClient.invalidateQueries({
      predicate: (query) => query.queryKey.includes('shared-files'),
    });

    const empty = await screen.findByText(
      (_, element) => element?.textContent === "Nothing's shared with you in Review Crew anymore",
      { selector: 'p' },
    );
    expect(empty.closest('[role="status"]')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Workspace: Review Crew, as a guest. Switch workspace' }),
    ).toBeTruthy();
  });
});

describe('same-named workspaces in the switcher', () => {
  test('each guest option identifies the destination it opens', async () => {
    renderCloudWebAt('/acme', memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
    const guests = await openGuestGroupFromAcme();

    const options = await guests.findAllByRole('menuitem', { name: /Cedar/ });
    expect(options).toHaveLength(2);
    for (const {
      workspace: { alias },
    } of SAME_NAMED_GUEST_FILES) {
      expectGuestDestination(optionForWorkspace(options, alias), alias);
    }
  });

  test.each(SAME_NAMED_GUEST_FILES)(
    'the switcher button identifies the selected guest workspace for $title',
    async ({ workspace: { alias }, title, path }) => {
      const home = `/${alias}`;
      const shell = renderCloudWebAt(home, memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
      await shell.shownAt(home);
      const cards = within(await screen.findByRole('region', { name: 'Shared with you' }));
      expect(await cards.findByRole('link', { name: title })).toHaveAttribute('href', path);

      const trigger = await screen.findByRole('button', { name: /Switch workspace/ });
      expectGuestDestination(trigger, alias);
    },
  );

  test('the selected workspace visibly identifies the guest role', async () => {
    const home = `/${CEDAR_EAST.workspace.alias}`;
    const shell = renderCloudWebAt(home, memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
    await shell.shownAt(home);
    const cards = within(await screen.findByRole('region', { name: 'Shared with you' }));
    await cards.findByRole('link', { name: CEDAR_EAST.title });

    const trigger = await screen.findByRole('button', {
      name: /Cedar.*as a guest.*Switch workspace/i,
    });
    expect(trigger.innerText).toMatch(/\bguest\b/i);
  });

  test('member aliases and mixed member and guest groups distinguish their destinations', async () => {
    renderCloudWebAt('/acme', {
      ...memberOfAcmeSharedWith([CEDAR_EAST]),
      workspaces: [
        ACME,
        { workspaceId: 'ws_cedar', alias: 'cedar', name: 'Cedar' },
        { workspaceId: 'ws_willow', alias: 'willow', name: 'Willow' },
        { workspaceId: 'ws_willow_other', alias: 'willow-2', name: 'Willow' },
      ],
    });
    const guests = await openGuestGroupFromAcme();
    const members = within(await screen.findByRole('group', { name: 'Your workspaces' }));

    const willows = await members.findAllByRole('menuitem', { name: /Willow/ });
    expect(willows).toHaveLength(2);
    for (const alias of ['willow', 'willow-2']) {
      const option = optionForWorkspace(willows, alias);
      const identifier = new RegExp(`\\s${alias}(?:\\s|$)`);
      expect.soft(option.innerText, `Visible label for /${alias}`).toMatch(identifier);
      expect.soft(option, `Accessible name for /${alias}`).toHaveAccessibleName(identifier);
    }

    expect(await members.findByRole('menuitem', { name: /Cedar/ })).not.toHaveAccessibleName(
      /Guest/,
    );
    const guest = await guests.findByRole('menuitem', { name: /Cedar.*Guest/i });
    expect(guest.innerText).toMatch(/Guest/i);
    expect.soft(guest.innerText).not.toContain(CEDAR_EAST.workspace.alias);
    expect.soft(guest).not.toHaveAccessibleName(/cedar-2/);
  });
});

describe('reading Shared with you', () => {
  test('a reread reads every page again and shows a file shared on a later page', async () => {
    const shell = renderCloudWebAt('/review-crew', {
      ...memberOfAcmeSharedWith([sharedFile('pricing-faq')], [sharedFile('welcome-guide')]),
    });
    await shell.shownAt('/review-crew');
    const cards = within(await screen.findByRole('region', { name: 'Shared with you' }));
    await waitFor(() => expect(cards.getByRole('link', { name: 'welcome-guide' })).toBeTruthy());
    shell.fake.sharedFilePages = [
      [sharedFile('pricing-faq')],
      [sharedFile('welcome-guide'), sharedFile('partner-onboarding')],
    ];

    await queryClient.refetchQueries({
      predicate: ({ queryKey }) => queryKey.includes('shared-files'),
    });

    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Shared with you' })).getByRole('link', {
          name: 'partner-onboarding',
        }),
      ).toBeTruthy(),
    );
  });
});

describe('a guest in settings', () => {
  test('a workspace settings address shows that page refused, and no other workspace page is offered', async () => {
    const shell = renderCloudWebAt(
      '/review-crew/~/settings/storage',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew/~/settings/storage');

    await screen.findByText("You don't have access to this page");
    expect(
      screen.getByText(
        (_, element) =>
          element?.textContent ===
          'To see this page, ask an owner or admin of Review Crew to add you as a member.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe(
      '/review-crew',
    );
    const workspacePages = within(
      await screen.findByRole('list', { name: 'Workspace', exact: true }),
    );
    expect(workspacePages.getByRole('link', { name: 'Storage' })).toBeTruthy();
    expect(workspacePages.queryByRole('link', { name: 'Brains' })).toBeNull();
  });

  test('Settings from the account menu offers the user pages and no workspace page', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    await screen.findByText(
      (_, element) =>
        element?.textContent ===
        "You're a guest in Review Crew. You see only what's shared with you.",
      { selector: 'p' },
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Account menu for Sam' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    await shell.shownAt('/~/account/profile');

    await screen.findByRole('link', { name: 'Appearance and editing' });
    expect(screen.queryByRole('link', { name: 'Brains' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Storage' })).toBeNull();
  });

  test("a brain's old settings address opens no brain settings for a guest who cannot open the brain", async () => {
    const shell = renderCloudWebAt(
      '/review-crew/handbook/~/settings/general',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew/handbook/');

    expect(shell.router.state.location.searchStr).toBe('?settings=general');
    expect(await screen.findByText("This brain isn't available")).toBeVisible();
    await expect.element(page.getByRole('dialog', { name: 'General' })).not.toBeInTheDocument();
  });

  test('a workspace settings address offers a retry when the files shared with them could not be read', async () => {
    const shell = renderCloudWebAt(
      '/review-crew/~/settings/storage',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
      undefined,
      (fake) => fake.failNext('me.sharedDocuments.list', { status: 403 }),
    );
    await shell.shownAt('/review-crew/~/settings/storage');

    await screen.findByText("Files shared with you couldn't be loaded.");
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText("You don't have access to this page");
  });
});
