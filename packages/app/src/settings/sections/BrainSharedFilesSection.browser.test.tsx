import { act, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { brainDocumentSharesKey } from '@/lib/data/brain-document-shares';
import { sharedDocument } from '@/lib/data/brain-document-shares.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiDocumentShare,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { BrainPeopleSection } from './BrainPeopleSection';

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: DOCS_PATH,
};

const RAVI = {
  kind: 'guest',
  user: {
    id: 'user_ravi_00000000000000000000000',
    name: 'Ravi Menon',
    image: null,
    email: 'ravi@vendor.test',
  },
} as const;
const GIA = {
  kind: 'guest',
  user: {
    id: 'user_gia_000000000000000000000000',
    name: 'Gia Outside',
    image: null,
    email: null,
  },
} as const;
const SAM = {
  kind: 'member',
  user: {
    id: 'user_sam_000000000000000000000000',
    name: 'Sam Rivera',
    image: null,
    email: 'sam@acme.test',
  },
} as const;
const ALEX = {
  id: 'user_alex_00000000000000000000000',
  name: 'Alex Kim',
  image: null,
  email: 'alex@acme.test',
} as const;

type ShareRecipient =
  | Pick<Extract<SettingsApiDocumentShare, { kind: 'member' }>, 'kind' | 'user'>
  | Pick<Extract<SettingsApiDocumentShare, { kind: 'guest' }>, 'kind' | 'user'>;

let documentSeq = 0;
function share(person: ShareRecipient, name: string, sharedAt: string): SettingsApiDocumentShare {
  documentSeq += 1;
  const documentId = `00000000-0000-4000-8000-${String(documentSeq).padStart(12, '0')}`;
  return {
    document: sharedDocument(BRAIN_ID, documentId, `Plans/${name}`),
    ...person,
    role: 'viewer',
    sharedBy: ALEX,
    sharedAt,
    etag: `"${documentId}"`,
    createdAt: sharedAt,
  };
}

function docs(overrides: Partial<SettingsApiBrainSeed> = {}): SettingsApiBrainSeed {
  return {
    brainId: BRAIN_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Docs',
    alias: 'docs',
    audience: 'restricted',
    role: 'owner',
    people: [],
    ...overrides,
  };
}

