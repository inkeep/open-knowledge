import { LAUNCH_TRIAL_ENDS_AT } from '@inkeep/openknowledge-core/public-api-values';
import { MutationObserver, type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { billingTrialChangeOptions } from '@/lib/data/billing-trial-actions';
import { brainActionOptions, brainDeletion } from '@/lib/data/brain-actions';
import { createQueryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiPrivateBrainSeed,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { createSameOriginSettingsWriteHost } from '@/lib/data/settings-write-host.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SettingsStorage } from './SettingsStorage';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';

const GB = 1_000_000_000;
const MB = 1_000_000;
const WORKSPACE_ID = 'wsp_acme';
const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const BILLING = '/acme/~/settings/billing';
const SALES = 'mailto:sales@openknowledge.com';

const OWNER: ShellWorkspace = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  createdAt: '2026-01-01T00:00:00.000Z',
  sharesName: false,
  canManageBilling: true,
  canUpdate: true,
  canManageMembers: true,
};

const MEMBER: ShellWorkspace = {
  ...OWNER,
  canManageBilling: false,
  canUpdate: false,
  canManageMembers: false,
};

const CREATOR = { id: PLAN_IDS.creator, name: 'Creator', trial: null };
const TEAMS_PRO = { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null };
const MAX = { id: PLAN_IDS.max, name: 'Max', trial: null };
const CREATOR_LIMITS = { documentStorage: 2 * GB, assetStorage: 10 * GB };
const PAID_LIMITS = { documentStorage: 10 * GB, assetStorage: 50 * GB };

const MIA = { userId: 'usr_mia', name: 'Mia Park', image: null };
const SHEILA = { userId: 'usr_sheila', name: 'Sheila Marsh', image: null };
const ANA = { userId: 'usr_ana', name: 'Ana Ruiz', image: null };
const BO = { userId: 'usr_bo', name: 'Bo Chen', image: null };

function ownedBy(...people: { userId: string; name: string }[]): SettingsApiBrainSeed['people'] {
  return people.map((person) => ({
    userId: person.userId,
    name: person.name,
    email: `${person.userId}@example.com`,
    role: 'owner',
    workspaceIds: [WORKSPACE_ID],
  }));
}

function brain(
  brainId: string,
  name: string,
  storedBytes: SettingsApiBrainSeed['storedBytes'],
  people: SettingsApiBrainSeed['people'] = [],
): SettingsApiBrainSeed {
  return {
    brainId,
    workspaceId: WORKSPACE_ID,
    name,
    alias: name.toLowerCase().replaceAll(' ', '-'),
    storedBytes,
    people,
  };
}

function hidden(
  brainId: string,
  storedBytes: SettingsApiPrivateBrainSeed['storedBytes'],
): SettingsApiPrivateBrainSeed {
  return { brainId, workspaceId: WORKSPACE_ID, storedBytes };
}

const SPECS = brain(
  'b000000e-0000-4000-8000-000000000000',
  'Product specs',
  { text: 400 * MB, files: 9 * GB },
  ownedBy(MIA),
);
const NOTES = brain('b000000b-0000-4000-8000-000000000000', 'Team notes', {
  text: 100 * MB,
  files: 1 * GB,
});
const HIDDEN_BIG = hidden('b0000009-0000-4000-8000-000000000000', {
  text: 1.5 * GB,
  files: 47 * GB,
});

const BETA_WORKSPACE: SettingsApiWorkspaceSeed = {
  workspaceId: 'wsp_beta',
  name: 'Beta',
  alias: 'beta',
};

interface Mount {
  readonly workspace?: ShellWorkspace;
  readonly seed?: Partial<SettingsApiWorkspaceSeed>;
  readonly otherWorkspaces?: readonly SettingsApiWorkspaceSeed[];
  readonly brains?: readonly SettingsApiBrainSeed[];
  readonly privateBrains?: readonly SettingsApiPrivateBrainSeed[];
  readonly prepare?: (fake: SettingsApiFake) => void;
}

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  client?.clear();
  client = undefined;
  installed?.uninstall();
  installed = undefined;
});

