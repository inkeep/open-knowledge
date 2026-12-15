import { describe, expect, test } from 'vitest';
import { THIS_COMPUTER_LAST_PLACE } from '@/lib/last-open-brain';
import {
  type AccountRead,
  type BrainsOpened,
  classifyBrainsOpened,
  type DoorwayEntry,
  type DoorwayFacts,
  type DoorwayReads,
  deriveAccountFact,
  deriveDoorwayStep,
  deriveHomeDestination,
  deriveLandingByOpenings,
  deriveLandingWorkspace,
  deriveWorkspaceLanding,
  deriveWorkspacesFact,
  type LandingBrainsRead,
  type LandingWorkspace,
  landingWorkspaceOf,
  settleBareDoorway,
  settleDoorway,
  UNREAD_DOORWAY_FACTS,
  type WorkspacesRead,
} from './doorway-state';
import type { ShellBrain, ShellWorkspace } from './shell-lists';

function workspace(alias: string, createdAt = '2026-01-01T00:00:00.000Z'): ShellWorkspace {
  return {
    workspaceId: `ws_${alias}`,
    name: alias,
    alias,
    createdAt,
    sharesName: false,
    canManageBilling: false,
    canUpdate: false,
    canManageMembers: false,
  };
}

function brain(
  alias: string,
  lastOpenedAtMs: number | null,
  availability: ShellBrain['availability'] = 'ready',
): ShellBrain {
  return {
    brainId: `${alias}-id`,
    name: alias,
    description: '',
    alias,
    audience: 'team',
    availability,
    lastOpenedAt: lastOpenedAtMs === null ? null : openedAt(lastOpenedAtMs),
  };
}

const openedAt = (ms: number): string => new Date(ms).toISOString();

const SALES = workspace('sales', '2025-01-01T00:00:00.000Z');
const DOCS = workspace('docs', '2026-01-01T00:00:00.000Z');
const DESIGN = workspace('design', '2026-06-01T00:00:00.000Z');
const HANDBOOK = brain('handbook', 300);
const GUIDES = brain('guides', 200);
const DRAFTS = brain('drafts', 400, 'setting-up');
const ARCHIVE = brain('archive', 500, 'unavailable');
const FRESH = brain('fresh', null);
const CAUSE = new Error('the list could not be read');

const NOTHING_REMEMBERED = { tab: null, browser: null };

function listedBrains(
  brains: readonly ShellBrain[],
  remembered: { tab: string | null; browser: string | null } = NOTHING_REMEMBERED,
): LandingBrainsRead {
  return { kind: 'listed', brains, remembered };
}

const BRAINS_FAILED: LandingBrainsRead = { kind: 'failed', status: 500, cause: CAUSE };

function signedIn(facts: Partial<DoorwayFacts> = {}): DoorwayFacts {
  return {
    ...UNREAD_DOORWAY_FACTS,
    account: { kind: 'signed-in', accountId: 'user_1' },
    ...facts,
  };
}

function listing(
  workspaces: readonly ShellWorkspace[],
  facts: Partial<DoorwayFacts> = {},
): DoorwayFacts {
  return signedIn({ workspaces: { kind: 'listed', workspaces }, ...facts });
}

const BARE: DoorwayEntry = { kind: 'bare' };
const BY_ID: DoorwayEntry = { kind: 'workspace-by-id', workspaceId: SALES.workspaceId };
const SETTINGS_BY_ID: DoorwayEntry = {
  kind: 'workspace-settings-by-id',
  workspaceId: SALES.workspaceId,
  section: 'members',
};
const HOME_LINK: DoorwayEntry = { kind: 'home-link', workspaceAlias: null, guestAlias: null };
const ENTRIES = [BARE, BY_ID, SETTINGS_BY_ID, HOME_LINK];

