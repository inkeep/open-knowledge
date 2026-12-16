import { useQuery } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { shellQueries } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
  withWorkspaceGrants,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { thisPageCloudServer } from '@/lib/storage-scope';
import { BrainGeneralSection } from './BrainGeneralSection';

const ACME = 'ws_acme';
const GLOBEX = 'ws_globex';
const YOU = SETTINGS_API_ACCOUNT.userId;
const DOCS_PATH = '/acme/docs';
const PEOPLE_PATH = '/acme/docs/~/settings/people';
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: ACME,
  name: 'Docs',
  alias: 'docs',
  role: 'owner',
  audience: 'team',
};
const PRIVATE_DOCS: SettingsApiBrainSeed = { ...DOCS, audience: 'restricted' };
const ACME_WORKSPACE: SettingsApiWorkspaceSeed = {
  workspaceId: ACME,
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};
const GLOBEX_OWNED: SettingsApiWorkspaceSeed = {
  workspaceId: GLOBEX,
  name: 'Globex',
  alias: 'globex',
  role: 'owner',
};
const WORKSPACES: readonly SettingsApiWorkspaceSeed[] = [
  ACME_WORKSPACE,
  GLOBEX_OWNED,
  {
    workspaceId: 'ws_initech',
    name: 'Initech',
    alias: 'initech',
    role: 'member',
    canCreateBrains: false,
  },
];

const JORDAN_IN_BOTH = {
  userId: 'user_jordan',
  name: 'Jordan Lee',
  email: 'jordan@example.com',
  role: 'editor',
  workspaceIds: [ACME, GLOBEX],
} as const;
const MORGAN_IN_ACME = {
  userId: 'user_morgan',
  name: 'Morgan Diaz',
  email: 'morgan@example.com',
  role: 'viewer',
  workspaceIds: [ACME],
} as const;
const CASEY_NO_ROLE = {
  userId: 'user_casey',
  name: 'Casey Park',
  email: 'casey@example.com',
  role: null,
  workspaceIds: [ACME],
} as const;
const PRIYA_NO_ROLE_IN_BOTH = {
  userId: 'user_priya',
  name: 'Priya Shah',
  email: 'priya@example.com',
  role: null,
  workspaceIds: [ACME, GLOBEX],
} as const;
const GIA_GUEST_OF_BOTH = {
  userId: 'user_gia',
  name: 'Gia Guest',
  email: 'gia@vendor.example',
  role: null,
  workspaceIds: [],
  guestOf: [ACME, GLOBEX],
  acceptedFileInvitation: true,
  files: 1,
} as const;
const RAVI_GUEST_OF_ACME = {
  userId: 'user_ravi',
  name: 'Ravi Menon',
  email: 'ravi@vendor.example',
  role: null,
  workspaceIds: [],
  guestOf: [ACME],
  files: 3,
} as const;

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: YOU,
  workspaceId: ACME,
  brainId: DOCS.brainId,
  brainPath: DOCS_PATH,
};

function PeopleAnchor({ children, ...props }: ComponentProps<'a'>) {
  return (
    <a href={PEOPLE_PATH} {...props}>
      {children}
    </a>
  );
}

function ShellBrainNames({ workspaceId }: { readonly workspaceId: string }) {
  const brains = useQuery(shellQueries(YOU).brains(workspaceId));
  return (
    <ul aria-label={`Shell projects in ${workspaceId}`}>
      {brains.data?.items.map((brain) => (
        <li key={brain.id}>{brain.name}</li>
      ))}
    </ul>
  );
}

function mountTransfer({
  docs = DOCS,
  workspaces = WORKSPACES,
  others = [],
  moved = () => undefined,
  gone = () => undefined,
}: {
  readonly docs?: SettingsApiBrainSeed;
  readonly workspaces?: readonly SettingsApiWorkspaceSeed[];
  readonly others?: readonly SettingsApiBrainSeed[];
  readonly moved?: (target: { readonly workspace: string; readonly brain: string }) => void;
  readonly gone?: () => void;
} = {}) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <>
          <BrainGeneralSection
            host={host}
            scope={SCOPE}
            location={docs.name}
            open={() => undefined}
            deleted={gone}
            moved={moved}
            peopleLink={<PeopleAnchor />}
            workspaceName="Acme"
            workspaceAlias="acme"
            unavailable={({ retry }) => (
              <div role="alert">
                unavailable
                <Button onClick={retry}>Retry</Button>
              </div>
            )}
          />
          <ShellBrainNames workspaceId={ACME} />
          <ShellBrainNames workspaceId={GLOBEX} />
        </>
      ),
    { brainPath: DOCS_PATH, workspaces, brains: [docs, ...others] },
  );
}