function mount(shares: readonly SettingsApiDocumentShare[], seed: SettingsApiBrainSeed = docs()) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainPeopleSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          lostAccess={() => undefined}
          fileLink={(hash) => <FileAnchor href={`${DOCS_PATH}/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Try again</Button>
            </div>
          )}
        />
      ),
    {
      brainPath: DOCS_PATH,
      workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'member' }],
      brains: [seed],
      documentShares: { [BRAIN_ID]: shares },
    },
  );
}

async function sharedFilesTable(): Promise<HTMLElement> {
  return screen.findByRole('table', { name: 'Shared files' });
}

function personRows(table: HTMLElement): HTMLElement[] {
  return within(table).getAllByRole('row').slice(1);
}

function personOf(row: HTMLElement): string {
  const cell = within(row).getAllByRole('cell')[0];
  if (cell === undefined) throw new Error('Expected a name cell');
  const person = [GIA, RAVI, SAM].find(
    (entry) => within(cell).queryByText(entry.user.name) !== null,
  );
  if (person === undefined) throw new Error('Expected a known person');
  const guest = within(cell).queryByText('Guest') === null ? '' : ' (Guest)';
  const email =
    person.user.email !== null && within(cell).queryByText(person.user.email)
      ? ` ${person.user.email}`
      : '';
  return `${person.user.name}${guest}${email}`;
}

function fileNamesOf(row: HTMLElement): string[] {
  return within(row)
    .getAllByRole('listitem')
    .map((item) => within(item).getByRole('link').textContent ?? '');
}

const RAVI_FILES = [
  share(RAVI, 'Q3 plan', '2026-11-12T10:00:00.000Z'),
  share(RAVI, 'Pricing notes', '2026-11-10T10:00:00.000Z'),
  share(RAVI, 'Launch checklist', '2026-11-03T10:00:00.000Z'),
  share(RAVI, 'Roadmap draft', '2026-11-02T10:00:00.000Z'),
  share(RAVI, 'Vendor contract', '2026-10-30T10:00:00.000Z'),
];

describe('Shared files on brain People and access', () => {
  test('lists each person once, by their most recent share, with their files newest first', async () => {
    mount([
      share(SAM, 'plan', '2026-11-01T10:00:00.000Z'),
      ...RAVI_FILES.slice(0, 2).toReversed(),
      share(GIA, 'brief', '2026-11-17T10:00:00.000Z'),
    ]);

    const table = await sharedFilesTable();
    const rows = personRows(table);
    expect(rows.map(personOf)).toEqual([
      'Gia Outside (Guest)',
      'Ravi Menon (Guest) ravi@vendor.test',
      'Sam Rivera sam@acme.test',
    ]);
    expect(rows.map(fileNamesOf)).toEqual([['brief'], ['Q3 plan', 'Pricing notes'], ['plan']]);
    expect(
      within(rows[1] as HTMLElement)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Q3 planViewer', 'Pricing notesViewer']);
    expect(screen.getByText(/Files in this brain shared directly with people/)).toHaveTextContent(
      'Files in this brain shared directly with people. Guests are people outside Acme.',
    );
  });

  test('shows an unfamiliar grant without offering to remove it as a person', async () => {
    const { fake } = mount([]);
    fake.replaceEveryAnswer('brains.documentShares.list', {
      items: [{ kind: 'group' }],
      nextCursor: null,
    });
    const table = await sharedFilesTable();
    expect(within(table).getByText('Reload the page to see all sharing details.')).toBeVisible();
    expect(within(table).queryByRole('button')).toBeNull();
  });

  test('an unfamiliar grant might still let someone open a file after a direct share is removed', async () => {
    const file = share(RAVI, 'Plan', '2026-11-10T10:00:00.000Z');
    const h = mount([file]);
    h.fake.replaceEveryAnswer('brains.documentShares.list', {
      items: [file, { kind: 'group', document: file.document }],
      nextCursor: null,
    });
    await sharedFilesTable();
    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Plan shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveAccessibleDescription(
      "Ravi Menon may still be able to open this file through access this version of OpenKnowledge doesn't recognize.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));
    expect(
      await screen.findByRole('dialog', {
        name: "Removed Ravi Menon's direct access to Plan",
      }),
    ).toBeVisible();
  });

  test('lists a file shared with a role this version does not know, with no role named', async () => {
    mount([
      { ...share(SAM, 'plan', '2026-11-01T10:00:00.000Z'), role: 'commenter' },
      share(SAM, 'brief', '2026-10-30T10:00:00.000Z'),
    ]);

    const table = await sharedFilesTable();
    expect(
      within(personRows(table)[0] as HTMLElement)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['plan', 'briefViewer']);
  });

  test('shows a person’s first 3 files, then Show 2 more opens the rest in place', async () => {
    const h = mount(RAVI_FILES);
    const table = await sharedFilesTable();
    const [ravi] = personRows(table);
    if (!ravi) throw new Error('Expected Ravi’s row');
    expect(fileNamesOf(ravi)).toEqual(['Q3 plan', 'Pricing notes', 'Launch checklist']);
    const showMore = within(ravi).getByRole('button', {
      name: 'Show 2 more files shared with Ravi Menon',
    });
    expect(showMore.textContent).toBe('Show 2 more files');

    await h.user.click(showMore);

    expect(fileNamesOf(ravi)).toEqual([
      'Q3 plan',
      'Pricing notes',
      'Launch checklist',
      'Roadmap draft',
      'Vendor contract',
    ]);
    expect(within(ravi).queryByRole('button', { name: /^Show \d+ more/ })).toBeNull();
  });

  test('shows all of a person’s files, with no button, when only one more would be hidden', async () => {
    mount(RAVI_FILES.slice(0, 4));
    const [ravi] = personRows(await sharedFilesTable());
    if (!ravi) throw new Error('Expected Ravi’s row');

    expect(fileNamesOf(ravi)).toEqual([
      'Q3 plan',
      'Pricing notes',
      'Launch checklist',
      'Roadmap draft',
    ]);
    expect(within(ravi).queryByRole('button', { name: /^Show \d+ more/ })).toBeNull();
  });

  test('Show 2 more moves focus to the first file it reveals', async () => {
    const h = mount(RAVI_FILES);
    const [ravi] = personRows(await sharedFilesTable());
    if (!ravi) throw new Error('Expected Ravi’s row');
    within(ravi).getByRole('button', { name: 'Show 2 more files shared with Ravi Menon' }).focus();

    await h.user.keyboard('{Enter}');

    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(ravi).getByRole('link', { name: 'Roadmap draft' }),
      ),
    );
  });

  test('shows a loading placeholder while the shared files are first read', async () => {
    const h = mount(RAVI_FILES);
    const held = h.fake.hold('brains.documentShares.list');
    await held.reached;

    const section = await screen.findByRole('region', { name: 'Shared files' });
    expect(within(section).getByText('Loading')).toBeTruthy();
    expect(section.querySelector('[aria-busy="true"]')).not.toBeNull();

    held.release();
    expect(await sharedFilesTable()).toBeTruthy();
    expect(within(section).queryByText('Loading')).toBeNull();
  });

  test('a refresh that keeps conflicting replaces stale grants with a retry', async () => {
    const h = mount(RAVI_FILES);
    const table = await sharedFilesTable();
    within(table).getByRole('link', { name: 'Q3 plan' }).focus();
    const recover = h.fake.failEvery('brains.documentShares.list', { status: 409 });
    await act(() => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) }));

    const section = await screen.findByRole('region', { name: 'Shared files' });
    expect(await within(section).findByRole('alert')).toMatchTextContent(
      "Couldn't load the shared files.",
    );
    expect(within(section).queryByRole('table')).toBeNull();
    const heading = within(section).getByRole('heading', { name: 'Shared files' });
    expect(document.activeElement).toBe(heading);
    await h.user.tab();
    expect(document.activeElement).toBe(within(section).getByRole('button', { name: 'Try again' }));

    recover();
    await h.user.keyboard('{Enter}');
    expect(await sharedFilesTable()).toBeTruthy();
    expect(document.activeElement).toBe(heading);
  });

  test('returns focus to Shared files when a failed refresh removes an open file menu', async () => {
    const h = mount(RAVI_FILES);
    const table = await sharedFilesTable();
    within(table)
      .getByRole('button', { name: 'More actions for Q3 plan shared with Ravi Menon' })
      .focus();
    await h.user.keyboard('{ArrowDown}');
    const item = await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' });
    await waitFor(() => expect(document.activeElement).toBe(item));

    h.fake.failEvery('brains.documentShares.list', { status: 409 });
    await act(() => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) }));

    const section = screen.getByRole('region', { name: 'Shared files' });
    expect(await within(section).findByRole('alert')).toBeTruthy();
    const heading = within(section).getByRole('heading', { name: 'Shared files' });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    await h.user.tab();
    expect(document.activeElement).toBe(within(section).getByRole('button', { name: 'Try again' }));
  });

  test('a refresh keeps focus on a file that is still shared', async () => {
    const h = mount(RAVI_FILES);
    const table = await sharedFilesTable();
    const link = within(table).getByRole('link', { name: 'Q3 plan' });
    link.focus();
    h.fake.documentShares.set(BRAIN_ID, [
      ...RAVI_FILES,
      share(SAM, 'Budget', '2026-11-17T10:00:00.000Z'),
    ]);

    await act(() => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) }));

    expect(await within(table).findByRole('link', { name: 'Budget' })).toBeTruthy();
    expect(document.activeElement).toBe(link);
  });

  test('refresh failures and recovery preserve focus outside Shared files', async () => {
    const h = mount(RAVI_FILES);
    await sharedFilesTable();
    const invite = await screen.findByRole('button', { name: 'Invite people' });
    invite.focus();
    const recover = h.fake.failEvery('brains.documentShares.list', { status: 409 });

    await act(() => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) }));

    const section = screen.getByRole('region', { name: 'Shared files' });
    expect(await within(section).findByRole('alert')).toBeTruthy();
    expect(document.activeElement).toBe(invite);

    recover();
    await act(() => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) }));
    expect(await sharedFilesTable()).toBeTruthy();
    expect(document.activeElement).toBe(invite);
  });

  test('shows each file’s folder path when hovering its name', async () => {
    mount(RAVI_FILES.slice(0, 1));
    const [ravi] = personRows(await sharedFilesTable());
    if (!ravi) throw new Error('Expected Ravi’s row');

    expect(within(ravi).getByRole('link', { name: 'Q3 plan' }).getAttribute('title')).toBe(
      'Plans/Q3 plan.md',
    );
  });

  test('links each file name to its page in a new tab, with one menu per file and none per person', async () => {
    mount(RAVI_FILES.slice(0, 2));
    const [ravi] = personRows(await sharedFilesTable());
    if (!ravi) throw new Error('Expected Ravi’s row');

    const link = within(ravi).getByRole('link', { name: 'Pricing notes' });
    expect(link.getAttribute('href')).toBe('/acme/docs/#/Plans/Pricing%20notes.md');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
    expect(within(ravi).getAllByRole('button', { name: /^More actions for / })).toHaveLength(2);
    expect(within(ravi).queryByRole('button', { name: 'More actions for Ravi Menon' })).toBeNull();
  });

  test('stops sharing one file with one person using the listed grant', async () => {
    const files = RAVI_FILES.slice(0, 2);
    const h = mount(files);
    await sharedFilesTable();

    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Stop sharing Plans/Pricing notes.md with Ravi Menon?',
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const removals = h.fake.requests.filter(
      (request) => request.operation === 'brains.documents.access.remove',
    );
    expect(removals.map((request) => request.params)).toEqual([
      expect.objectContaining({
        documentId: files[1]?.document.id,
        userId: RAVI.user.id,
        ifMatch: files[1]?.etag,
      }),
    ]);
    await waitFor(async () =>
      expect(fileNamesOf(personRows(await sharedFilesTable())[0] as HTMLElement)).toEqual([
        'Q3 plan',
      ]),
    );
    expect(
      await screen.findByRole('dialog', {
        name: 'Stopped sharing Pricing notes with Ravi Menon',
      }),
    ).toBeTruthy();
  });

  test('Stop sharing waits for a current read of the same grant', async () => {
    const file = share(RAVI, 'Pricing notes', '2026-11-10T10:00:00.000Z');
    const h = mount([file]);
    await sharedFilesTable();
    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    const stop = within(dialog).getByRole('button', { name: 'Stop sharing' });
    expect(stop).toBeEnabled();

    const refresh = () => h.queries.invalidateQueries({ queryKey: brainDocumentSharesKey(SCOPE) });
    const held = h.fake.hold('brains.documentShares.list', { phase: 'request' });
    onTestFinished(() => held.release());
    const reading = refresh();
    await held.reached;
    await waitFor(() => expect(stop).toBeDisabled());
    held.release();
    await reading;
    await waitFor(() => expect(stop).toBeEnabled());

    const recover = h.fake.failEvery('brains.documentShares.list', { status: 409 });
    await act(refresh);
    await within(dialog).findByText("Couldn't load the shared files.");
    expect(stop).toBeDisabled();
    recover();
    h.fake.documentShares.set(BRAIN_ID, [{ ...file, etag: '"replacement"' }]);
    await act(refresh);
    await within(dialog).findByText('Who has access changed. Check the list and try again.');
    expect(stop).toBeDisabled();
    expect(
      h.fake.requests.some((request) => request.operation === 'brains.documents.access.remove'),
    ).toBe(false);
  });

  test('a stale removal cannot revoke a new share to the same person', async () => {
    const files = RAVI_FILES.slice(0, 2);
    const h = mount(files);
    await sharedFilesTable();
    const replacement = files.map((file) => ({ ...file, etag: '"replacement"' }));
    h.fake.documentShares.set(BRAIN_ID, replacement);

    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Who has access changed. Check the list and try again.',
    );
    expect(within(dialog).getByRole('button', { name: 'Stop sharing' })).toBeDisabled();
    expect(
      h.fake.requests
        .filter((request) => request.operation === 'brains.documents.access.remove')
        .map((request) => request.params.ifMatch),
    ).toEqual([files[1]?.etag]);
    expect(h.fake.documentShares.get(BRAIN_ID)).toEqual(replacement);
  });

  test('keeps the dialog open with the error, and the file listed, when stopping sharing fails', async () => {
    const h = mount(RAVI_FILES.slice(0, 2));
    await sharedFilesTable();
    h.fake.failNext('brains.documents.access.remove', { status: 503 });

    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't stop sharing Pricing notes with Ravi Menon. Try again.",
    );
    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(
      screen.queryByRole('dialog', {
        name: 'Stopped sharing Pricing notes with Ravi Menon',
      }),
    ).toBeNull();
    const behindDialog = screen.getByRole('table', { name: 'Shared files', hidden: true });
    expect(
      within(behindDialog)
        .getAllByRole('link', { hidden: true })
        .map((link) => link.textContent),
    ).toEqual(['Q3 plan', 'Pricing notes']);
  });

  test('stopping sharing someone’s last file takes them out of the list as soon as it is confirmed, while the shares are still being read again', async () => {
    const samFile = share(SAM, 'Budget', '2026-11-11T10:00:00.000Z');
    const raviFile = share(RAVI, 'Pricing notes', '2026-11-10T10:00:00.000Z');
    const h = mount([samFile, raviFile]);
    await sharedFilesTable();
    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    const reread = h.fake.hold('brains.documentShares.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));
    await reread.reached;

    expect(
      await screen.findByRole('dialog', {
        name: 'Stopped sharing Pricing notes with Ravi Menon',
      }),
    ).toBeTruthy();
    expect(personRows(await sharedFilesTable()).map(personOf)).toEqual([
      'Sam Rivera sam@acme.test',
    ]);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Shared files' })),
    );
  });

  test('stopping sharing one file with one person keeps their other files and the same file shared with others', async () => {
    const plan = share(RAVI, 'Q3 plan', '2026-11-12T10:00:00.000Z');
    const notes = share(RAVI, 'Pricing notes', '2026-11-10T10:00:00.000Z');
    const samPlan = {
      ...plan,
      ...SAM,
      etag: '"sam_grant"',
      sharedAt: '2026-11-11T10:00:00.000Z',
      createdAt: '2026-11-11T10:00:00.000Z',
    };
    const h = mount([plan, notes, samPlan]);
    await sharedFilesTable();
    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Q3 plan shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    const reread = h.fake.hold('brains.documentShares.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));
    await reread.reached;

    expect(
      await screen.findByRole('dialog', {
        name: 'Stopped sharing Q3 plan with Ravi Menon',
      }),
    ).toBeTruthy();
    const rows = personRows(await sharedFilesTable());
    expect(rows.map((row) => [personOf(row), fileNamesOf(row)])).toEqual([
      ['Sam Rivera sam@acme.test', ['Q3 plan']],
      ['Ravi Menon (Guest) ravi@vendor.test', ['Pricing notes']],
    ]);
  });

  test('says it is unclear, not that it failed, when the answer to stopping sharing never arrives', async () => {
    const h = mount(RAVI_FILES.slice(0, 2));
    await sharedFilesTable();
    h.fake.failNext('brains.documents.access.remove', { answer: 'none', applied: false });

    await h.user.click(
      screen.getByRole('button', { name: 'More actions for Pricing notes shared with Ravi Menon' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Stop sharing with Ravi' }));
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }));

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "It isn't clear whether Pricing notes is still shared with Ravi Menon. Reload the page to check.",
    );
    expect(within(dialog).queryByText(/Try again/)).toBeNull();
  });

  test('says so when no file is shared directly', async () => {
    mount([]);
    expect(await screen.findByText('No shared files yet')).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Shared files' })).toBeNull();
  });

  test('a Viewer, who cannot share, sees no Shared files and reads none', async () => {
    const h = mount(RAVI_FILES, docs({ role: 'viewer' }));
    await screen.findByRole('heading', { name: /^People with (direct )?access$/ });
    expect(screen.queryByRole('heading', { name: 'Shared files' })).toBeNull();
    expect(
      h.fake.requests.filter((request) => request.operation === 'brains.documentShares.list'),
    ).toEqual([]);
  });
});