describe("what a workspace's brain list says about when it was last opened", () => {
  test.each<{
    name: string;
    read: Parameters<typeof classifyBrainsOpened>[0];
    opened: BrainsOpened;
  }>([
    {
      name: 'a list with no project ever opened',
      read: { kind: 'listed', brains: [FRESH] },
      opened: { kind: 'never' },
    },
    {
      name: 'an empty list',
      read: { kind: 'listed', brains: [] },
      opened: { kind: 'never' },
    },
    {
      name: 'a list with opened projects, newest anywhere in it',
      read: { kind: 'listed', brains: [GUIDES, FRESH, ARCHIVE, HANDBOOK] },
      opened: { kind: 'opened', at: openedAt(500) },
    },
    {
      name: 'a list refused as forbidden',
      read: { kind: 'failed', status: 403, cause: CAUSE },
      opened: { kind: 'refused' },
    },
    {
      name: 'a list refused as not found',
      read: { kind: 'failed', status: 404, cause: CAUSE },
      opened: { kind: 'refused' },
    },
    {
      name: 'a list that failed on the server',
      read: { kind: 'failed', status: 500, cause: CAUSE },
      opened: { kind: 'unreadable', error: CAUSE },
    },
    {
      name: 'a list that was rate limited',
      read: { kind: 'failed', status: 429, cause: CAUSE },
      opened: { kind: 'unreadable', error: CAUSE },
    },
    {
      name: 'a list that never got an answer',
      read: { kind: 'failed', status: undefined, cause: CAUSE },
      opened: { kind: 'unreadable', error: CAUSE },
    },
  ])('$name', ({ read, opened }) => {
    expect(classifyBrainsOpened(read)).toEqual(opened);
  });
});

describe('which workspace the doorway lands in', () => {
  test.each<{
    name: string;
    workspaces: readonly ShellWorkspace[];
    remembered: string | null;
    choice: ReturnType<typeof deriveLandingWorkspace>;
  }>([
    {
      name: 'the remembered workspace, while it is still listed',
      workspaces: [DOCS, SALES, DESIGN],
      remembered: SALES.workspaceId,
      choice: { kind: 'chosen', workspace: SALES },
    },
    {
      name: 'the only workspace, with nothing remembered',
      workspaces: [DOCS],
      remembered: null,
      choice: { kind: 'chosen', workspace: DOCS },
    },
    {
      name: 'the only workspace, when the remembered one is gone',
      workspaces: [DOCS],
      remembered: 'ws_left_behind',
      choice: { kind: 'chosen', workspace: DOCS },
    },
    {
      name: 'nowhere, with no workspace listed',
      workspaces: [],
      remembered: DOCS.workspaceId,
      choice: { kind: 'no-workspace' },
    },
    {
      name: 'this computer, when it is the place remembered, even with workspaces listed',
      workspaces: [DOCS, SALES],
      remembered: THIS_COMPUTER_LAST_PLACE,
      choice: { kind: 'this-computer' },
    },
    {
      name: 'a comparison of openings, among several with nothing usable remembered',
      workspaces: [DOCS, SALES],
      remembered: 'ws_left_behind',
      choice: { kind: 'compare-openings', workspaces: [DOCS, SALES] },
    },
  ])('$name', ({ workspaces, remembered, choice }) => {
    expect(deriveLandingWorkspace(workspaces, remembered)).toEqual(choice);
  });

  const OPENED_AT = (at: number): BrainsOpened => ({ kind: 'opened', at: openedAt(at) });
  const NEVER: BrainsOpened = { kind: 'never' };
  const REFUSED: BrainsOpened = { kind: 'refused' };
  const UNREADABLE: BrainsOpened = { kind: 'unreadable', error: CAUSE };

  test.each<{
    name: string;
    openings: { workspace: ShellWorkspace; opened: BrainsOpened }[];
    landing: LandingWorkspace;
  }>([
    {
      name: 'the workspace opened most recently',
      openings: [
        { workspace: DOCS, opened: OPENED_AT(100) },
        { workspace: SALES, opened: NEVER },
        { workspace: DESIGN, opened: OPENED_AT(200) },
      ],
      landing: { kind: 'chosen', workspace: DESIGN },
    },
    {
      name: 'the one created first, of two opened at the same moment, listed newest first',
      openings: [
        { workspace: DOCS, opened: OPENED_AT(100) },
        { workspace: SALES, opened: OPENED_AT(100) },
      ],
      landing: { kind: 'chosen', workspace: SALES },
    },
    {
      name: 'the one created first, when none was ever opened, listed newest first',
      openings: [
        { workspace: DESIGN, opened: NEVER },
        { workspace: DOCS, opened: NEVER },
        { workspace: SALES, opened: NEVER },
      ],
      landing: { kind: 'chosen', workspace: SALES },
    },
    {
      name: 'the one created first, when none was ever opened, listed oldest first',
      openings: [
        { workspace: SALES, opened: NEVER },
        { workspace: DOCS, opened: NEVER },
      ],
      landing: { kind: 'chosen', workspace: SALES },
    },
    {
      name: 'the lower workspace ID, of two created at the same moment and never opened',
      openings: [
        { workspace: workspace('zeta', '2025-01-01T00:00:00.000Z'), opened: NEVER },
        { workspace: workspace('alpha', '2025-01-01T00:00:00.000Z'), opened: NEVER },
      ],
      landing: { kind: 'chosen', workspace: workspace('alpha', '2025-01-01T00:00:00.000Z') },
    },
    {
      name: 'past a refused list, which counts as never opened',
      openings: [
        { workspace: DOCS, opened: REFUSED },
        { workspace: SALES, opened: OPENED_AT(100) },
      ],
      landing: { kind: 'chosen', workspace: SALES },
    },
    {
      name: 'the opened workspace, unverified beside a list it could not read',
      openings: [
        { workspace: DOCS, opened: UNREADABLE },
        { workspace: SALES, opened: OPENED_AT(100) },
      ],
      landing: { kind: 'unverified', workspace: SALES, cause: CAUSE },
    },
    {
      name: 'the one created first, unverified when its own list could not be read',
      openings: [
        { workspace: DOCS, opened: NEVER },
        { workspace: SALES, opened: UNREADABLE },
      ],
      landing: { kind: 'unverified', workspace: SALES, cause: CAUSE },
    },
    {
      name: 'nowhere, with nothing to compare',
      openings: [],
      landing: { kind: 'no-workspace' },
    },
  ])('$name', ({ openings, landing }) => {
    expect(deriveLandingByOpenings(openings)).toEqual(landing);
  });

  test.each<{ landing: LandingWorkspace; workspace: ShellWorkspace | null }>([
    { landing: { kind: 'no-workspace' }, workspace: null },
    { landing: { kind: 'chosen', workspace: DOCS }, workspace: DOCS },
    { landing: { kind: 'unverified', workspace: SALES, cause: CAUSE }, workspace: SALES },
  ])('a $landing.kind landing names its workspace', ({ landing, workspace }) => {
    expect(landingWorkspaceOf(landing)).toBe(workspace);
  });
});