type Mounted = ReturnType<typeof mountTransfer>;

interface SentTransfer {
  readonly targetWorkspaceId: string;
  readonly audience: string;
  readonly preview: string;
  readonly alias?: string;
}

function transfers(fake: SettingsApiFake): SentTransfer[] {
  return fake.requests
    .filter((request) => request.operation === 'brains.transfer')
    .map((request) => request.body as SentTransfer);
}

async function openTransfer(h: Mounted) {
  await h.user.click(await screen.findByRole('button', { name: 'Transfer to another workspace' }));
  return screen.findByRole('alertdialog', { name: 'Transfer Docs?' });
}

async function ready(dialog: HTMLElement) {
  const button = await within(dialog).findByRole('button', { name: 'Transfer' });
  await vi.waitFor(() =>
    expect(button instanceof HTMLButtonElement && button.disabled).toBe(false),
  );
  return button;
}

async function chooseAudience(h: Mounted, dialog: HTMLElement, option: string) {
  await h.user.click(
    within(dialog).getByRole('combobox', { name: 'Workspace access after the transfer' }),
  );
  await h.user.click(await screen.findByRole('option', { name: option }));
}

function whoKeepsAccess(dialog: HTMLElement): [string, string][] {
  const card = within(dialog).getByRole('region', { name: 'Who keeps access' });
  const who = within(card).getAllByRole('term');
  const what = within(card).getAllByRole('definition');
  return who.map((term, index) => [term.textContent ?? '', what[index]?.textContent ?? '']);
}

const NOTHING_ADDED =
  "People who lose access aren't invited or re-added automatically. You can add people to Globex after the transfer.";

function nothingAdded(dialog: HTMLElement) {
  return within(dialog).queryByText((_, element) =>
    element?.tagName === 'P' ? (element.textContent ?? '').startsWith(NOTHING_ADDED) : false,
  );
}