function mountStorage({
  workspace = OWNER,
  seed = {},
  otherWorkspaces = [],
  brains = [SPECS, NOTES],
  privateBrains = [],
  prepare,
}: Mount = {}): SettingsApiFake {
  const fake = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Acme',
        alias: 'acme',
        kind: 'team',
        plan: TEAMS_PRO,
        billing: { status: 'subscribed', endsAt: null },
        usageLimits: { documentStorage: 10 * GB, assetStorage: 50 * GB },
        ...seed,
      },
      ...otherWorkspaces,
    ],
    brains,
    privateBrains,
  });
  installed = fake;
  prepare?.(fake);
  client = createQueryClient();
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SettingsStorage accountId={ACCOUNT_ID} workspace={workspace} />
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/acme/~/settings/storage'] }),
    trailingSlash: 'preserve',
  });
  renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return fake;
}

const readableText = (element: Element) => {
  const copy = element.cloneNode(true) as Element;
  for (const node of copy.querySelectorAll('[aria-hidden="true"], [hidden]')) node.remove();
  return copy.textContent ?? '';
};

const storageRouteReads = (fake: SettingsApiFake) =>
  fake.requests.filter((request) =>
    /\/storage(\/brains)?$/.test(new URL(request.url, window.location.origin).pathname),
  );

const rowsOf = async () => {
  const list = await screen.findByRole('list', { name: 'Storage by brain' });
  return within(list).getAllByRole('listitem').map(readableText);
};

const visibleText = (element: Element) => {
  const copy = element.cloneNode(true) as Element;
  for (const node of copy.querySelectorAll('.sr-only')) node.remove();
  return copy.textContent ?? '';
};

const SPOKEN = {
  ignore: 'script, style, [aria-hidden="true"], [aria-hidden="true"] *, [hidden], [hidden] *',
};

const ON_SCREEN = { ignore: 'script, style, .sr-only' };

const assetsMeter = () => screen.getByRole('meter', { name: 'Assets' });

const brainListReads = (fake: SettingsApiFake) =>
  fake.requests.filter((request) => request.operation === 'brains.list');

const hoverOwnerPictures = async (row: Element) => {
  const avatar = row.querySelector('[data-slot="avatar"]');
  if (avatar === null) throw new Error('the row shows no owner avatar');
  await userEvent.hover(avatar);
};

const rowOwnedBy = (list: HTMLElement, ownerLine: string) =>
  within(list).getByText(ownerLine, SPOKEN).closest('li') as HTMLElement;

const wideViewport = async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 900);
};

const narrowBody = () => {
  document.body.style.width = '700px';
  onTestFinished(() => {
    document.body.style.width = '';
  });
};

const crowded = (names: readonly string[]) =>
  brain(
    'b0000006-0000-4000-8000-000000000000',
    'Crowded',
    { text: 2 * MB, files: 3 * GB },
    ownedBy(...names.map((name, index) => ({ userId: `usr_${index}`, name }))),
  );

const FIVE_OWNERS = ['Ana Ruiz', 'Bo Chen', 'Cy Diaz', 'Di Evans', 'Ed Fox'];

const LONG_NAME = `${'Bartholomew Maximilian '.repeat(6)}Fairweather`;

const salesSentence = (_: string, element: Element | null) =>
  element?.tagName === 'SPAN' && element.textContent === 'To raise these limits, talk to sales';

const settled = () => expect.poll(() => (client as QueryClient).isFetching()).toBe(0);

const linkHrefs = () =>
  screen.queryAllByRole('link').flatMap((link) => {
    const href = link.getAttribute('href');
    return href === BILLING || href === SALES ? [`${link.textContent} ${href}`] : [];
  });

function usingAssets(files: number): readonly SettingsApiBrainSeed[] {
  return [brain('b0000004-0000-4000-8000-000000000000', 'Assets brain', { text: GB / 10, files })];
}

