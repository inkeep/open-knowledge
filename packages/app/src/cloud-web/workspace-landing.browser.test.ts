import { afterEach, assert, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { rememberLastOpenBrain, rememberLastWorkspace } from '@/lib/last-open-brain';
import { landingWorkspaceOf } from './doorway-state';
import { readShellQuery, shellQueries } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { findLandingWorkspace, findWorkspaceLanding } from './workspace-landing';

const ACCOUNT = SETTINGS_API_ACCOUNT.id;
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const SALES = { workspaceId: 'ws_sales', name: 'Sales', alias: 'sales' };
const SALES_CREATED_FIRST = { ...SALES, createdAt: '2025-06-01T00:00:00.000Z' };
const DESIGN = { workspaceId: 'ws_design', name: 'Design', alias: 'design' };

const BRAIN_IDS: Readonly<Record<string, string>> = {
  guides: 'b1000001-0000-4000-8000-000000000000',
  handbook: 'b1000002-0000-4000-8000-000000000000',
  notes: 'b1000003-0000-4000-8000-000000000000',
  pipeline: 'b1000004-0000-4000-8000-000000000000',
  tokens: 'b1000005-0000-4000-8000-000000000000',
};

function brain(workspaceId: string, alias: string, lastOpenedAt?: string) {
  const brainId = BRAIN_IDS[alias];
  if (brainId === undefined) throw new Error(`No brain ID for ${alias}`);
  return {
    brainId,
    workspaceId,
    name: alias,
    alias,
    ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
  };
}

let installed: SettingsApiFake | undefined;

afterEach(() => {
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

async function landingAlias(options: SettingsApiOptions) {
  installed = installSettingsApi(options);
  const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
  return landingWorkspaceOf(await findLandingWorkspace(ACCOUNT, workspaces))?.alias ?? null;
}

describe('where a signed-in person lands', () => {
  test("this browser's last workspace wins while it is still one of theirs", async () => {
    rememberLastWorkspace(ACCOUNT, SALES.workspaceId);
    const alias = await landingAlias({
      workspaces: [DOCS, SALES],
      brains: [brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z')],
    });
    expect(alias).toBe('sales');
  });

  test('without a usable record, the workspace of their most recently opened brain wins', async () => {
    const alias = await landingAlias({
      workspaces: [DOCS, SALES, DESIGN],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-27T09:00:00.000Z'),
        brain(SALES.workspaceId, 'pipeline'),
        brain(DESIGN.workspaceId, 'tokens', '2026-10-28T09:00:00.000Z'),
      ],
    });
    expect(alias).toBe('design');
  });

  test('skips a remembered workspace of an unfamiliar kind when choosing where to land', async () => {
    installed = installSettingsApi({ workspaces: [DOCS] });
    installed.replaceEveryAnswer('workspaces.list', {
      items: [
        ...installed.workspaces,
        { id: 'ws_lab', kind: 'enterprise', name: 'Lab', alias: 'lab' },
      ],
      nextCursor: null,
    });
    rememberLastWorkspace(ACCOUNT, 'ws_lab');
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    expect(landingWorkspaceOf(await findLandingWorkspace(ACCOUNT, workspaces))?.alias).toBe('docs');
  });

  test('a record naming a workspace they are no longer in is not used', async () => {
    rememberLastWorkspace(ACCOUNT, 'ws_left_behind');
    const alias = await landingAlias({
      workspaces: [DOCS, SALES],
      brains: [brain(SALES.workspaceId, 'pipeline', '2026-10-28T09:00:00.000Z')],
    });
    expect(alias).toBe('sales');
  });

  test('a record written for another account on this browser is not used', async () => {
    rememberLastWorkspace('user_someone_else_00000000000000000', DOCS.workspaceId);
    const alias = await landingAlias({
      workspaces: [DOCS, SALES],
      brains: [brain(SALES.workspaceId, 'pipeline', '2026-10-28T09:00:00.000Z')],
    });
    expect(alias).toBe('sales');
  });

  test('with no record and no brain ever opened, the workspace created first wins, wherever it is listed', async () => {
    const alias = await landingAlias({
      workspaces: [DOCS, SALES_CREATED_FIRST],
      brains: [brain(DOCS.workspaceId, 'handbook'), brain(SALES.workspaceId, 'pipeline')],
    });
    expect(alias).toBe('sales');
  });

  test('an account with no workspace has nowhere to land', async () => {
    installed = installSettingsApi({ workspaces: [] });
    rememberLastWorkspace(ACCOUNT, DOCS.workspaceId);
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    expect(workspaces).toEqual([]);
    expect(await findLandingWorkspace(ACCOUNT, workspaces)).toEqual({ kind: 'no-workspace' });
  });

  test("a workspace whose brains can't be read is passed over, not a failed landing", async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, SALES],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-27T09:00:00.000Z'),
      ],
    });
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    installed.failNext('brains.list', { status: 403 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const landing = await findLandingWorkspace(ACCOUNT, workspaces);
    const listed = installed.requests.filter((request) => request.operation === 'brains.list');
    expect(listed.map((request) => request.params.workspaceId)).toEqual([
      DOCS.workspaceId,
      SALES.workspaceId,
    ]);
    expect(landing).toMatchObject({ kind: 'chosen', workspace: { alias: 'sales' } });
    expect(warn).toHaveBeenCalledWith('[cloud-landing] project list unavailable', {
      workspaceId: DOCS.workspaceId,
      error: expect.anything(),
    });
  });

  test('a list that cannot be reached leaves the landing unverified, and says so', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, SALES],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-27T09:00:00.000Z'),
      ],
    });
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    for (let attempt = 0; attempt < 4; attempt += 1)
      installed.failNext('brains.list', { answer: 'none', applied: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const landing = await findLandingWorkspace(ACCOUNT, workspaces);
    expect(landing).toMatchObject({ kind: 'unverified', workspace: { alias: 'docs' } });
    expect(warn).toHaveBeenCalledWith('[cloud-landing] project list unavailable', {
      workspaceId: DOCS.workspaceId,
      error: expect.anything(),
    });
  });

  test('with one workspace and no record, it lands there without reading any brain list', async () => {
    const alias = await landingAlias({
      workspaces: [DOCS],
      brains: [brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z')],
    });
    expect(alias).toBe('docs');
    expect(installed?.requests.filter((request) => request.operation === 'brains.list')).toEqual(
      [],
    );
  });

  test('an unreadable list beside an opened one leaves the landing unverified at the opened workspace', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, SALES],
      brains: [
        brain(DOCS.workspaceId, 'handbook'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-27T09:00:00.000Z'),
      ],
    });
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    installed.failNext('brains.list', { status: 500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const landing = await findLandingWorkspace(ACCOUNT, workspaces);
    expect(
      installed.requests
        .filter((request) => request.operation === 'brains.list')
        .map((request) => request.params.workspaceId),
    ).toEqual([DOCS.workspaceId, SALES.workspaceId]);
    expect(landing).toMatchObject({ kind: 'unverified', workspace: { alias: 'sales' } });
  });

  test('of two workspaces whose brains were last opened at the same moment, the one created first wins', async () => {
    const alias = await landingAlias({
      workspaces: [DOCS, SALES_CREATED_FIRST],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-28T09:00:00.000Z'),
      ],
    });
    expect(alias).toBe('sales');
  });
});