describe('Transfer to another workspace: the four cases', () => {
  test('Private to Private: people in the target keep their roles and files, everyone else loses access, and nothing is added', async () => {
    const moved = vi.fn();
    const h = mountTransfer({
      docs: {
        ...PRIVATE_DOCS,
        people: [JORDAN_IN_BOTH, MORGAN_IN_ACME, GIA_GUEST_OF_BOTH, RAVI_GUEST_OF_ACME],
      },
      moved,
    });
    const dialog = await openTransfer(h);
    const transfer = await ready(dialog);

    expect(whoKeepsAccess(dialog)).toEqual([
      ['People currently added to Docs who are in Globex', 'Keep their roles'],
      [
        'People with files currently shared with them directly who are members of Globex, or Guests there who accepted an invitation to Docs',
        'Keep access to those files',
      ],
      ["People currently added to Docs who aren't in Globex", 'Lose access'],
      [
        'People with files currently shared with them directly who are neither members of Globex nor Guests there who accepted an invitation to Docs',
        'Lose access to those files',
      ],
    ]);
    expect(nothingAdded(dialog)).not.toBeNull();
    expect(
      within(dialog).getByRole('link', { name: 'See who has access now' }).getAttribute('href'),
    ).toBe(PEOPLE_PATH);
    expect(transfer.dataset.variant).toBe('destructive');
    expect(within(dialog).queryByRole('button', { name: 'Next' })).toBeNull();

    await h.user.click(transfer);

    await vi.waitFor(() =>
      expect(moved).toHaveBeenCalledWith({ workspace: 'globex', brain: 'docs' }),
    );
    expect(transfers(h.fake)).toEqual([
      {
        targetWorkspaceId: GLOBEX,
        audience: 'restricted',
        preview: expect.stringMatching(/^preview_/),
      },
    ]);
    expect(h.fake.brains.get(DOCS.brainId)?.people.map((person) => person.userId)).toEqual([
      JORDAN_IN_BOTH.userId,
      GIA_GUEST_OF_BOTH.userId,
    ]);
  });

  test('Private to Open: the whole target can open it, and people added or sharing files outside the target lose access', async () => {
    const h = mountTransfer({
      docs: { ...PRIVATE_DOCS, people: [JORDAN_IN_BOTH, MORGAN_IN_ACME, RAVI_GUEST_OF_ACME] },
    });
    const dialog = await openTransfer(h);
    await chooseAudience(h, dialog, 'Everyone in Globex');
    await ready(dialog);

    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)).toEqual([
        ['Everyone in Globex', 'Can open and edit it'],
        ["People currently added to Docs who aren't in Globex", 'Lose access'],
        [
          'People with files currently shared with them directly who are neither members of Globex nor Guests there who accepted an invitation to Docs',
          'Lose access to those files',
        ],
      ]),
    );
    expect(nothingAdded(dialog)).not.toBeNull();
  });

  test('Open to Open: the whole target can open it, and one row covers everyone of the old workspace outside the target, added or not', async () => {
    const h = mountTransfer({
      docs: {
        ...DOCS,
        people: [
          JORDAN_IN_BOTH,
          MORGAN_IN_ACME,
          CASEY_NO_ROLE,
          GIA_GUEST_OF_BOTH,
          RAVI_GUEST_OF_ACME,
        ],
      },
    });
    const dialog = await openTransfer(h);
    const transfer = await ready(dialog);

    expect(whoKeepsAccess(dialog)).toEqual([
      ['Everyone in Globex', 'Can open and edit it'],
      ["Everyone in Acme who isn't in Globex", 'Loses access'],
      [
        'People with files currently shared with them directly who are neither members of Globex nor Guests there who accepted an invitation to Docs',
        'Lose access to those files',
      ],
    ]);
    expect(transfer.dataset.variant).toBe('destructive');
  });

  test('Open to Private: everyone in the old workspace not added to it loses access, even people in the target', async () => {
    const h = mountTransfer({
      docs: {
        ...DOCS,
        people: [
          JORDAN_IN_BOTH,
          MORGAN_IN_ACME,
          CASEY_NO_ROLE,
          PRIYA_NO_ROLE_IN_BOTH,
          GIA_GUEST_OF_BOTH,
          RAVI_GUEST_OF_ACME,
        ],
      },
    });
    const dialog = await openTransfer(h);
    await chooseAudience(h, dialog, 'Only people added');
    await ready(dialog);

    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)).toEqual([
        ['People currently added to Docs who are in Globex', 'Keep their roles'],
        [
          'People with files currently shared with them directly who are members of Globex, or Guests there who accepted an invitation to Docs',
          'Keep access to those files',
        ],
        ["People currently added to Docs who aren't in Globex", 'Lose access'],
        ["Everyone in Acme who isn't currently added to Docs", 'Loses access'],
        [
          'People with files currently shared with them directly who are neither members of Globex nor Guests there who accepted an invitation to Docs',
          'Lose access to those files',
        ],
      ]),
    );
  });
  test('Open to Private: a person in both workspaces who loses the brain keeps the files shared with them, and both rows show', async () => {
    const h = mountTransfer({
      docs: { ...DOCS, people: [{ ...PRIYA_NO_ROLE_IN_BOTH, files: 1 }] },
    });
    const dialog = await openTransfer(h);
    await chooseAudience(h, dialog, 'Only people added');
    await ready(dialog);

    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)).toEqual([
        [
          'People with files currently shared with them directly who are members of Globex, or Guests there who accepted an invitation to Docs',
          'Keep access to those files',
        ],
        ["Everyone in Acme who isn't currently added to Docs", 'Loses access'],
      ]),
    );
  });

  test('Private to Private: a Guest of the target who accepted no invitation to the brain loses the files shared with them', async () => {
    const h = mountTransfer({
      docs: {
        ...PRIVATE_DOCS,
        people: [{ ...GIA_GUEST_OF_BOTH, acceptedFileInvitation: false }],
      },
    });
    const dialog = await openTransfer(h);
    await ready(dialog);

    expect(whoKeepsAccess(dialog)).toEqual([
      [
        'People with files currently shared with them directly who are neither members of Globex nor Guests there who accepted an invitation to Docs',
        'Lose access to those files',
      ],
    ]);
  });
});