const sortChoice = async (name: string) => {
  await userEvent.click(screen.getByRole('combobox', { name: 'Sort brains by' }));
  await userEvent.click(await screen.findByRole('option', { name }));
};

const ALPHA = brain('b0000003-0000-4000-8000-000000000000', 'Alpha', {
  text: 3 * GB,
  files: 1 * GB,
});
const BETA = brain('b0000005-0000-4000-8000-000000000000', 'Beta', {
  text: 0.5 * GB,
  files: 5 * GB,
});
const GAMMA = brain('b0000008-0000-4000-8000-000000000000', 'Gamma', {
  text: 2 * GB,
  files: 2 * GB,
});
const DELTA = brain('b000000f-0000-4000-8000-000000000000', 'Delta', {
  text: 2 * GB,
  files: 2 * GB,
});

const TOTALS_COUNT_HIDDEN_BRAINS = /\bThe totals above also count any brain you can't open\.$/;

const rowNames = async () => (await rowsOf()).map((row) => row.split(/Owned by|No owner/)[0]);

describe('Settings > Storage reads usage', () => {
  test.each([
    ['an owner', {}],
    ['a member', { workspace: MEMBER, seed: { role: 'member' } }],
  ] as const)(
    '%s sees the whole workspace in the totals and only the brains they can open, largest first, with nothing read from a storage route',
    async (_who, mount) => {
      const fake = mountStorage({ ...mount, privateBrains: [HIDDEN_BIG] });

      expect(
        (await screen.findByRole('meter', { name: 'Documents' })).getAttribute('aria-valuetext'),
      ).toBe('2 GB of 10 GB');
      expect(assetsMeter().getAttribute('aria-valuetext')).toBe(
        '57 GB of 50 GB, 7 GB over the plan',
      );
      expect(await rowsOf()).toEqual([
        'Product specsOwned by Mia Park400 MB documents · 9 GB assets',
        'Team notesNo owner100 MB documents · 1 GB assets',
      ]);
      expect(screen.getByText(TOTALS_COUNT_HIDDEN_BRAINS)).toBeTruthy();
      expect(storageRouteReads(fake)).toEqual([]);
    },
  );

  test('a brain that has not counted itself yet shows nothing used', async () => {
    mountStorage({
      brains: [brain('b0000007-0000-4000-8000-000000000000', 'Fresh brain', undefined)],
    });

    expect(await rowsOf()).toEqual(['Fresh brainNo owner0 B documents · 0 B assets']);
    expect(screen.queryByText(/counted yet/)).toBeNull();
    expect(screen.getByText(/^Totals update within an hour of a change\./)).toBeTruthy();
  });

  test('a viewer who can open no brain sees the totals of the brains they cannot open and an empty list that says which brains show up', async () => {
    mountStorage({ brains: [], privateBrains: [HIDDEN_BIG] });

    expect(
      (await screen.findByRole('meter', { name: 'Documents' })).getAttribute('aria-valuetext'),
    ).toBe('1.5 GB of 10 GB');
    expect(await screen.findByText('No brains to show')).toBeTruthy();
    expect(
      screen.getByText('Each brain you can open shows up here with the storage it uses.'),
    ).toBeTruthy();
    expect(screen.getByText(TOTALS_COUNT_HIDDEN_BRAINS)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Sort brains by' })).toBeNull();
  });

  test.each([
    [
      'a Creator owner over the limit',
      OWNER,
      'owner',
      'personal',
      CREATOR,
      CREATOR_LIMITS,
      12 * GB,
    ],
    [
      'a Teams Pro member below the warning threshold',
      MEMBER,
      'member',
      'team',
      TEAMS_PRO,
      PAID_LIMITS,
      GB,
    ],
  ] as const)(
    '%s sees no row naming the plan',
    async (_, workspace, role, kind, plan, usageLimits, files) => {
      mountStorage({
        workspace,
        seed: { role, kind, plan, billing: null, usageLimits },
        brains: usingAssets(files),
      });

      await screen.findByRole('meter', { name: 'Assets' });
      await settled();
      expect(screen.queryByText(plan.name)).toBeNull();
    },
  );

  test('when billing cannot be read, the page shows that storage could not be loaded', async () => {
    const fake = mountStorage();
    fake.setUsageUnavailable(WORKSPACE_ID, true);

    expect(
      await screen.findByText("Storage couldn't be loaded.", undefined, { timeout: 4000 }),
    ).toBeTruthy();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Storage by brain' })).toBeNull();
  });

  test("another workspace's unreadable billing leaves this workspace's storage on the page", async () => {
    const fake = mountStorage({ otherWorkspaces: [BETA_WORKSPACE] });
    fake.setUsageUnavailable(BETA_WORKSPACE.workspaceId, true);

    expect(
      (await screen.findByRole('meter', { name: 'Documents' })).getAttribute('aria-valuetext'),
    ).toBe('500 MB of 10 GB');
    expect(await rowsOf()).toHaveLength(2);
    expect(screen.queryByText("Storage couldn't be loaded.")).toBeNull();
  });

  test('a failed per-brain read keeps the meters and the remedy and fails only its own section', async () => {
    const fake = mountStorage({ brains: usingAssets(52 * GB) });
    fake.failEvery('brains.list', { status: 500 });

    expect(
      await screen.findByText("This section couldn't be loaded.", undefined, { timeout: 4000 }),
    ).toBeTruthy();
    expect(screen.getByText('2 GB over')).toBeTruthy();
    expect(await screen.findByText(salesSentence)).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Storage by brain' })).toBeNull();
  });
});

describe('Settings > Storage by brain order', () => {
  test('largest first shows the first page the server ranks by size, and reads the next page only when asked', async () => {
    const many = Array.from({ length: 101 }, (_, index) => {
      const number = String(index).padStart(3, '0');
      return brain(`00000000-0000-4000-8000-000000000${number}`, `Brain ${number}`, {
        text: MB,
        files: (index + 1) * MB,
      });
    });
    const fake = mountStorage({ brains: many });

    const firstPage = await rowsOf();
    expect(firstPage).toHaveLength(50);
    expect(firstPage[0]).toBe('Brain 100No owner1 MB documents · 101 MB assets');
    expect(firstPage.at(-1)).toBe('Brain 051No owner1 MB documents · 52 MB assets');
    const sizeRead = { includeUsage: 'true', sortBy: 'size', sortOrder: 'desc', limit: '50' };
    expect(
      brainListReads(fake).map(
        ({ params: { includeUsage, sortBy, sortOrder, limit, cursor } }) => ({
          includeUsage,
          sortBy,
          sortOrder,
          limit,
          continued: cursor !== undefined,
        }),
      ),
    ).toEqual([{ ...sizeRead, continued: false }]);

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await expect.poll(async () => (await rowsOf()).length).toBe(100);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await expect.poll(async () => (await rowsOf()).length).toBe(101);

    expect((await rowsOf()).at(-1)).toBe('Brain 000No owner1 MB documents · 1 MB assets');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(brainListReads(fake).map(({ params }) => params.cursor !== undefined)).toEqual([
      false,
      true,
      true,
    ]);
  });

  test('each sort asks the server for its own ranking, breaking byte ties by id', async () => {
    const fake = mountStorage({ brains: [GAMMA, BETA, DELTA, ALPHA] });

    expect(await rowNames()).toEqual(['Beta', 'Delta', 'Gamma', 'Alpha']);

    await sortChoice('Assets');
    expect(await rowNames()).toEqual(['Beta', 'Delta', 'Gamma', 'Alpha']);

    await sortChoice('Documents');
    expect(await rowNames()).toEqual(['Alpha', 'Delta', 'Gamma', 'Beta']);

    expect(
      brainListReads(fake).map(({ params: { includeUsage, sortBy, sortOrder, limit, cursor } }) =>
        [includeUsage, sortBy, sortOrder, limit, cursor ?? 'first'].join(' '),
      ),
    ).toEqual([
      'true size desc 50 first',
      'true assetStorage desc 50 first',
      'true documentStorage desc 50 first',
    ]);
  });

  test('Documents pages the server ranking by document bytes and reads the next page only when asked', async () => {
    const many = Array.from({ length: 51 }, (_, index) => {
      const number = String(index).padStart(3, '0');
      return brain(`00000000-0000-4000-8000-000000000${number}`, `Brain ${number}`, {
        text: (index + 1) * MB,
        files: (51 - index) * GB,
      });
    });
    const fake = mountStorage({ brains: many });
    await rowsOf();

    await sortChoice('Documents');
    await expect.poll(async () => (await rowNames())[0]).toBe('Brain 050');
    expect(await rowsOf()).toHaveLength(50);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await expect.poll(async () => (await rowsOf()).length).toBe(51);

    expect((await rowNames()).at(-1)).toBe('Brain 000');
    expect(
      brainListReads(fake)
        .filter(({ params }) => params.sortBy === 'documentStorage')
        .map(({ params }) => params.cursor !== undefined),
    ).toEqual([false, true]);
  });
});

describe('Settings > Storage by brain paging', () => {
  const fiftyOne = () =>
    Array.from({ length: 51 }, (_, index) => {
      const number = String(index).padStart(3, '0');
      return brain(`00000000-0000-4000-8000-000000000${number}`, `Brain ${number}`, {
        text: MB,
        files: (index + 1) * MB,
      });
    });

  test('a brain counted again between pages keeps its one row where it was first shown', async () => {
    const fake = mountStorage({ brains: fiftyOne() });
    expect(await rowsOf()).toHaveLength(50);
    const top = fake.brains.get('00000000-0000-4000-8000-000000000050');
    if (top === undefined) throw new Error('Brain 050 is not seeded');
    fake.brains.set(top.brain.id, { ...top, storedBytes: { text: 0, files: 0 } });

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await expect.poll(rowNames).toHaveLength(51);

    const names = await rowNames();
    expect(names).toHaveLength(51);
    expect(new Set(names).size).toBe(51);
    expect(names[0]).toBe('Brain 050');
    expect(names.at(-1)).toBe('Brain 000');
  });

  test('Load more stays unavailable while the list is being read again', async () => {
    const fake = mountStorage({ brains: fiftyOne() });
    expect(await rowsOf()).toHaveLength(50);
    const held = fake.hold('brains.list');
    void client?.refetchQueries({ type: 'active' });
    await held.reached;

    const loadMore = page.getByRole('button', { name: 'Load more' });
    await expect.element(loadMore).toHaveAttribute('aria-disabled', 'true');
    (loadMore.element() as HTMLElement).click();

    held.release();
    await settled();
    expect(brainListReads(fake).filter(({ params }) => params.cursor !== undefined)).toEqual([]);
    await expect
      .element(page.getByRole('button', { name: 'Load more' }))
      .not.toHaveAttribute('aria-disabled');
  });

  test('a failed next page offers Try again, which reads that page again from the same place', async () => {
    const fake = mountStorage({ brains: fiftyOne() });
    expect(await rowsOf()).toHaveLength(50);
    const stop = fake.failEvery(
      'brains.list',
      { status: 500 },
      ({ params }) => params.cursor !== undefined,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const retry = await screen.findByRole('button', { name: 'Try again' }, { timeout: 4000 });
    expect(await rowsOf()).toHaveLength(50);
    stop();
    await userEvent.click(retry);
    await expect.poll(async () => (await rowsOf()).length).toBe(51);

    const continued = brainListReads(fake).flatMap(({ params }) =>
      params.cursor === undefined ? [] : [params.cursor],
    );
    expect(continued.length).toBeGreaterThan(1);
    expect(new Set(continued).size).toBe(1);
  });

  test('a cold page starts the per-brain read while the workspace usage read is still out', async () => {
    let usage: { reached: Promise<unknown>; release: () => void } | undefined;
    const fake = mountStorage({
      brains: fiftyOne(),
      prepare: (seeded) => {
        usage = seeded.hold('workspaces.get');
      },
    });
    if (usage === undefined) throw new Error('the usage read is not held');
    await usage.reached;

    await expect.poll(() => brainListReads(fake).length).toBeGreaterThan(0);
    expect(screen.queryByRole('list', { name: 'Storage by brain' })).toBeNull();

    usage.release();
    expect(await rowsOf()).toHaveLength(50);
  });
});

describe('Settings > Storage refreshes', () => {
  test('deleting a brain while the page is open drops its row and its bytes from the totals', async () => {
    mountStorage({ brains: [{ ...SPECS, role: 'owner' }, NOTES] });
    expect(await rowsOf()).toHaveLength(2);
    expect(assetsMeter().getAttribute('aria-valuetext')).toBe('10 GB of 50 GB');
    const queries = client as QueryClient;
    const scope = {
      layer: 'project' as const,
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      brainId: SPECS.brainId,
      brainPath: 'acme/product-specs',
    };
    await queries.query(shellQueries(ACCOUNT_ID).brain(SPECS.brainId));

    await new MutationObserver(
      queries,
      brainActionOptions(createSameOriginSettingsWriteHost(), brainDeletion, scope),
    ).mutate();

    await expect.poll(() => assetsMeter().getAttribute('aria-valuetext')).toBe('1 GB of 50 GB');
    expect(await rowsOf()).toEqual(['Team notesNo owner100 MB documents · 1 GB assets']);
  });

  test('a plan change while the page is open updates the next step', async () => {
    const trial = { ...MAX, trial: { status: 'active', endsAt: LAUNCH_TRIAL_ENDS_AT } };
    mountStorage({ seed: { kind: 'personal', plan: trial, usageLimits: PAID_LIMITS } });
    await screen.findByRole('meter', { name: 'Assets' });
    await settled();
    expect(screen.queryByText('To raise these limits, upgrade the plan')).toBeNull();

    await new MutationObserver(
      client as QueryClient,
      billingTrialChangeOptions(
        createSameOriginSettingsWriteHost(),
        { layer: 'workspace', accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
        'ended_early',
      ),
    ).mutate();

    expect(await screen.findByText('To raise these limits, upgrade the plan')).toBeTruthy();
  });
});

describe('Settings > Storage rows', () => {
  test('each brain row links to its settings', async () => {
    mountStorage({ privateBrains: [HIDDEN_BIG] });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => [readableText(link).split(/\d/)[0], link.getAttribute('href')]),
    ).toEqual([
      ['Product specsOwned by Mia Park', '/acme/product-specs/?settings=general'],
      ['Team notesNo owner', '/acme/team-notes/?settings=general'],
    ]);
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  });

  test('hovering the owner pictures of a brain you can open lists its owners', async () => {
    mountStorage();

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    await hoverOwnerPictures(rowOwnedBy(list, 'Owned by Mia Park'));
    const heading = await screen.findByText('Owner');
    expect(heading.parentElement?.textContent).toBe('OwnerMia Park');
  });

  test('a brain with many owners shows one name and a count, and speaks every owner', async () => {
    mountStorage({ brains: [crowded(FIVE_OWNERS)] });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const row = rowOwnedBy(list, 'Owned by Ana Ruiz, Bo Chen, Cy Diaz, Di Evans, and Ed Fox');
    expect(row.querySelectorAll('[data-slot="avatar"]')).toHaveLength(3);
    expect(within(row).getByText('+4')).toBeTruthy();
    expect(visibleText(row)).not.toContain('Ed Fox');
  });

  test('hovering the owner pictures of a brain with many owners lists every owner', async () => {
    mountStorage({ brains: [crowded(FIVE_OWNERS)] });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    await hoverOwnerPictures(within(list).getAllByRole('listitem')[0] as HTMLElement);
    const heading = await screen.findByText('Owners');
    expect(heading.parentElement?.textContent).toBe('OwnersAna RuizBo ChenCy DiazDi EvansEd Fox');
  });

  test('a brain with two owners names both to a screen reader', async () => {
    mountStorage({
      brains: [
        brain('b000000c-0000-4000-8000-000000000000', 'Pair', { text: MB }, ownedBy(ANA, BO)),
      ],
    });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    expect(rowOwnedBy(list, 'Owned by Ana Ruiz and Bo Chen')).toBeTruthy();
  });

  test('a long first owner name ends in an ellipsis beside the size, and hovering the pictures shows it whole', async () => {
    await wideViewport();
    narrowBody();
    mountStorage({ brains: [crowded([LONG_NAME, 'Bo Chen'])] });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const row = within(list).getAllByRole('listitem')[0] as HTMLElement;
    const name = within(row).getByText(LONG_NAME, ON_SCREEN);
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    const count = within(row).getByText('+1');
    const size = within(row).getByText(/GB assets/);
    expect(count.getBoundingClientRect().right).toBeLessThanOrEqual(
      size.getBoundingClientRect().left,
    );
    await hoverOwnerPictures(row);
    const heading = await screen.findByText('Owners');
    expect(heading.parentElement?.textContent).toBe(`Owners${LONG_NAME}Bo Chen`);
  });

  test('a short owner name is shown whole when the row has room', async () => {
    await wideViewport();
    mountStorage({
      brains: [
        brain('b000000d-0000-4000-8000-000000000000', 'Short', { text: MB }, ownedBy(SHEILA)),
      ],
    });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const name = within(list).getByText('Sheila Marsh', ON_SCREEN);
    expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
  });

  test('a long owner name under a brain name ends in an ellipsis beside the size', async () => {
    await wideViewport();
    narrowBody();
    mountStorage({
      brains: [
        brain(
          'b000000a-0000-4000-8000-000000000000',
          'Product specs',
          { text: 38 * MB, files: 9 * GB },
          ownedBy({ userId: 'usr_long', name: LONG_NAME }),
        ),
      ],
    });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const row = within(list).getAllByRole('listitem')[0] as HTMLElement;
    const name = within(row).getByText(LONG_NAME, ON_SCREEN);
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    const size = within(row).getByText(/GB assets/);
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      size.getBoundingClientRect().left,
    );
  });

  test('a brain with one owner names them in the row, with no count', async () => {
    mountStorage({
      brains: [
        brain('b000000d-0000-4000-8000-000000000000', 'Short', { text: MB }, ownedBy(SHEILA)),
      ],
    });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const row = rowOwnedBy(list, 'Owned by Sheila Marsh');
    expect(visibleText(row)).toContain('Sheila Marsh');
    expect(visibleText(row)).not.toMatch(/\+\d/);
    expect(row.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1);
  });

  test('a long sole owner name ends in an ellipsis beside the size, even with no spaces in it', async () => {
    await wideViewport();
    narrowBody();
    const longName = `${'bartholomew.maximilian.'.repeat(6)}fairweather@example.com`;
    mountStorage({ brains: [crowded([longName])] });

    const list = await screen.findByRole('list', { name: 'Storage by brain' });
    const row = within(list).getAllByRole('listitem')[0] as HTMLElement;
    const name = within(row).getByText(longName, ON_SCREEN);
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    const size = within(row).getByText(/GB assets/);
    expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(
      size.getBoundingClientRect().left,
    );
  });
});