function brainListQueries() {
  return (installed?.requests ?? [])
    .filter((request) => request.operation === 'brains.list')
    .map(({ params: { workspaceId, sortBy, sortOrder, limit, cursor } }) => ({
      workspaceId,
      sortBy,
      sortOrder,
      limit,
      continued: cursor !== undefined,
    }));
}

const MOST_RECENT_FIRST = { sortBy: 'lastOpenedAt', sortOrder: 'desc', limit: '1' };

describe('what the landing asks the server for', () => {
  test('comparing workspaces asks each for its one most recently opened brain, however many it has', async () => {
    const alias = await landingAlias({
      workspaces: [DOCS, SALES],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-27T09:00:00.000Z'),
        brain(DOCS.workspaceId, 'guides', '2026-10-26T09:00:00.000Z'),
        brain(DOCS.workspaceId, 'notes'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-28T09:00:00.000Z'),
        brain(SALES.workspaceId, 'tokens'),
      ],
    });

    expect(alias).toBe('sales');
    expect(brainListQueries()).toEqual([
      { workspaceId: DOCS.workspaceId, ...MOST_RECENT_FIRST, continued: false },
      { workspaceId: SALES.workspaceId, ...MOST_RECENT_FIRST, continued: false },
    ]);
  });

  test('comparing workspaces reads no brain list again for a workspace whose complete list is already loaded', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, SALES],
      brains: [
        brain(DOCS.workspaceId, 'handbook', '2026-10-28T09:00:00.000Z'),
        brain(SALES.workspaceId, 'pipeline', '2026-10-27T09:00:00.000Z'),
      ],
    });
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    await readShellQuery(shellQueries(ACCOUNT).brains(DOCS.workspaceId));
    installed.requests.length = 0;

    const landing = await findLandingWorkspace(ACCOUNT, workspaces);

    expect(landing).toMatchObject({ kind: 'chosen', workspace: { alias: 'docs' } });
    expect(brainListQueries()).toEqual([
      { workspaceId: SALES.workspaceId, ...MOST_RECENT_FIRST, continued: false },
    ]);
  });

  test('inside a workspace it reads past opened brains that are not ready and stops at the first ready one', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS],
      brains: [
        { ...brain(DOCS.workspaceId, 'guides', '2026-10-28T09:00:00.000Z'), status: 'pending' },
        brain(DOCS.workspaceId, 'handbook', '2026-10-27T09:00:00.000Z'),
        brain(DOCS.workspaceId, 'notes', '2026-10-26T09:00:00.000Z'),
        brain(DOCS.workspaceId, 'tokens'),
      ],
    });
    const [docs] = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    if (docs === undefined) throw new Error('Docs is not listed');

    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
    expect(brainListQueries()).toEqual([
      { workspaceId: DOCS.workspaceId, ...MOST_RECENT_FIRST, continued: false },
      { workspaceId: DOCS.workspaceId, ...MOST_RECENT_FIRST, continued: true },
    ]);
  });

  test('inside a workspace whose brains were never opened it stops at the first brain and lands on Home', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS],
      brains: [
        brain(DOCS.workspaceId, 'handbook'),
        brain(DOCS.workspaceId, 'guides'),
        brain(DOCS.workspaceId, 'notes'),
      ],
    });
    const [docs] = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    if (docs === undefined) throw new Error('Docs is not listed');

    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toBeNull();
    expect(brainListQueries()).toEqual([
      { workspaceId: DOCS.workspaceId, ...MOST_RECENT_FIRST, continued: false },
    ]);
  });

  test('a remembered brain is read by its own ID, not found by reading the whole list', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS],
      brains: [
        brain(DOCS.workspaceId, 'guides', '2026-10-28T09:00:00.000Z'),
        brain(DOCS.workspaceId, 'handbook'),
        brain(DOCS.workspaceId, 'notes'),
      ],
    });
    const [docs] = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    if (docs === undefined) throw new Error('Docs is not listed');
    rememberLastOpenBrain(
      { accountId: ACCOUNT, workspaceId: DOCS.workspaceId },
      BRAIN_IDS.notes ?? '',
    );

    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({ brain: 'notes' });
    expect(
      installed.requests
        .filter((request) => request.operation === 'brains.get')
        .map((request) => request.params.brainId),
    ).toEqual([BRAIN_IDS.notes]);
    expect(brainListQueries()).toEqual([
      { workspaceId: DOCS.workspaceId, ...MOST_RECENT_FIRST, continued: false },
    ]);
  });
});