describe('where a person lands inside a workspace', () => {
  test.each<{ name: string; read: LandingBrainsRead; landing: string | null }>([
    {
      name: "this tab's project beats this browser's",
      read: listedBrains([HANDBOOK, GUIDES], {
        tab: GUIDES.brainId,
        browser: HANDBOOK.brainId,
      }),
      landing: 'guides',
    },
    {
      name: "this browser's project, when this tab's is gone",
      read: listedBrains([HANDBOOK, GUIDES], { tab: 'gone-id', browser: GUIDES.brainId }),
      landing: 'guides',
    },
    {
      name: 'the most recently opened ready project, when the remembered one is not ready',
      read: listedBrains([DRAFTS, HANDBOOK, GUIDES], { tab: DRAFTS.brainId, browser: null }),
      landing: 'handbook',
    },
    {
      name: 'the most recently opened project, with nothing remembered',
      read: listedBrains([HANDBOOK, GUIDES, FRESH]),
      landing: 'handbook',
    },
    {
      name: 'its Home, when no ready project was ever opened',
      read: listedBrains([FRESH, DRAFTS, ARCHIVE]),
      landing: null,
    },
    {
      name: 'its Home, when the list could not be read',
      read: BRAINS_FAILED,
      landing: null,
    },
  ])('$name', ({ read, landing }) => {
    const derived = deriveWorkspaceLanding(read);
    expect(derived.kind === 'project' ? derived.brain.alias : null).toBe(landing);
  });
});