describe('Settings > Storage remedies', () => {
  test('a cardless Creator owner over the limit can upgrade from Storage', async () => {
    mountStorage({
      seed: {
        kind: 'personal',
        plan: CREATOR,
        billing: null,
        usageLimits: CREATOR_LIMITS,
      },
      brains: usingAssets(12 * GB),
    });

    expect(await screen.findByText('2 GB over')).toBeTruthy();
    expect(assetsMeter().getAttribute('aria-valuetext')).toBe('12 GB of 10 GB, 2 GB over the plan');
    expect(await screen.findByText('To raise these limits, upgrade the plan')).toBeTruthy();
    expect(linkHrefs()).toEqual([`Upgrade ${BILLING}`]);
  });

  test('a Creator member over the limit is directed to an owner for an upgrade', async () => {
    mountStorage({
      workspace: MEMBER,
      seed: {
        role: 'member',
        kind: 'personal',
        plan: CREATOR,
        billing: null,
        usageLimits: CREATOR_LIMITS,
      },
      brains: usingAssets(12 * GB),
    });

    expect(await screen.findByText('Ask a workspace owner to upgrade the plan')).toBeTruthy();
    expect(linkHrefs()).toEqual([]);
  });

  test('an owner on a paid plan over a limit is sent to sales, never to buy a plan', async () => {
    mountStorage({ seed: { usageLimits: PAID_LIMITS }, brains: usingAssets(51 * GB) });

    expect(await screen.findByText(salesSentence)).toBeTruthy();
    expect(linkHrefs()).toEqual([`talk to sales ${SALES}`]);
  });

  test('a member on a paid plan over the limit is told to ask an owner to talk to sales, with no action', async () => {
    mountStorage({
      workspace: MEMBER,
      seed: { role: 'member', usageLimits: PAID_LIMITS },
      brains: usingAssets(51 * GB),
    });

    expect(await screen.findByText('Ask a workspace owner to talk to sales')).toBeTruthy();
    expect(linkHrefs()).toEqual([]);
  });
});