describe('where a signed-in person lands inside a workspace', () => {
  const HANDBOOK = brain(DOCS.workspaceId, 'handbook', '2026-10-27T09:00:00.000Z');
  const GUIDES = brain(DOCS.workspaceId, 'guides', '2026-10-28T09:00:00.000Z');
  const SCOPE = { accountId: ACCOUNT, workspaceId: DOCS.workspaceId };

  async function docsWorkspace(options: SettingsApiOptions) {
    installed = installSettingsApi(options);
    const workspaces = shellWorkspaces(await readShellQuery(shellQueries(ACCOUNT).workspaces()));
    const docs = workspaces.find((workspace) => workspace.workspaceId === DOCS.workspaceId);
    if (docs === undefined) throw new Error('Docs is not listed');
    return docs;
  }

  function rememberTabAndBrowser(tab: string, browser: string) {
    rememberLastOpenBrain(SCOPE, tab);
    const tabEntries = Object.entries(sessionStorage);
    rememberLastOpenBrain(SCOPE, browser);
    for (const [key, value] of tabEntries) sessionStorage.setItem(key, value);
  }

  test('a brain open in this tab wins over the one this browser opened last', async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    rememberTabAndBrowser(HANDBOOK.brainId, GUIDES.brainId);
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      workspace: 'docs',
      brain: 'handbook',
    });
  });

  test('a ready tab opens while both fallback reads are pending', async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    assert.isDefined(installed);
    rememberTabAndBrowser(HANDBOOK.brainId, GUIDES.brainId);
    const browser = installed.hold('brains.get', {
      only: (request) => request.params.brainId === GUIDES.brainId,
    });
    const recent = installed.hold('brains.list');
    try {
      const landing = findWorkspaceLanding(ACCOUNT, docs, 'cached');
      await Promise.all([browser.reached, recent.reached]);
      expect(await landing).toMatchObject({ brain: 'handbook' });
    } finally {
      browser.release();
      recent.release();
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    }
  });

  test('a brain this browser opened last wins when the one open in this tab is gone', async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    rememberTabAndBrowser('b0000010-0000-4000-8000-000000000000', HANDBOOK.brainId);
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
  });

  test('a remembered brain that is not ready gives way to the most recently opened ready one', async () => {
    const docs = await docsWorkspace({
      workspaces: [DOCS],
      brains: [HANDBOOK, { ...GUIDES, status: 'pending' }, brain(DOCS.workspaceId, 'notes')],
    });
    rememberLastOpenBrain(SCOPE, GUIDES.brainId);
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
  });

  test("a brain list that can't be read lands on the workspace's Home, and says so in the log", async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK] });
    installed?.failNext('brains.list', { status: 500 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toBeNull();
    expect(warn).toHaveBeenCalledWith('[cloud-landing] project list unavailable', {
      workspaceId: DOCS.workspaceId,
      error: expect.anything(),
    });
  });

  test("a ready brain open in this tab still wins when the brain list can't be read", async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    rememberLastOpenBrain(SCOPE, HANDBOOK.brainId);
    installed?.failEvery('brains.list', { status: 500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
  });

  test("a ready brain open in this tab still wins when the one this browser opened last can't be read", async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    rememberTabAndBrowser(HANDBOOK.brainId, GUIDES.brainId);
    installed?.failEvery(
      'brains.get',
      { status: 500 },
      (request) => request.params.brainId === GUIDES.brainId,
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
  });

  test("a brain open in this tab that can't be read lands on Home rather than on a lower choice", async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    rememberTabAndBrowser(HANDBOOK.brainId, GUIDES.brainId);
    installed?.failEvery(
      'brains.get',
      { status: 500 },
      (request) => request.params.brainId === HANDBOOK.brainId,
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toBeNull();
  });

  test('a remembered brain that now belongs to another workspace is passed over for this one', async () => {
    const moved = brain(SALES.workspaceId, 'pipeline', '2026-10-29T09:00:00.000Z');
    const docs = await docsWorkspace({ workspaces: [DOCS, SALES], brains: [HANDBOOK, moved] });
    rememberLastOpenBrain(SCOPE, moved.brainId);
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      workspace: 'docs',
      brain: 'handbook',
    });
  });

  test('a fresh landing reads the brain list again, while a cached one keeps the list it has', async () => {
    const docs = await docsWorkspace({ workspaces: [DOCS], brains: [HANDBOOK, GUIDES] });
    const guides = installed?.brains.get(GUIDES.brainId);
    if (guides === undefined) throw new Error('Guides is not seeded');
    installed?.brains.delete(GUIDES.brainId);
    await readShellQuery(shellQueries(ACCOUNT).brains(DOCS.workspaceId));
    installed?.brains.set(GUIDES.brainId, guides);
    rememberLastOpenBrain(SCOPE, GUIDES.brainId);
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'cached')).toMatchObject({
      brain: 'handbook',
    });
    expect(await findWorkspaceLanding(ACCOUNT, docs, 'fresh')).toMatchObject({
      brain: 'guides',
    });
  });
});