describe('the step the doorway takes next', () => {
  test.each(ENTRIES)('$kind: it reads the account first', (entry) => {
    expect(deriveDoorwayStep(entry, UNREAD_DOORWAY_FACTS)).toEqual({ kind: 'read-account' });
  });

  test.each(ENTRIES)('$kind: a signed-out person is sent to sign in', (entry) => {
    expect(
      deriveDoorwayStep(entry, { ...UNREAD_DOORWAY_FACTS, account: { kind: 'signed-out' } }),
    ).toEqual({ kind: 'sign-in' });
  });

  test.each(ENTRIES)('$kind: an account that cannot be read fails the doorway', (entry) => {
    expect(
      deriveDoorwayStep(entry, {
        ...UNREAD_DOORWAY_FACTS,
        account: { kind: 'failed', cause: CAUSE },
      }),
    ).toEqual({ kind: 'read-failed', read: 'account', cause: CAUSE });
  });

  test.each(ENTRIES)(
    '$kind: while the background process needs the person, the doorway waits for it',
    (entry) => {
      expect(
        deriveDoorwayStep(entry, {
          ...UNREAD_DOORWAY_FACTS,
          account: { kind: 'background-process-needs-you' },
        }),
      ).toEqual({ kind: 'background-process-needs-you' });
    },
  );

  test.each([
    { entry: BARE, freshness: 'cached' },
    { entry: HOME_LINK, freshness: 'cached' },
    { entry: BY_ID, freshness: 'fresh' },
    { entry: SETTINGS_BY_ID, freshness: 'fresh' },
  ])('$entry.kind: it reads the workspaces $freshness', ({ entry, freshness }) => {
    expect(deriveDoorwayStep(entry, signedIn())).toEqual({
      kind: 'read-workspaces',
      accountId: 'user_1',
      freshness,
    });
  });

  test.each(ENTRIES)('$kind: workspaces that cannot be read fail the doorway', (entry) => {
    expect(
      deriveDoorwayStep(entry, signedIn({ workspaces: { kind: 'failed', cause: CAUSE } })),
    ).toEqual({ kind: 'read-failed', read: 'workspaces', cause: CAUSE });
  });

  test.each<{ name: string; facts: DoorwayFacts; step: ReturnType<typeof deriveDoorwayStep> }>([
    {
      name: 'it asks which workspace to land in',
      facts: listing([DOCS, SALES]),
      step: { kind: 'read-landing-workspace', accountId: 'user_1', workspaces: [DOCS, SALES] },
    },
    {
      name: 'with no workspace, it sends the person to set one up',
      facts: listing([], { landingWorkspace: { kind: 'no-workspace' } }),
      step: { kind: 'setup' },
    },
    {
      name: 'with this computer as the last place, it sends the person there',
      facts: listing([DOCS, SALES], { landingWorkspace: { kind: 'this-computer' } }),
      step: { kind: 'this-computer' },
    },
    {
      name: 'an unverified landing fails on the projects',
      facts: listing([DOCS, SALES], {
        landingWorkspace: { kind: 'unverified', workspace: SALES, cause: CAUSE },
      }),
      step: { kind: 'read-failed', read: 'projects', cause: CAUSE },
    },
    {
      name: "with a workspace chosen, it reads that workspace's projects",
      facts: listing([DOCS, SALES], { landingWorkspace: { kind: 'chosen', workspace: SALES } }),
      step: { kind: 'read-landing-projects', accountId: 'user_1', workspace: SALES },
    },
    {
      name: 'it opens the project the person lands on',
      facts: listing([DOCS, SALES], {
        landingWorkspace: { kind: 'chosen', workspace: SALES },
        landingBrains: listedBrains([HANDBOOK]),
      }),
      step: { kind: 'project', workspace: 'sales', brain: 'handbook' },
    },
    {
      name: "with no project to open, it lands on the workspace's Home",
      facts: listing([DOCS, SALES], {
        landingWorkspace: { kind: 'chosen', workspace: SALES },
        landingBrains: listedBrains([FRESH]),
      }),
      step: { kind: 'home', workspace: 'sales' },
    },
    {
      name: "with the chosen workspace's projects unreadable, it lands on its Home",
      facts: listing([DOCS], {
        landingWorkspace: { kind: 'chosen', workspace: DOCS },
        landingBrains: BRAINS_FAILED,
      }),
      step: { kind: 'home', workspace: 'docs' },
    },
  ])('the bare address: $name', ({ facts, step }) => {
    expect(deriveDoorwayStep(BARE, facts)).toEqual(step);
  });

  test.each<{ name: string; facts: DoorwayFacts; step: ReturnType<typeof deriveDoorwayStep> }>([
    {
      name: "a workspace that isn't listed is left to the page",
      facts: listing([DOCS]),
      step: { kind: 'not-listed', accountId: 'user_1' },
    },
    {
      name: 'a listed workspace has its projects read',
      facts: listing([DOCS, SALES]),
      step: { kind: 'read-landing-projects', accountId: 'user_1', workspace: SALES },
    },
    {
      name: 'it opens the project the person lands on',
      facts: listing([DOCS, SALES], {
        landingBrains: listedBrains([HANDBOOK, GUIDES], {
          tab: null,
          browser: GUIDES.brainId,
        }),
      }),
      step: { kind: 'project', workspace: 'sales', brain: 'guides' },
    },
    {
      name: "with its projects unreadable, it lands on that workspace's Home",
      facts: listing([DOCS, SALES], { landingBrains: BRAINS_FAILED }),
      step: { kind: 'home', workspace: 'sales' },
    },
  ])('a workspace by id: $name', ({ facts, step }) => {
    expect(deriveDoorwayStep(BY_ID, facts)).toEqual(step);
  });

  test.each<{ name: string; facts: DoorwayFacts; step: ReturnType<typeof deriveDoorwayStep> }>([
    {
      name: "a workspace that isn't listed is left to the page",
      facts: listing([DOCS]),
      step: { kind: 'not-listed', accountId: 'user_1' },
    },
    {
      name: 'a listed workspace opens that section of its settings, reading no projects',
      facts: listing([DOCS, SALES]),
      step: { kind: 'workspace-settings', workspace: 'sales', section: 'members' },
    },
  ])("a workspace's settings by id: $name", ({ facts, step }) => {
    expect(deriveDoorwayStep(SETTINGS_BY_ID, facts)).toEqual(step);
  });

  test.each<{
    name: string;
    entry: DoorwayEntry;
    facts: DoorwayFacts;
    step: ReturnType<typeof deriveDoorwayStep>;
  }>([
    {
      name: "the page's own workspace, while it is listed",
      entry: { kind: 'home-link', workspaceAlias: 'sales', guestAlias: 'design' },
      facts: listing([DOCS, SALES]),
      step: { kind: 'home', workspace: 'sales' },
    },
    {
      name: "the page's workspace as a guest, when it isn't one of theirs",
      entry: { kind: 'home-link', workspaceAlias: 'design', guestAlias: 'design' },
      facts: listing([DOCS, SALES]),
      step: { kind: 'home', workspace: 'design' },
    },
    {
      name: 'otherwise it asks which workspace to land in',
      entry: { kind: 'home-link', workspaceAlias: 'design', guestAlias: null },
      facts: listing([DOCS, SALES]),
      step: { kind: 'read-landing-workspace', accountId: 'user_1', workspaces: [DOCS, SALES] },
    },
    {
      name: 'with no workspace, setup',
      entry: HOME_LINK,
      facts: listing([], { landingWorkspace: { kind: 'no-workspace' } }),
      step: { kind: 'setup' },
    },
    {
      name: 'with this computer as the last place, this computer',
      entry: HOME_LINK,
      facts: listing([DOCS, SALES], { landingWorkspace: { kind: 'this-computer' } }),
      step: { kind: 'this-computer' },
    },
    {
      name: "the landing workspace's Home",
      entry: HOME_LINK,
      facts: listing([DOCS, SALES], { landingWorkspace: { kind: 'chosen', workspace: SALES } }),
      step: { kind: 'home', workspace: 'sales' },
    },
    {
      name: "the landing workspace's Home, even unverified",
      entry: HOME_LINK,
      facts: listing([DOCS, SALES], {
        landingWorkspace: { kind: 'unverified', workspace: DOCS, cause: CAUSE },
      }),
      step: { kind: 'home', workspace: 'docs' },
    },
  ])('a Go to Home link: $name', ({ entry, facts, step }) => {
    expect(deriveDoorwayStep(entry, facts)).toEqual(step);
  });
});