describe('Transfer to another workspace: who keeps access', () => {
  test('when nobody loses access, one row says so, with no note or link, and Transfer is the primary button', async () => {
    const moved = vi.fn();
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [JORDAN_IN_BOTH] }, moved });
    const dialog = await openTransfer(h);
    const transfer = await ready(dialog);

    expect(whoKeepsAccess(dialog)).toEqual([
      ['Everyone who can open it today', "Keep access. They're all in Globex"],
    ]);
    expect(nothingAdded(dialog)).toBeNull();
    expect(within(dialog).queryByRole('link', { name: 'See who has access now' })).toBeNull();
    expect(transfer.dataset.variant).toBe('default');

    await h.user.click(transfer);

    await vi.waitFor(() =>
      expect(moved).toHaveBeenCalledWith({ workspace: 'globex', brain: 'docs' }),
    );
  });

  test('when nobody loses access on a brain opening to the whole target, the one row is the same', async () => {
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [JORDAN_IN_BOTH] } });
    const dialog = await openTransfer(h);
    await chooseAudience(h, dialog, 'Everyone in Globex');
    const transfer = await ready(dialog);

    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)).toEqual([
        ['Everyone who can open it today', "Keep access. They're all in Globex"],
      ]),
    );
    expect(transfer.dataset.variant).toBe('default');
  });

  test("into a workspace where you can't invite people, the note doesn't offer to add people there and still links to who has access now", async () => {
    const h = mountTransfer({
      docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] },
      workspaces: [ACME_WORKSPACE, { ...GLOBEX_OWNED, role: 'member' }],
    });
    const dialog = await openTransfer(h);
    await ready(dialog);

    expect(whoKeepsAccess(dialog)).toEqual([
      ["People currently added to Docs who aren't in Globex", 'Lose access'],
    ]);
    const note = within(dialog).getByText((_, element) =>
      element?.tagName === 'P'
        ? (element.textContent ?? '').startsWith("People who lose access aren't invited")
        : false,
    );
    expect(note.textContent).toBe(
      "People who lose access aren't invited or re-added automatically. See who has access now",
    );
    expect(
      within(note).getByRole('link', { name: 'See who has access now' }).getAttribute('href'),
    ).toBe(PEOPLE_PATH);
  });

  test('a preview that changed before the transfer is refused, read again, and transfers on the next try', async () => {
    const moved = vi.fn();
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [JORDAN_IN_BOTH] }, moved });
    const dialog = await openTransfer(h);
    await ready(dialog);
    const state = h.fake.brains.get(DOCS.brainId);
    if (state === undefined) throw new Error('Docs is missing from the fake');
    state.people = [...state.people, { ...MORGAN_IN_ACME }];

    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who can open this brain just changed. Check who keeps access and transfer again.',
    );
    expect(moved).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)).toContainEqual([
        "People currently added to Docs who aren't in Globex",
        'Lose access',
      ]),
    );

    await h.user.click(await ready(dialog));

    await vi.waitFor(() => expect(moved).toHaveBeenCalledOnce());
    const [first, second] = transfers(h.fake);
    expect(first?.preview).not.toBe(second?.preview);
  });

  test('a role change with the same transfer effects requires a new preview', async () => {
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] } });
    const dialog = await openTransfer(h);
    await ready(dialog);
    const state = h.fake.brains.get(DOCS.brainId);
    if (state === undefined) throw new Error('Docs is missing from the fake');
    state.roleRevisions.set(MORGAN_IN_ACME.userId, 2);

    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who can open this brain just changed. Check who keeps access and transfer again.',
    );
    expect(transfers(h.fake)).toHaveLength(1);
    await h.user.click(await ready(dialog));
    await vi.waitFor(() => expect(transfers(h.fake)).toHaveLength(2));
    const [first, second] = transfers(h.fake);
    expect(first?.preview).not.toBe(second?.preview);
  });

  test('a rejected transfer preview stays unavailable if the refresh fails', async () => {
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] } });
    const dialog = await openTransfer(h);
    const transfer = await ready(dialog);
    const state = h.fake.brains.get(DOCS.brainId);
    if (state === undefined) throw new Error('Docs is missing from the fake');
    state.roleRevisions.set(MORGAN_IN_ACME.userId, 2);
    h.fake.failNext('brains.transfers.preview', { status: 400 });
    await h.user.click(transfer);

    expect(await within(dialog).findByText("Couldn't check who can open this brain.")).toBeTruthy();
    expect(transfer).toBeDisabled();
    expect(within(dialog).queryByRole('region', { name: 'Who keeps access' })).toBeNull();
    expect(transfers(h.fake)).toHaveLength(1);
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await h.user.click(await ready(dialog));
    await vi.waitFor(() => expect(transfers(h.fake)).toHaveLength(2));
    const [first, second] = transfers(h.fake);
    expect(first?.preview).not.toBe(second?.preview);
  });

  test('a preview the destination refuses for good says why and offers no Try again', async () => {
    const h = mountTransfer();
    h.fake.failNext('brains.transfers.preview', { status: 404 });
    const dialog = await openTransfer(h);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Globex is no longer available. Pick another workspace.',
    );
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  test.for([['a personal workspace', 'personal']] as const)(
    'transferring to %s keeps the brain private',
    async ([, kind]) => {
      const h = mountTransfer({
        docs: { ...DOCS, people: [MORGAN_IN_ACME] },
        workspaces: [ACME_WORKSPACE, { ...GLOBEX_OWNED, kind }],
      });
      const dialog = await openTransfer(h);
      expect(
        within(dialog).queryByRole('combobox', { name: 'Workspace access after the transfer' }),
      ).toBeNull();
      expect(within(dialog).getByRole('row', { name: /Workspace access/ }).textContent).toContain(
        'Only people added',
      );
      await h.user.click(await ready(dialog));
      await vi.waitFor(() => expect(transfers(h.fake)).toHaveLength(1));
      expect(transfers(h.fake)[0]).toMatchObject({ audience: 'restricted' });
    },
  );

  test.for([
    {
      app: 'web',
      bridge: undefined,
      note: "This version of OpenKnowledge doesn't recognize this brain's Workspace access. Reload the page to get the latest version, or transfer now to replace it with the Workspace access after the transfer.",
    },
    {
      app: 'desktop',
      bridge: { config: { cloudServer: thisPageCloudServer() } },
      note: "This version of OpenKnowledge doesn't recognize this brain's Workspace access. Update OpenKnowledge to see it, or transfer now to replace it with the Workspace access after the transfer.",
    },
  ])(
    "in the $app app, general access this version doesn't recognize shows as unknown today, says how to get a version that can or that transferring now replaces it, and the transfer starts from Only people added",
    async ({ bridge, note }) => {
      if (bridge !== undefined) {
        vi.stubGlobal('okDesktop', bridge);
        onTestFinished(() => {
          vi.unstubAllGlobals();
        });
      }
      const h = mountTransfer({ docs: { ...DOCS, audience: 'organization' } });
      const dialog = await openTransfer(h);
      const row = within(dialog).getByRole('row', { name: /Workspace access/ });

      expect(
        within(row)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      ).toEqual(['Unknown', 'Only people added']);
      expect(within(dialog).getByText(note)).not.toBeNull();
      await h.user.click(await ready(dialog));
      await vi.waitFor(() => expect(transfers(h.fake)).toHaveLength(1));
      expect(transfers(h.fake)[0]).toMatchObject({ audience: 'restricted' });
    },
  );
});