describe('Settings > Storage remedies on the top plans', () => {
  test('an owner on Teams Pro can talk to sales at 90% of the asset limit', async () => {
    mountStorage({ seed: { plan: TEAMS_PRO }, brains: usingAssets(45 * GB) });

    expect(await screen.findByText(salesSentence)).toBeTruthy();
    expect(linkHrefs()).toEqual([`talk to sales ${SALES}`]);
  });

  test.each([
    ['an owner', OWNER, 'owner'],
    ['a member', MEMBER, 'member'],
  ])(
    '%s on Teams Pro below the warning threshold sees no sales prompt',
    async (_, workspace, role) => {
      mountStorage({ workspace, seed: { role, plan: TEAMS_PRO }, brains: usingAssets(GB) });

      await screen.findByRole('meter', { name: 'Assets' });
      await settled();
      expect(assetsMeter()).toBeTruthy();
      expect(screen.queryByText(/talk to sales/i)).toBeNull();
      expect(linkHrefs()).toEqual([]);
    },
  );

  test.each([
    ['an owner', OWNER, 'owner'],
    ['a member', MEMBER, 'member'],
  ])(
    '%s on Teams Pro near the limit without a card sees no sales prompt',
    async (_, workspace, role) => {
      mountStorage({
        workspace,
        seed: { role, plan: TEAMS_PRO, billing: null },
        brains: usingAssets(47.5 * GB),
      });

      await screen.findByRole('meter', { name: 'Assets' });
      await settled();
      expect(assetsMeter().getAttribute('aria-valuetext')).toContain('47.5 GB of 50 GB');
      expect(screen.queryByText(/talk to sales/i)).toBeNull();
      expect(linkHrefs()).toEqual([]);
    },
  );

  test.each([
    ['an owner', OWNER, 'owner', 'within', GB],
    ['an owner', OWNER, 'owner', 'over', 51 * GB],
    ['a member', MEMBER, 'member', 'within', GB],
    ['a member', MEMBER, 'member', 'over', 51 * GB],
  ])(
    '%s on Max %s the limits gets no plan change or sales remedy',
    async (_, workspace, role, __, files) => {
      mountStorage({
        workspace,
        seed: { role, kind: 'personal', plan: MAX },
        brains: usingAssets(files),
      });

      await screen.findByRole('meter', { name: 'Assets' });
      await settled();
      expect(screen.queryByText(/To raise these limits|Ask a workspace owner/)).toBeNull();
      expect(linkHrefs()).toEqual([]);
    },
  );
});