function recordingReads(answers: {
  account: AccountRead;
  workspaces?: WorkspacesRead;
  landingWorkspace?: LandingWorkspace;
  landingBrains?: LandingBrainsRead;
}) {
  const calls: string[] = [];
  function answer<T>(name: string, value: T | undefined): Promise<T> {
    if (value === undefined) throw new Error(`the doorway was not expected to read ${name}`);
    return Promise.resolve(value);
  }
  const reads: DoorwayReads = {
    account: () => {
      calls.push('account');
      return answer('the account', answers.account);
    },
    workspaces: (accountId, freshness) => {
      calls.push(`workspaces ${accountId} ${freshness}`);
      return answer('the workspaces', answers.workspaces);
    },
    landingWorkspace: (accountId, workspaces) => {
      calls.push(
        `landing workspace ${accountId} ${workspaces.map(({ alias }) => alias).join(',')}`,
      );
      return answer('the landing workspace', answers.landingWorkspace);
    },
    landingBrains: (accountId, landed) => {
      calls.push(`landing projects ${accountId} ${landed.alias}`);
      return answer('the landing projects', answers.landingBrains);
    },
  };
  return { reads, calls };
}

const SIGNED_IN: AccountRead = { kind: 'signed-in', accountId: 'user_1' };

describe('walking the doorway to a destination', () => {
  test('the bare address reads the account, the cached workspaces, the landing, then its brains', async () => {
    const { reads, calls } = recordingReads({
      account: SIGNED_IN,
      workspaces: { kind: 'listed', workspaces: [DOCS, SALES] },
      landingWorkspace: { kind: 'chosen', workspace: SALES },
      landingBrains: listedBrains([HANDBOOK]),
    });
    expect(await settleBareDoorway(reads)).toEqual({
      kind: 'project',
      workspace: 'sales',
      brain: 'handbook',
    });
    expect(calls).toEqual([
      'account',
      'workspaces user_1 cached',
      'landing workspace user_1 docs,sales',
      'landing projects user_1 sales',
    ]);
  });

  test('a signed-out person is sent to sign in after only the account read', async () => {
    const { reads, calls } = recordingReads({ account: { kind: 'signed-out' } });
    expect(await settleDoorway(BY_ID, reads)).toEqual({ kind: 'sign-in' });
    expect(calls).toEqual(['account']);
  });

  test("a workspace by id reads fresh workspaces and that workspace's brains, never the landing", async () => {
    const { reads, calls } = recordingReads({
      account: SIGNED_IN,
      workspaces: { kind: 'listed', workspaces: [DOCS, SALES] },
      landingBrains: BRAINS_FAILED,
    });
    expect(await settleDoorway(BY_ID, reads)).toEqual({ kind: 'home', workspace: 'sales' });
    expect(calls).toEqual(['account', 'workspaces user_1 fresh', 'landing projects user_1 sales']);
  });

  test("a workspace's settings by id read no brain list", async () => {
    const { reads, calls } = recordingReads({
      account: SIGNED_IN,
      workspaces: { kind: 'listed', workspaces: [SALES] },
    });
    expect(await settleDoorway(SETTINGS_BY_ID, reads)).toEqual({
      kind: 'workspace-settings',
      workspace: 'sales',
      section: 'members',
    });
    expect(calls).toEqual(['account', 'workspaces user_1 fresh']);
  });

  test('an account with no workspace is sent to setup without reading any brain list', async () => {
    const { reads, calls } = recordingReads({
      account: SIGNED_IN,
      workspaces: { kind: 'listed', workspaces: [] },
      landingWorkspace: { kind: 'no-workspace' },
    });
    expect(await settleBareDoorway(reads)).toEqual({ kind: 'setup' });
    expect(calls).toEqual(['account', 'workspaces user_1 cached', 'landing workspace user_1 ']);
  });

  test('a failed read stops the walk and names what failed', async () => {
    const { reads, calls } = recordingReads({
      account: SIGNED_IN,
      workspaces: { kind: 'failed', cause: CAUSE },
    });
    expect(await settleBareDoorway(reads)).toEqual({
      kind: 'read-failed',
      read: 'workspaces',
      cause: CAUSE,
    });
    expect(calls).toEqual(['account', 'workspaces user_1 cached']);
  });
});