describe('Transfer to another workspace: refusals and destinations', () => {
  test('when the address is taken in the new workspace, a new one is asked for and used', async () => {
    const moved = vi.fn();
    const h = mountTransfer({
      others: [
        {
          brainId: 'b1c2d3e4-0000-4000-8000-000000000001',
          workspaceId: GLOBEX,
          name: 'Their docs',
          alias: 'docs',
        },
      ],
      moved,
    });
    const dialog = await openTransfer(h);
    await h.user.click(await ready(dialog));

    const address = (await within(dialog).findByRole('textbox', {
      name: 'Slug in Globex',
    })) as HTMLInputElement;
    expect(address.value).toBe('docs-2');
    expect(address.getAttribute('aria-invalid')).toBe('true');
    await vi.waitFor(() => expect(document.activeElement).toBe(address));
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Globex already uses the slug docs. Pick another.',
    );
    await h.user.clear(address);
    await h.user.type(address, 'team docs');
    expect(address.value).toBe('team-docs');
    await h.user.click(await ready(dialog));

    await vi.waitFor(() =>
      expect(moved).toHaveBeenCalledWith({ workspace: 'globex', brain: 'team-docs' }),
    );
  });

  test('a workspace at its plan limit says so and nothing is transferred', async () => {
    const moved = vi.fn();
    const h = mountTransfer({
      workspaces: WORKSPACES.map((workspace) =>
        workspace.workspaceId === GLOBEX ? { ...workspace, brainLimit: 0 } : workspace,
      ),
      moved,
    });
    const dialog = await openTransfer(h);
    await h.user.click(await ready(dialog));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Globex is at its plan's brain limit.",
    );
    expect(moved).not.toHaveBeenCalled();
    expect(h.fake.brains.get(DOCS.brainId)?.brain.workspaceId).toBe(ACME);
  });

  test("a read-only workspace of the brain's own says the brain can't be transferred out of it", async () => {
    const h = mountTransfer({
      workspaces: WORKSPACES.map((workspace) =>
        workspace.workspaceId === ACME
          ? {
              ...workspace,
              access: {
                state: 'read_only',
                readOnlyAt: '2027-01-31T12:00:00.000Z',
              },
            }
          : workspace,
      ),
    });
    const dialog = await openTransfer(h);
    await h.user.click(await ready(dialog));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Acme is read-only until a workspace owner subscribes, so this brain can't be transferred out of it.",
    );
    expect(h.fake.brains.get(DOCS.brainId)?.brain.workspaceId).toBe(ACME);
  });

  test('a transfer blocked by a refused access update says the brain needs a fix', async () => {
    const h = mountTransfer();
    const dialog = await openTransfer(h);
    h.fake.failNext('brains.transfer', {
      status: 409,
      data: {
        reason: 'brain_access_blocked',
        brainId: 'brain-1',
        retryable: false,
      },
    });
    await h.user.click(await ready(dialog));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "This brain can't be transferred until we fix a problem with its access.",
    );
  });

  test('a transfer whose answer is lost while the brain cannot be read says the outcome is unknown', async () => {
    const moved = vi.fn();
    const h = mountTransfer({ moved });
    const dialog = await openTransfer(h);
    await ready(dialog);
    h.fake.failNext('brains.transfer', { answer: 'none', applied: true });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });
    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether the brain was transferred. Reload the page to check.",
    );
    expect(moved).not.toHaveBeenCalled();
  });

  test('while the transfer is in flight the dialog says so and Escape does not close it', async () => {
    const moved = vi.fn();
    const h = mountTransfer({ moved });
    const dialog = await openTransfer(h);
    await ready(dialog);
    const answer = h.fake.hold('brains.transfer');
    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));
    await answer.reached;
    await h.user.keyboard('{Escape}');

    expect(screen.getByRole('alertdialog', { name: 'Transfer Docs?' })).toBe(dialog);
    expect(within(dialog).getByRole('status').textContent).toBe('Transferring');
    answer.release();
    await vi.waitFor(() => expect(moved).toHaveBeenCalledOnce());
  });

  test('a preview that cannot be read says so and loads on retry', async () => {
    const h = mountTransfer();
    h.fake.failNext('brains.transfers.preview', { status: 400 });
    const dialog = await openTransfer(h);

    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      "Couldn't check who can open this brain.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await ready(dialog);
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  test('in the web app, a preview naming a kind of person this version does not know asks to reload the page and transfers nothing', async () => {
    const h = mountTransfer();
    h.fake.replaceEveryAnswer('brains.transfers.preview', {
      brainId: DOCS.brainId,
      workspaceId: GLOBEX,
      audience: 'restricted',
      preview: 'preview-with-unknown-kind',
      affected: ['keeps_role', 'loses_guest_access'],
    });
    const dialog = await openTransfer(h);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "This version of OpenKnowledge can't read who can open this brain. Reload the page to get the latest version.",
    );
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(within(dialog).queryByRole('region', { name: 'Who keeps access' })).toBeNull();
    const transfer = within(dialog).getByRole('button', { name: 'Transfer' });
    expect(transfer instanceof HTMLButtonElement && transfer.disabled).toBe(true);
    expect(transfers(h.fake)).toEqual([]);
  });

  test('a workspace you picked that stops taking brains stays named, says to pick another, and cannot be sent to', async () => {
    const h = mountTransfer({
      workspaces: [
        ...WORKSPACES,
        { workspaceId: 'ws_hooli', name: 'Hooli', alias: 'hooli', role: 'member' },
      ],
    });
    const dialog = await openTransfer(h);
    await ready(dialog);
    h.fake.workspaces = h.fake.workspaces.map((workspace) =>
      workspace.id === GLOBEX
        ? withWorkspaceGrants(workspace, { canCreateBrains: false })
        : workspace,
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "You can't transfer this brain to Globex.",
    );
    expect(
      within(dialog).getByRole('combobox', { name: 'Workspace after the transfer' }).textContent,
    ).toContain('Globex');
  });

  test('with no other workspace to create brains in, Transfer is hidden and Delete stays available', async () => {
    const h = mountTransfer({
      workspaces: WORKSPACES.filter((workspace) => workspace.workspaceId !== GLOBEX),
    });
    await screen.findByRole('button', { name: 'Delete brain' });
    await h.queries.fetchQuery(shellQueries(YOU).workspaces());

    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Transfer to another workspace' })).toBeNull(),
    );
  });
});