describe('where Go to Home leads', () => {
  test.each<{
    name: string;
    facts: DoorwayFacts;
    destination: ReturnType<typeof deriveHomeDestination>;
  }>([
    {
      name: 'to the doorway while the account is unread',
      facts: UNREAD_DOORWAY_FACTS,
      destination: { kind: 'doorway' },
    },
    {
      name: 'to the doorway once signed out',
      facts: { ...UNREAD_DOORWAY_FACTS, account: { kind: 'signed-out' } },
      destination: { kind: 'doorway' },
    },
    {
      name: 'to the doorway when the account cannot be read',
      facts: { ...UNREAD_DOORWAY_FACTS, account: { kind: 'failed', cause: CAUSE } },
      destination: { kind: 'doorway' },
    },
    {
      name: 'to the doorway while the workspaces are unread',
      facts: signedIn(),
      destination: { kind: 'doorway' },
    },
    {
      name: 'to the doorway when the workspaces cannot be read',
      facts: signedIn({ workspaces: { kind: 'failed', cause: CAUSE } }),
      destination: { kind: 'doorway' },
    },
    {
      name: "to the page's own workspace",
      facts: listing([DOCS, SALES]),
      destination: { kind: 'workspace', alias: 'sales' },
    },
    {
      name: 'to the doorway while the landing is unread',
      facts: listing([DOCS]),
      destination: { kind: 'doorway' },
    },
    {
      name: 'to setup with no workspace',
      facts: listing([], { landingWorkspace: { kind: 'no-workspace' } }),
      destination: { kind: 'setup' },
    },
    {
      name: "to the landing workspace's Home",
      facts: listing([DOCS], { landingWorkspace: { kind: 'chosen', workspace: DOCS } }),
      destination: { kind: 'workspace', alias: 'docs' },
    },
  ])('$name', ({ facts, destination }) => {
    expect(deriveHomeDestination({ workspaceAlias: 'sales', guestAlias: null }, facts)).toEqual(
      destination,
    );
  });

  test('to the workspace the page is a guest of', () => {
    expect(
      deriveHomeDestination({ workspaceAlias: 'design', guestAlias: 'design' }, listing([DOCS])),
    ).toEqual({
      kind: 'workspace',
      alias: 'design',
    });
  });
});