describe('Transfer to another workspace: the link and the card while things change', () => {
  test('See who has access now keeps a visible keyboard focus outline in forced colors', async () => {
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] } });
    const dialog = await openTransfer(h);
    await ready(dialog);
    const link = within(dialog).getByRole('link', { name: 'See who has access now' });
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }],
    });
    expect(matchMedia('(forced-colors: active)').matches).toBe(true);
    expect(getComputedStyle(link).outlineStyle).toBe('none');

    link.focus();
    await h.user.tab({ shift: true });
    expect(document.activeElement).not.toBe(link);
    await h.user.tab();

    expect(link.matches(':focus-visible')).toBe(true);
    const focused = getComputedStyle(link);
    expect(focused.boxShadow).toBe('none');
    expect(focused.outlineStyle).not.toBe('none');
    expect(Number.parseFloat(focused.outlineWidth)).toBeGreaterThan(0);
  });

  test('while the transfer is in flight, See who has access now cannot take you away from it', async () => {
    const moved = vi.fn();
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] }, moved });
    const dialog = await openTransfer(h);
    await ready(dialog);
    expect(within(dialog).getByRole('link', { name: 'See who has access now' })).toBeTruthy();
    const answer = h.fake.hold('brains.transfer');
    await h.user.click(within(dialog).getByRole('button', { name: 'Transfer' }));
    await answer.reached;

    expect(within(dialog).queryByRole('link', { name: 'See who has access now' })).toBeNull();
    expect(within(dialog).getByText('See who has access now')).toBeTruthy();
    answer.release();
    await vi.waitFor(() => expect(moved).toHaveBeenCalledOnce());
  });

  test('changing the audience updates the card inside one live region that stays mounted while the preview loads', async () => {
    const h = mountTransfer({ docs: { ...PRIVATE_DOCS, people: [MORGAN_IN_ACME] } });
    const dialog = await openTransfer(h);
    await ready(dialog);
    const live = within(dialog)
      .getByRole('region', { name: 'Who keeps access' })
      .closest('[aria-live="polite"]');
    expect(live).not.toBeNull();
    const read = h.fake.hold('brains.transfers.preview');
    await chooseAudience(h, dialog, 'Everyone in Globex');
    await read.reached;

    expect(live?.isConnected).toBe(true);
    expect(live?.getAttribute('aria-busy')).toBe('true');
    read.release();
    await vi.waitFor(() =>
      expect(whoKeepsAccess(dialog)[0]).toEqual(['Everyone in Globex', 'Can open and edit it']),
    );
    expect(
      within(dialog)
        .getByRole('region', { name: 'Who keeps access' })
        .closest('[aria-live="polite"]'),
    ).toBe(live);
    expect(live?.getAttribute('aria-busy')).toBe('false');
  });
});