describe('what Go to Home knows from the queries it holds', () => {
  const FAILURE = new Error('the read failed');

  test.each<{
    name: string;
    accountId: string | undefined;
    ended: boolean;
    failure: Error | null;
    fact: DoorwayFacts['account'];
  }>([
    {
      name: 'a read account is signed in, even after the session ended',
      accountId: 'user_1',
      ended: true,
      failure: FAILURE,
      fact: { kind: 'signed-in', accountId: 'user_1' },
    },
    {
      name: 'an ended session with no account read is signed out',
      accountId: undefined,
      ended: true,
      failure: FAILURE,
      fact: { kind: 'signed-out' },
    },
    {
      name: 'a failed account read is a failure',
      accountId: undefined,
      ended: false,
      failure: FAILURE,
      fact: { kind: 'failed', cause: FAILURE },
    },
    {
      name: 'an account still loading is unread',
      accountId: undefined,
      ended: false,
      failure: null,
      fact: { kind: 'unread' },
    },
  ])('$name', ({ accountId, ended, failure, fact }) => {
    expect(deriveAccountFact(accountId, ended, failure)).toEqual(fact);
  });

  test.each<{
    name: string;
    workspaces: readonly ShellWorkspace[] | undefined;
    failure: Error | null;
    fact: DoorwayFacts['workspaces'];
  }>([
    {
      name: 'read workspaces are listed, even beside a later failure',
      workspaces: [DOCS],
      failure: FAILURE,
      fact: { kind: 'listed', workspaces: [DOCS] },
    },
    {
      name: 'a failed workspaces read is a failure',
      workspaces: undefined,
      failure: FAILURE,
      fact: { kind: 'failed', cause: FAILURE },
    },
    {
      name: 'workspaces still loading are unread',
      workspaces: undefined,
      failure: null,
      fact: { kind: 'unread' },
    },
  ])('$name', ({ workspaces, failure, fact }) => {
    expect(deriveWorkspacesFact(workspaces, failure)).toEqual(fact);
  });
});
