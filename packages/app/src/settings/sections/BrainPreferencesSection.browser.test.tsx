import { type BrainIdentity, brainIdOnWire } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, type CloudBrain } from '@inkeep/openknowledge-core/public-api';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import type { StoredValues, UnreadableSettings } from '@inkeep/openknowledge-core/settings';
import { act, screen, within } from '@testing-library/react';
import { type ComponentType, useEffect, useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { CloudWebSettingsRoot } from '@/cloud-web/CloudWebSettingsRoot';
import { Button } from '@/components/ui/base-button';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { invalidateChannelResources } from '@/lib/data/resource';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiBrainSettingsSeed,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import {
  cloudBrainIdentity,
  deviceBrainIdentity,
  fakeSettingsPlace,
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import { setFolderSync } from '@/lib/folder-sync-store';
import { isolatePath } from '@/lib/path-utils';
import { thisPageCloudServer } from '@/lib/storage-scope';
import {
  boxOf,
  ROW_AT_REST,
  ROW_SAVED,
  recordSettingsRow,
  savedCheckOf,
  settingsRowOf,
  statesBeforeSavedWindowEnds,
  statesOf,
  untilSaved,
} from '@/settings/kit/settings-row.test-helper';
import { brainSettingsKey } from '@/settings/root/brain-settings';
import { SettingsRoot } from '@/settings/root/settings-root';
import {
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { BrainPreferencesSection } from './BrainPreferencesSection';

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: WORKSPACE_ID,
  name: 'Docs',
  alias: 'docs',
  role: 'editor',
};
const CLOUD_DOCS: BrainIdentity = cloudBrainIdentity(DOCS.brainId);
const FOLDER: BrainIdentity = deviceBrainIdentity('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
const BRAINS = [
  ['a Cloud brain', CLOUD_DOCS],
  ['a folder brain', FOLDER],
] as const;

const LINKS = 'validation.links';
const FOLDER_PATH = 'content.attachmentFolderPath';
const SAVED_SHOWN: StoredValues = { [LINKS]: 'on' };
const NOT_IN_USE = "The saved value can't be used, so the default is in effect.";
const NOT_RECOGNIZED_ON_WEB =
  "This version of OpenKnowledge doesn't recognize the saved value, so the default is in effect. Choose a value, or reload the page to get the latest version.";
const NOT_RECOGNIZED_ON_DESKTOP =
  "This version of OpenKnowledge doesn't recognize the saved value, so the default is in effect. Choose a value, or update OpenKnowledge to use it.";
const NOTHING_PICKED = 'Choose a value';
const WRITTEN_AS_ONE_KEY =
  "validation.links is written as one key, so it isn't read. Write it nested instead: validation: { links: <value> }";
const SETTINGS_FILE = '.openknowledge/config.yml';
const UNREADABLE_TITLE = "This brain's settings file can't be read";

const OUTSIDE_BRAIN = 'Path cannot contain ".."';
const SURROUNDING_SPACE = 'Remove the spaces at the start or end of the path.';
const RESERVED_CHARACTER = 'Folder names cannot contain \u2066< > : " \\ | ? *\u2069.';
const RESERVED_FOLDER =
  'Folder path cannot be inside \u2066.openknowledge\u2069, \u2066.git\u2069 or \u2066.ok\u2069.';

interface FilesAndLinksMount {
  readonly brain?: BrainIdentity;
  readonly role?: SettingsApiBrainSeed['role'];
  readonly stored?: StoredValues;
  readonly unreadable?: UnreadableSettings;
  readonly misplaced?: readonly string[];
  readonly others?: Readonly<Record<string, SettingsApiBrainSettingsSeed>>;
  readonly view?: ComponentType;
}

function FilesAndLinks() {
  return (
    <BrainPreferencesSection
      location="Docs"
      open={() => undefined}
      unavailable={({ retry }) => (
        <div role="alert">
          unavailable
          <Button onClick={retry}>Retry</Button>
        </div>
      )}
    />
  );
}

const leaveFilesAndLinks = { now: () => {} };

function LeavableFilesAndLinks() {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    leaveFilesAndLinks.now = () => setShown(false);
  });
  return shown ? <FilesAndLinks /> : null;
}

function mountFilesAndLinks({
  brain = CLOUD_DOCS,
  role = 'editor',
  stored = SAVED_SHOWN,
  unreadable,
  misplaced,
  others = {},
  view: View = FilesAndLinks,
}: FilesAndLinksMount = {}) {
  return mountSettingsSection(({ brainPath }) => (brainPath === null ? null : <View />), {
    brainPath: DOCS_PATH,
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [{ ...DOCS, role }],
    brainSettings: {
      ...others,
      [brainIdOnWire(brain)]: {
        stored,
        ...(unreadable === undefined ? {} : { unreadable }),
        ...(misplaced === undefined ? {} : { misplaced }),
      },
    },
    brain,
  });
}

const UNPAID_HOLD = { state: 'read_only', readOnlyAt: '2026-10-01T00:00:00.000Z' } as const;

function mountCloudFilesAndLinks({
  role = 'editor',
  unpaid = false,
  accessUnpaid = unpaid,
}: {
  readonly role?: BrainRole;
  readonly unpaid?: boolean;
  readonly accessUnpaid?: boolean;
} = {}) {
  const access = {
    kind: 'member',
    principalId: SETTINGS_API_ACCOUNT.id,
    brain: {
      kind: 'cloud',
      id: DOCS.brainId,
      workspaceId: WORKSPACE_ID,
      name: DOCS.name,
      alias: DOCS.alias,
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role, workspaceReadOnly: accessUnpaid }),
      lastOpenedAt: null,
      owners: [],
    } satisfies CloudBrain,
  } as const;
  return mountSettingsSection(
    ({ brainPath }) =>
      brainPath === null ? null : (
        <CloudWebSettingsRoot access={access}>
          <FilesAndLinks />
        </CloudWebSettingsRoot>
      ),
    {
      brainPath: DOCS_PATH,
      workspaces: [
        {
          workspaceId: WORKSPACE_ID,
          name: 'Acme',
          alias: 'acme',
          role: 'owner',
          ...(unpaid ? { access: UNPAID_HOLD } : {}),
        },
      ],
      brains: [{ ...DOCS, role }],
      brainSettings: { [DOCS.brainId]: { stored: { [LINKS]: 'off' } } },
    },
  );
}

function writes(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'brains.settings.update');
}

function reads(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'brains.settings.get');
}

function storedOf(fake: SettingsApiFake, brain: BrainIdentity = CLOUD_DOCS): StoredValues {
  return fake.brainSettings.get(brainIdOnWire(brain))?.stored ?? {};
}

function rowStatus(): string {
  const row =
    screen.queryByRole('group', { name: 'Broken internal links' }) ??
    screen
      .getByText('Broken internal links', { selector: '[data-slot="field-label"]' })
      .closest('[data-slot="field"]');
  const status = row?.querySelector('[data-status]');
  if (status === null || status === undefined) {
    throw new Error('no status region in the Broken internal links row');
  }
  return status.textContent ?? '';
}

function brokenLinks(): Promise<HTMLElement> {
  return screen.findByRole('combobox', { name: 'Broken internal links' });
}

async function pick(h: SettingsSectionHarness, option: string) {
  await h.user.click(await brokenLinks());
  await h.user.click(await screen.findByRole('option', { name: option }));
  await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}

async function checkedOption(): Promise<string> {
  const shown = (await brokenLinks()).querySelector('[data-slot="select-value"]');
  return shown?.textContent ?? '';
}

async function shownLocation(): Promise<string> {
  const location = await screen.findByRole('combobox', { name: 'Location' });
  return location.querySelector('[data-slot="select-value"]')?.textContent ?? '';
}

async function pickLocation(h: SettingsSectionHarness, option: string) {
  await h.user.click(await screen.findByRole('combobox', { name: 'Location' }));
  await h.user.click(await screen.findByRole('option', { name: option }));
  await vi.waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}

function toastTitles(type: 'success' | 'error'): string[] {
  return shownNotices()
    .filter((notice) => notice.type === type)
    .map(({ title }) => title ?? '');
}

function errorToasts(): { readonly title: string; readonly description: string }[] {
  return shownNotices()
    .filter((notice) => notice.type === 'error')
    .map(({ title, description }) => ({
      title: title ?? '',
      description: description ?? '',
    }));
}

async function readAfterSignal(h: SettingsSectionHarness, brain: BrainIdentity) {
  const before = reads(h.fake).length;
  act(() => invalidateChannelResources(['settings']));
  await vi.waitFor(() => expect(reads(h.fake)).toHaveLength(before + 1));
  await vi.waitFor(() =>
    expect(h.queries.isFetching({ queryKey: brainSettingsKey(fakeSettingsPlace(brain)) })).toBe(0),
  );
}

const OTHER_ACCOUNT = {
  ...SETTINGS_API_ACCOUNT,
  id: 'user_someone_else',
  email: 'someone.else@example.com',
};

function accountNamedBy(request: { readonly init: RequestInit }): string | null {
  return new Headers(request.init.headers).get('openknowledge-expected-principal-id');
}

function folderDialog(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Edit folder' });
}

async function openFolder(h: SettingsSectionHarness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Edit folder' }));
  return within(await screen.findByRole('dialog', { name: 'Edit folder' })).getByRole('textbox', {
    name: 'Folder',
  });
}

async function saveFolder(h: SettingsSectionHarness, typed: string) {
  const folder = await openFolder(h);
  await h.user.clear(folder);
  if (typed !== '') await h.user.type(folder, typed);
  await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
}

async function closedFolderDialog() {
  await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit folder' })).toBeNull());
}

function folderRefusal(): string | null {
  const refusal = folderDialog().querySelector('[data-slot="field-error"]');
  return refusal === null ? null : refusal.textContent;
}

async function unreadableNotice(): Promise<HTMLElement> {
  const title = await screen.findByText(UNREADABLE_TITLE);
  const notice = title.closest<HTMLElement>('[role="status"]');
  if (notice === null) throw new Error('the unreadable settings line is not a status');
  return notice;
}

async function shownFolder(): Promise<string> {
  const edit = await screen.findByRole('button', { name: 'Edit folder' });
  const [valueId = ''] = (edit.getAttribute('aria-describedby') ?? '').split(' ');
  const value = document.getElementById(valueId);
  return value?.textContent ?? '';
}

function otherBrainOf(brain: BrainIdentity): string {
  return brainIdOnWire(brain) === brainIdOnWire(FOLDER) ? DOCS.brainId : brainIdOnWire(FOLDER);
}

describe('Files and links, bound by setting name', () => {
  test.each(BRAINS)(
    'told only that it is for %s, the section shows a row for each setting with the value that brain keeps',
    async (_kind, brain) => {
      mountFilesAndLinks({
        brain,
        stored: { [LINKS]: 'off', [FOLDER_PATH]: 'assets' },
        others: { [otherBrainOf(brain)]: { stored: { [LINKS]: 'on', [FOLDER_PATH]: '/' } } },
      });
      expect(await checkedOption()).toBe("Don't show");
      expect(await shownLocation()).toBe('Fixed folder in content root');
      expect(await shownFolder()).toBe('assets');
    },
  );

  test.each(BRAINS)(
    'on %s that keeps neither setting, each row shows its default in effect',
    async (_kind, brain) => {
      const h = mountFilesAndLinks({ brain, stored: {} });
      expect(await checkedOption()).toBe('Default (Show)');
      expect(await shownLocation()).toBe('Default (Folder named after the file)');
      expect(await shownFolder()).toBe('{{filename}}.assets');
      expect(reads(h.fake)).toHaveLength(1);
    },
  );

  test.each(
    BRAINS.flatMap(([kind, brain]) =>
      (
        [
          ["Don't show", 'on', 'off'],
          ['Show', 'off', 'on'],
        ] as const
      ).map(([choice, saved, sent]) => [choice, kind, brain, saved, sent] as const),
    ),
  )(
    'picking %s on %s is sent as one change to that value by its name, kept by that brain, and shown with one toast',
    async (choice, _kind, brain, saved, sent) => {
      const h = mountFilesAndLinks({ brain, stored: { [LINKS]: saved } });
      await pick(h, choice);
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ set: { [LINKS]: sent } }]);
      expect(storedOf(h.fake, brain)).toEqual({ [LINKS]: sent });
      expect(await checkedOption()).toBe(choice);
      await vi.waitFor(() =>
        expect(toastTitles('success')).toEqual([`Broken internal links set to ${choice}`]),
      );
      expect(toastTitles('error')).toEqual([]);
      expect(reads(h.fake)).toHaveLength(1);
    },
  );

  test('an editor picks a level: it applies at once with nothing on the row while it saves, and once saved the row shows a check just before the list', async () => {
    const h = mountFilesAndLinks();
    const trigger = await brokenLinks();
    const row = recordSettingsRow('Broken internal links', () => trigger);
    const answer = h.fake.hold('brains.settings.update');
    await pick(h, "Don't show");
    await answer.reached;
    expect(await checkedOption()).toBe("Don't show");
    expect(statesOf(row.moments)).toEqual([ROW_AT_REST]);
    answer.release();
    await h.settled();
    await untilSaved(row);
    expect(statesBeforeSavedWindowEnds(row.moments)).toEqual([ROW_AT_REST, ROW_SAVED]);
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off' });

    const [atRest] = row.moments;
    for (const moment of row.moments) expect(moment.control).toEqual(atRest?.control);
    const field = settingsRowOf('Broken internal links');
    const check = field === null ? null : savedCheckOf(field);
    expect(check).not.toBeNull();
    if (check === null) return;
    const checkBox = boxOf(check);
    const triggerBox = boxOf(trigger);
    expect(checkBox.right).toBeLessThanOrEqual(triggerBox.left);
    expect(checkBox.top).toBeGreaterThanOrEqual(triggerBox.top);
    expect(checkBox.bottom).toBeLessThanOrEqual(triggerBox.bottom);
  });

  test('a level the server fails to keep goes back to the saved level with Not saved under the row and one toast naming the row', async () => {
    const h = mountFilesAndLinks();
    expect(await checkedOption()).toBe('Show');
    h.fake.failNext('brains.settings.update', { status: 500 });
    await pick(h, "Don't show");
    await vi.waitFor(() => {
      expect(rowStatus()).toBe('Not saved');
      const value = screen
        .getByRole('combobox', { name: 'Broken internal links' })
        .querySelector('[data-slot="select-value"]');
      expect(value?.textContent).toBe('Show');
    });
    await vi.waitFor(() =>
      expect(errorToasts()).toEqual([
        { title: 'There was a problem', description: 'Broken internal links' },
      ]),
    );
    expect(toastTitles('success')).toEqual([]);
    expect(storedOf(h.fake)).toEqual(SAVED_SHOWN);
  });

  test('a level refused while folder sync is paused says why, in place of a bare Not saved', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER });
    expect(await checkedOption()).toBe('Show');
    setFolderSync({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    });
    onTestFinished(() => setFolderSync(undefined));
    const reason = 'Server English that the app must not show.';
    h.fake.failNext('brains.settings.update', {
      status: 409,
      code: 'GIT_OPERATION_IN_PROGRESS',
      message: reason,
      data: { committed: false },
    });
    await pick(h, "Don't show");
    await vi.waitFor(() =>
      expect(errorToasts()).toEqual([
        {
          title: 'Not saved',
          description:
            'Folder sync is paused. The folder is on feature; this brain syncs from main.',
        },
      ]),
    );
    expect(storedOf(h.fake, FOLDER)).toEqual(SAVED_SHOWN);
  });

  test('a level refused while folder sync is paused after the person left it names the setting, its place and why', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER, view: LeavableFilesAndLinks });
    expect(await checkedOption()).toBe('Show');
    setFolderSync({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    });
    onTestFinished(() => setFolderSync(undefined));
    h.fake.failNext('brains.settings.update', {
      status: 409,
      code: 'GIT_OPERATION_IN_PROGRESS',
      message: 'Server English that the app must not show.',
      data: { committed: false },
    });
    const answer = h.fake.hold('brains.settings.update');
    await pick(h, "Don't show");
    await answer.reached;
    act(() => leaveFilesAndLinks.now());
    expect(screen.queryByRole('combobox', { name: 'Broken internal links' })).toBeNull();
    answer.release();

    const card = await screen.findByRole('dialog', {
      name: 'Not saved',
      description:
        'Broken internal links in Docs: Folder sync is paused. The folder is on feature; this brain syncs from main.',
    });
    expect(card).toBeVisible();
    expect(errorToasts()).toHaveLength(1);
    expect(storedOf(h.fake, FOLDER)).toEqual(SAVED_SHOWN);
  });

  test('a background read in flight when a change’s answer is lost is cancelled before the change reads again, and the level it kept shows', async () => {
    const h = mountFilesAndLinks();
    await brokenLinks();
    const background = h.fake.hold('brains.settings.get');
    void h.queries.invalidateQueries({ queryKey: brainSettingsKey(fakeSettingsPlace(CLOUD_DOCS)) });
    const backgroundRequest = await background.reached;
    h.fake.failNext('brains.settings.update', { answer: 'none', applied: true });
    const reread = h.fake.hold('brains.settings.get', { phase: 'request' });
    await pick(h, "Don't show");
    await reread.reached;
    expect(backgroundRequest.init.signal?.aborted).toBe(true);
    reread.release();
    background.release();
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off' });
    expect(await checkedOption()).toBe("Don't show");
    expect(rowStatus()).not.toBe('Not saved');
  });

  test('a saved level stays shown when the signalled read is in flight and the settling read fails', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER });
    expect(await checkedOption()).toBe('Show');
    const reply = h.fake.hold('brains.settings.update');
    onTestFinished(reply.release);
    await pick(h, "Don't show");
    await reply.reached;
    await vi.waitFor(() => expect(storedOf(h.fake, FOLDER)).toEqual({ [LINKS]: 'off' }));

    const background = h.fake.hold('brains.settings.get');
    onTestFinished(background.release);
    act(() => invalidateChannelResources(['settings']));
    const inFlight = await background.reached;
    const readsBeforeReply = reads(h.fake).length;
    h.fake.failNext('brains.settings.get', { status: 500 });
    reply.release();
    await h.settled();
    expect(inFlight.init.signal?.aborted).toBe(true);
    expect(reads(h.fake)).toHaveLength(readsBeforeReply + 1);
    await vi.waitFor(() =>
      expect(toastTitles('success')).toEqual(["Broken internal links set to Don't show"]),
    );
    expect(await checkedOption()).toBe("Don't show");
  });

  test('another editor’s level that a signalled read brings while a picked level is still being sent leaves the picked level shown, and the pick ends saved', async () => {
    const h = mountFilesAndLinks({ stored: {} });
    expect(await checkedOption()).toBe('Default (Show)');
    const request = h.fake.hold('brains.settings.update', { phase: 'request' });
    await pick(h, "Don't show");
    await request.reached;
    h.fake.changeBrainSettings(DOCS.brainId, { set: { [LINKS]: 'on' } });
    await readAfterSignal(h, CLOUD_DOCS);
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'on' });
    expect(await checkedOption()).toBe("Don't show");

    request.release();
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off' });
    expect(await checkedOption()).toBe("Don't show");
  });

  test('a level changed back to its saved value before the first answer sends both in order, the first answer does not move the choice back, and only the second ends saved', async () => {
    const h = mountFilesAndLinks();
    await brokenLinks();
    const row = recordSettingsRow('Broken internal links');
    const first = h.fake.hold('brains.settings.update');
    await pick(h, "Don't show");
    await first.reached;
    const second = h.fake.hold('brains.settings.update', { phase: 'request' });
    await pick(h, 'Show');
    await act(async () => {
      first.release();
      await second.reached;
    });
    expect(await checkedOption()).toBe('Show');
    expect(statesOf(row.moments)).toEqual([ROW_AT_REST]);
    second.release();
    await h.settled();
    await untilSaved(row);
    expect(statesBeforeSavedWindowEnds(row.moments)).toEqual([ROW_AT_REST, ROW_SAVED]);
    expect(writes(h.fake).map((write) => write.body)).toEqual([
      { set: { [LINKS]: 'off' } },
      { set: { [LINKS]: 'on' } },
    ]);
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'on' });
    expect(await checkedOption()).toBe('Show');
  });

  test('on the Cloud web app, the section filled from the brain the page shows reads that brain and sends a change named for the signed-in account', async () => {
    const h = mountCloudFilesAndLinks();
    expect(await checkedOption()).toBe("Don't show");
    await pick(h, 'Show');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'on' });

    h.fake.account = OTHER_ACCOUNT;
    await pick(h, "Don't show");
    await h.settled();
    const [, refused] = writes(h.fake);
    expect(refused === undefined ? null : accountNamedBy(refused)).toBe(SETTINGS_API_ACCOUNT.id);
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'on' });
  });

  test('a level typed before the Cloud brain page closes is sent once with keepalive', async () => {
    const h = mountCloudFilesAndLinks();
    const trigger = await brokenLinks();
    trigger.focus();
    await vi.waitFor(() =>
      expect(screen.getByRole('option', { name: 'Show', hidden: true })).toBeTruthy(),
    );
    await h.user.keyboard('s');
    await vi.waitFor(async () => expect(await checkedOption()).toBe('Show'));
    expect(writes(h.fake)).toEqual([]);

    h.pageHide();
    await vi.waitFor(() => expect(writes(h.fake)).toHaveLength(1));
    expect(writes(h.fake)[0]).toMatchObject({
      method: 'PATCH',
      body: { set: { [LINKS]: 'on' } },
      keepalive: true,
    });
    act(() => trigger.blur());
    h.switchBrain(null);
    await h.settled();
    expect(writes(h.fake)).toHaveLength(1);
  });

  test('a section opened on another brain shows none of the previous brain’s settings while that brain’s first read is held, then its own', async () => {
    const guides: SettingsApiBrainSeed = {
      brainId: '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a',
      workspaceId: WORKSPACE_ID,
      name: 'Guides',
      alias: 'guides',
      role: 'editor',
    };
    const guidesPath = '/acme/guides';
    const brainAt = (brainPath: string): BrainIdentity =>
      cloudBrainIdentity(brainPath === guidesPath ? guides.brainId : DOCS.brainId);
    const h = mountSettingsSection(
      ({ brainPath }) =>
        brainPath === null ? null : (
          <SettingsRoot place={fakeSettingsPlace(brainAt(brainPath))}>
            <FilesAndLinks />
          </SettingsRoot>
        ),
      {
        brainPath: DOCS_PATH,
        workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
        brains: [DOCS, guides],
        brainSettings: {
          [DOCS.brainId]: { stored: { [LINKS]: 'on' } },
          [guides.brainId]: { stored: { [LINKS]: 'off' } },
        },
      },
    );
    expect(await checkedOption()).toBe('Show');

    const held = h.fake.hold('brains.settings.get');
    h.switchBrain(guidesPath);
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-busy="true"] [data-slot="skeleton"]')).not.toBeNull(),
    );
    expect(screen.queryByRole('combobox', { name: 'Broken internal links' })).toBeNull();
    const request = await held.reached;
    expect(request.params.brainId).toBe(guides.brainId);

    held.release();
    expect(await checkedOption()).toBe("Don't show");
  });
});

describe('Putting a setting back to its default', () => {
  test.each(BRAINS)(
    'on %s, picking Default for the setting names it to reset, the brain no longer keeps it, and the row reads the default',
    async (_kind, brain) => {
      const h = mountFilesAndLinks({ brain, stored: { [LINKS]: 'off' } });
      expect(await checkedOption()).toBe("Don't show");
      await pick(h, 'Default (Show)');
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ reset: [LINKS] }]);
      expect(storedOf(h.fake, brain)).toEqual({});
      await readAfterSignal(h, brain);
      expect(await checkedOption()).toBe('Default (Show)');
    },
  );

  test.each(BRAINS)(
    'on %s, picking Show keeps the value that equals the default as a choice, and a fresh read shows Show, not the default',
    async (_kind, brain) => {
      const h = mountFilesAndLinks({ brain, stored: {} });
      expect(await checkedOption()).toBe('Default (Show)');
      await pick(h, 'Show');
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ set: { [LINKS]: 'on' } }]);
      expect(storedOf(h.fake, brain)).toEqual({ [LINKS]: 'on' });
      await readAfterSignal(h, brain);
      expect(await checkedOption()).toBe('Show');
    },
  );

  test.each(BRAINS)(
    'on %s, picking Default for the attachment location names the setting to reset, the brain no longer keeps it, and the Folder row shows the default folder',
    async (_kind, brain) => {
      const h = mountFilesAndLinks({ brain, stored: { [FOLDER_PATH]: 'assets' } });
      expect(await shownFolder()).toBe('assets');
      await pickLocation(h, 'Default (Folder named after the file)');
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ reset: [FOLDER_PATH] }]);
      expect(storedOf(h.fake, brain)).toEqual({});
      expect(await shownLocation()).toBe('Default (Folder named after the file)');
      expect(await shownFolder()).toBe('{{filename}}.assets');
    },
  );

  test('a folder typed so the location equals the default for each page is kept as a choice, not a reset', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await saveFolder(h, '{{{{filename}}.assets');
    await closedFolderDialog();
    await h.settled();
    expect(writes(h.fake).map((write) => write.body)).toEqual([
      { set: { [FOLDER_PATH]: './{{filename}}.assets' } },
    ]);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './{{filename}}.assets' });
    expect(await shownLocation()).toBe('Subfolder under current folder');
    expect(await shownFolder()).toBe('{{filename}}.assets');
  });

  test('a subfolder picked while the default is in effect keeps the default’s folder as a choice', async () => {
    const h = mountFilesAndLinks({ stored: {} });
    await pickLocation(h, 'Subfolder under current folder');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './{{filename}}.assets' });
    expect(await shownFolder()).toBe('{{filename}}.assets');
  });
});

const BLOCKED_BY_THE_FILE = {
  message: 'validation holds a value where a group of settings belongs.',
  file: SETTINGS_FILE,
  line: 2,
  column: 1,
};

function servedWithUnrecognizedLevel(canChange: boolean, level: object = {}) {
  const capabilities = {
    change: { allowed: canChange, reasons: canChange ? [] : ['insufficient_role'] },
  };
  return {
    settings: {
      [LINKS]: { value: 'errors-only', source: 'chosen', capabilities, ...level },
      [FOLDER_PATH]: { value: './{{filename}}.assets', source: 'default', capabilities },
    },
  };
}

async function servingUnrecognizedLevel(h: SettingsSectionHarness) {
  expect(await checkedOption()).toBe('Show');
  h.fake.replaceEveryAnswer('brains.settings.get', servedWithUnrecognizedLevel(true));
  await readAfterSignal(h, CLOUD_DOCS);
  await vi.waitFor(async () => expect(await checkedOption()).toBe(NOTHING_PICKED));
}

describe('A saved level this version does not recognize', () => {
  test.for([
    { app: 'web', bridge: undefined, note: NOT_RECOGNIZED_ON_WEB },
    {
      app: 'desktop',
      bridge: { config: { cloudServer: thisPageCloudServer() } },
      note: NOT_RECOGNIZED_ON_DESKTOP,
    },
  ])(
    'in the $app app, shows the row with nothing picked and a line saying how to get a version that knows the value, and saves a level picked next',
    async ({ bridge, note }) => {
      if (bridge !== undefined) {
        vi.stubGlobal('okDesktop', bridge);
        onTestFinished(() => {
          vi.unstubAllGlobals();
        });
      }
      const h = mountFilesAndLinks();
      expect(await checkedOption()).toBe('Show');
      h.fake.replaceEveryAnswer('brains.settings.get', servedWithUnrecognizedLevel(true));
      await readAfterSignal(h, CLOUD_DOCS);

      await vi.waitFor(async () => expect(await checkedOption()).toBe(NOTHING_PICKED));
      const level = await screen.findByRole('combobox', { name: 'Broken internal links' });
      expect(level).toHaveAccessibleDescription(note);
      expect(level).toHaveAttribute('data-placeholder');

      await pick(h, "Don't show");
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ set: { [LINKS]: 'off' } }]);
    },
  );

  test('picking Default resets the level', async () => {
    const h = mountFilesAndLinks();
    await servingUnrecognizedLevel(h);

    await pick(h, 'Default (Show)');
    await h.settled();

    expect(writes(h.fake).map((write) => write.body)).toEqual([{ reset: [LINKS] }]);
  });

  test('a level the server fails to keep goes back to nothing picked with Not saved under the row', async () => {
    const h = mountFilesAndLinks();
    await servingUnrecognizedLevel(h);
    h.fake.failNext('brains.settings.update', { status: 500 });

    await pick(h, "Don't show");

    await vi.waitFor(async () => {
      expect(rowStatus()).toBe('Not saved');
      expect(await checkedOption()).toBe(NOTHING_PICKED);
    });
  });

  test.for([
    { reason: 'the level cannot be changed', served: servedWithUnrecognizedLevel(false) },
    {
      reason: 'the settings file blocks changing the level',
      served: servedWithUnrecognizedLevel(false, {
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        problem: BLOCKED_BY_THE_FILE,
      }),
    },
  ])('leaves the row out when $reason', async ({ served }) => {
    const h = mountFilesAndLinks();
    expect(await checkedOption()).toBe('Show');
    h.fake.replaceEveryAnswer('brains.settings.get', served);
    await readAfterSignal(h, CLOUD_DOCS);

    await vi.waitFor(() =>
      expect(screen.getByRole('group', { name: 'Location' })).toHaveAccessibleDescription(
        /^Default \(Folder named after the file\)/,
      ),
    );
    expect(screen.queryByRole('combobox', { name: 'Broken internal links' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Broken internal links' })).toBeNull();
    expect(screen.queryByText(NOT_RECOGNIZED_ON_WEB)).toBeNull();
  });
});

describe('A saved value the brain cannot use', () => {
  test.each(BRAINS)(
    'on %s, a saved level that cannot be used shows the default in effect with one line saying so, the location row has no such line, and Default resets it',
    async (_kind, brain) => {
      const h = mountFilesAndLinks({
        brain,
        stored: { [LINKS]: 'sometimes', [FOLDER_PATH]: 'assets' },
      });
      expect(await checkedOption()).toBe('Default (Show)');
      const links = settingsRowOf('Broken internal links');
      expect(links === null ? null : within(links).getByText(NOT_IN_USE)).not.toBeNull();
      expect(screen.getAllByText(NOT_IN_USE)).toHaveLength(1);
      expect(
        await screen.findByRole('combobox', {
          name: 'Broken internal links',
          description: new RegExp(NOT_IN_USE.replace(/[.()]/g, '\\$&')),
        }),
      ).toBeTruthy();
      expect(await shownFolder()).toBe('assets');

      await pick(h, 'Default (Show)');
      await h.settled();
      expect(writes(h.fake).map((write) => write.body)).toEqual([{ reset: [LINKS] }]);
      expect(storedOf(h.fake, brain)).toEqual({ [FOLDER_PATH]: 'assets' });
      await vi.waitFor(() => expect(screen.queryByText(NOT_IN_USE)).toBeNull());
      expect(await checkedOption()).toBe('Default (Show)');
    },
  );

  test('a saved folder that cannot be used shows the default location with one line saying so, the level row has no such line, and a location picked next replaces it', async () => {
    const h = mountFilesAndLinks({
      stored: { [LINKS]: 'off', [FOLDER_PATH]: '{{FILENAME}}' },
    });
    expect(await shownLocation()).toBe('Default (Folder named after the file)');
    const location = settingsRowOf('Location');
    expect(location === null ? null : within(location).getByText(NOT_IN_USE)).not.toBeNull();
    expect(screen.getAllByText(NOT_IN_USE)).toHaveLength(1);
    expect(await shownFolder()).toBe('{{filename}}.assets');

    await pickLocation(h, 'Content root');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off', [FOLDER_PATH]: '/' });
    await vi.waitFor(() => expect(screen.queryByText(NOT_IN_USE)).toBeNull());
  });

  test('a Viewer sees a saved value that cannot be used as the default in effect with its line, and no control', async () => {
    mountFilesAndLinks({ role: 'viewer', stored: { [LINKS]: 'sometimes' } });
    expect(
      await screen.findByRole('group', {
        name: 'Broken internal links',
        description: /^Default \(Show\)/,
      }),
    ).toBeTruthy();
    expect(screen.getByText(NOT_IN_USE)).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

describe('A level saved before Broken internal links became Show or Don’t show', () => {
  test.each(
    BRAINS.flatMap(([kind, brain]) =>
      (['warning', 'error'] as const).map((level) => [level, kind, brain] as const),
    ),
  )(
    'a saved %s on %s shows Show as the brain’s choice, with no line saying it cannot be used',
    async (level, _kind, brain) => {
      mountFilesAndLinks({ brain, stored: { [LINKS]: level } });
      expect(await checkedOption()).toBe('Show');
      expect(screen.queryByText(NOT_IN_USE)).toBeNull();
    },
  );
});

describe('A setting written as one key in the settings file', () => {
  test("shows the default in effect with one line saying the key isn't read and how to nest it, and Default removes the key", async () => {
    const h = mountFilesAndLinks({
      brain: FOLDER,
      stored: { [FOLDER_PATH]: 'assets' },
      misplaced: [LINKS],
    });
    expect(await checkedOption()).toBe('Default (Show)');
    const links = settingsRowOf('Broken internal links');
    expect(links === null ? null : within(links).getByText(WRITTEN_AS_ONE_KEY)).not.toBeNull();
    expect(screen.getAllByText(WRITTEN_AS_ONE_KEY)).toHaveLength(1);
    expect(screen.queryByText(NOT_IN_USE)).toBeNull();

    await pick(h, 'Default (Show)');
    await h.settled();
    expect(writes(h.fake).map((write) => write.body)).toEqual([{ reset: [LINKS] }]);
    expect(storedOf(h.fake, FOLDER)).toEqual({ [FOLDER_PATH]: 'assets' });
    await vi.waitFor(() => expect(screen.queryByText(WRITTEN_AS_ONE_KEY)).toBeNull());
    expect(await checkedOption()).toBe('Default (Show)');
  });
});

describe('Who may change the settings', () => {
  test('a Viewer of a Cloud brain sees the level, the location and the folder as text in their rows, with no control and no View only marker', async () => {
    mountFilesAndLinks({
      role: 'viewer',
      stored: { [LINKS]: 'off', [FOLDER_PATH]: 'assets/uploads' },
    });
    const level = await screen.findByRole('group', {
      name: 'Broken internal links',
      description: /^Don't show/,
    });
    expect(level.tabIndex).toBe(-1);
    expect(
      screen.getByRole('group', { name: 'Location', description: /^Fixed folder in content root/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole('group', { name: 'Folder', description: 'assets/uploads' }),
    ).toBeTruthy();
    expect(screen.queryByText('View only')).toBeNull();
    expect(screen.queryByText(/^Example:/)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit folder' })).toBeNull();
  });

  test('the owner of a Cloud brain in a workspace on an unpaid hold sees the rows as text with no control', async () => {
    mountCloudFilesAndLinks({ role: 'owner', unpaid: true });
    const level = await screen.findByRole('group', {
      name: 'Broken internal links',
      description: /^Don't show/,
    });
    expect(level.tabIndex).toBe(-1);
    expect(screen.getByRole('group', { name: 'Location' })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  test('an owner whose workspace hold has lifted sees the rows as text while the settings read still refuses the change', async () => {
    mountCloudFilesAndLinks({ role: 'owner', unpaid: true, accessUnpaid: false });
    const level = await screen.findByRole('group', {
      name: 'Broken internal links',
      description: /^Don't show/,
    });
    expect(level.tabIndex).toBe(-1);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  test('a level refused because the editor became a Viewer leaves the saved level as text with Not saved, focus moves to that row once, and a signalled change still shows there', async () => {
    const h = mountFilesAndLinks();
    await brokenLinks();
    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    await pick(h, "Don't show");

    const row = await screen.findByRole('group', {
      name: 'Broken internal links',
      description: /^Show.*Not saved/,
    });
    expect(document.activeElement).toBe(row);
    expect(row.tabIndex).toBe(-1);
    expect(within(row).getByText('Show')).toBeTruthy();
    expect(rowStatus()).toBe('Not saved');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(storedOf(h.fake)).toEqual(SAVED_SHOWN);

    row.blur();
    h.fake.changeBrainSettings(DOCS.brainId, { set: { [LINKS]: 'off' } });
    act(() => invalidateChannelResources(['settings']));
    expect(await within(row).findByText("Don't show")).toBeTruthy();
    expect(document.activeElement).not.toBe(row);
  });

  test('a level typed on the closed list leaves the saved level shown once the section has turned view-only, and is never sent, not even when it unmounts', async () => {
    const h = mountFilesAndLinks({ stored: { [LINKS]: 'off' } });
    (await brokenLinks()).focus();
    await vi.waitFor(() =>
      expect(screen.getByRole('option', { name: 'Show', hidden: true })).toBeTruthy(),
    );
    await h.user.keyboard('s');
    await vi.waitFor(async () => expect(await checkedOption()).toBe('Show'));
    await h.settled();
    expect(writes(h.fake)).toEqual([]);

    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    act(() => invalidateChannelResources(['settings']));
    const row = await screen.findByRole('group', { name: 'Broken internal links' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(within(row).getByText("Don't show")).toBeTruthy();
    expect(within(row).queryByText('Show')).toBeNull();
    h.switchBrain('/acme/elsewhere');
    await h.settled();
    expect(writes(h.fake)).toEqual([]);
  });

  test('a Folder edit made read-only before Save keeps the typed value and sends nothing', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    const folder = await openFolder(h);
    await h.user.clear(folder);
    await h.user.type(folder, 'uploads');
    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    act(() => invalidateChannelResources(['settings']));
    await vi.waitFor(() =>
      expect(screen.queryAllByRole('combobox', { hidden: true })).toHaveLength(0),
    );
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
    expect(
      await within(folderDialog()).findByText(
        "You don't have permission to change these settings.",
      ),
    ).toBeTruthy();
    expect(within(folderDialog()).getByRole('textbox', { name: 'Folder' })).toHaveProperty(
      'value',
      'uploads',
    );
    expect(writes(h.fake)).toEqual([]);
    await h.user.clear(folder);
    await h.user.type(folder, 'assets');
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
    await closedFolderDialog();
    expect(writes(h.fake)).toEqual([]);
  });

  test('a folder refused because the editor became a Viewer keeps the dialog open with its failure, and once it closes focus moves to the read-only Folder row', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await shownFolder();
    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    await saveFolder(h, 'uploads');
    expect(
      await within(folderDialog()).findByText(
        "You don't have permission to change these settings.",
      ),
    ).toBeTruthy();
    expect(within(folderDialog()).getByRole('textbox', { name: 'Folder' })).toHaveProperty(
      'value',
      'uploads',
    );
    await vi.waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Cancel' }));
    await closedFolderDialog();
    const row = await screen.findByRole('group', {
      name: 'Folder',
      description: 'assets',
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(row));
    expect(screen.queryByRole('button', { name: 'Edit folder' })).toBeNull();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './assets' });
  });
});

describe('A settings file that cannot be read', () => {
  test.each([
    [
      'at a place in it',
      { message: 'bad mapping', file: SETTINGS_FILE, line: 3, column: 7 },
      `The defaults are in effect. Fix line 3, column 7 of ${SETTINGS_FILE}, or delete the file.`,
    ],
    [
      'as a whole',
      { message: 'unreadable file', file: SETTINGS_FILE, line: null, column: null },
      `The defaults are in effect. Fix or delete ${SETTINGS_FILE}.`,
    ],
  ] as const)(
    'that cannot be read %s shows both rows as text with the defaults and no control, and one line naming the file and the place',
    async (_where, unreadable, line) => {
      mountFilesAndLinks({ brain: FOLDER, stored: {}, unreadable });
      const notice = await unreadableNotice();
      expect([...notice.querySelectorAll('p')].map((part) => part.textContent)).toEqual([
        UNREADABLE_TITLE,
        line,
      ]);
      expect(screen.queryByText(unreadable.message)).toBeNull();
      expect(
        screen.getByRole('group', {
          name: 'Broken internal links',
          description: /^Default \(Show\)/,
        }),
      ).toBeTruthy();
      expect(
        screen.getByRole('group', {
          name: 'Location',
          description: /^Default \(Folder named after the file\)/,
        }),
      ).toBeTruthy();
      expect(
        screen.getByRole('group', { name: 'Folder', description: '{{filename}}.assets' }),
      ).toBeTruthy();
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit folder' })).toBeNull();
      expect(screen.getAllByText(UNREADABLE_TITLE)).toHaveLength(1);
    },
  );

  test('a chosen level under a mapping alias is shown as text with the place to fix', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER });
    await brokenLinks();
    h.fake.replaceEveryAnswer('brains.settings.get', {
      settings: {
        [LINKS]: {
          value: 'off',
          source: 'chosen',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: {
            message: 'The validation group is an alias',
            file: SETTINGS_FILE,
            line: 4,
            column: 1,
          },
        },
        [FOLDER_PATH]: {
          value: './{{filename}}.assets',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
    act(() => invalidateChannelResources(['settings']));
    const row = await screen.findByRole('group', { name: 'Broken internal links' });
    expect(row).toHaveAccessibleDescription(
      "Don't show To change this setting, fix line 4, column 1 of .openknowledge/config.yml.",
    );
    expect(screen.queryByRole('combobox', { name: 'Broken internal links' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Location' })).toBeTruthy();
  });

  test('a refused level change reads the broken group again and shows its repair under the value', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER });
    expect(await checkedOption()).toBe('Show');
    h.fake.replaceEveryAnswer('brains.settings.get', {
      settings: {
        [LINKS]: {
          value: 'on',
          source: 'unusable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: {
            message: 'The validation group holds a value',
            file: SETTINGS_FILE,
            line: 2,
            column: 1,
          },
        },
        [FOLDER_PATH]: {
          value: './{{filename}}.assets',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
    h.fake.failNext('brains.settings.update', { status: 409, code: 'SETTINGS_UNREADABLE' });
    await pick(h, "Don't show");
    const row = await screen.findByRole('group', { name: 'Broken internal links' });
    expect(row).toHaveAccessibleDescription(
      `Default (Show) ${NOT_IN_USE} To change this setting, fix line 2, column 1 of .openknowledge/config.yml.`,
    );
    expect(screen.queryByRole('combobox', { name: 'Broken internal links' })).toBeNull();
  });

  test('a level picked as the file becomes unreadable is not saved, goes back with Not saved, and the rows turn to text with the line', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER });
    expect(await checkedOption()).toBe('Show');
    h.fake.setBrainSettingsUnreadable(brainIdOnWire(FOLDER), {
      message: 'bad mapping',
      file: SETTINGS_FILE,
      line: 2,
      column: 1,
    });
    await pick(h, "Don't show");
    await vi.waitFor(() => expect(rowStatus()).toBe('Not saved'));
    expect(writes(h.fake)).toHaveLength(1);
    expect(storedOf(h.fake, FOLDER)).toEqual(SAVED_SHOWN);
    expect(await screen.findByText(UNREADABLE_TITLE)).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
  });

  test('with the section open, fixing or deleting the file brings back rows that can be changed once the brain signals, with no reload', async () => {
    const h = mountFilesAndLinks({
      brain: FOLDER,
      stored: {},
      unreadable: { message: 'bad mapping', file: SETTINGS_FILE, line: 3, column: 7 },
    });
    expect(await unreadableNotice()).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();

    h.fake.setBrainSettingsUnreadable(brainIdOnWire(FOLDER), null);
    act(() => invalidateChannelResources(['settings']));
    expect(await brokenLinks()).toBeTruthy();
    expect(screen.queryByText(UNREADABLE_TITLE)).toBeNull();
    await pick(h, "Don't show");
    await h.settled();
    expect(storedOf(h.fake, FOLDER)).toEqual({ [LINKS]: 'off' });
  });
});

describe('Attachment folder rows', () => {
  test('an editor picks the content root: it applies at once, the brain keeps it and the Folder row goes', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await pickLocation(h, 'Content root');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: '/' });
    expect(screen.queryByRole('button', { name: 'Edit folder' })).toBeNull();
  });

  test('a subfolder picked from the content root starts from the attachments folder, and a folder saved in the dialog lands under the current folder while the row shows the name and one toast confirms it', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: '/' } });
    await pickLocation(h, 'Subfolder under current folder');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './attachments' });
    expect(await shownFolder()).toBe('attachments');

    await saveFolder(h, 'assets/uploads');
    await closedFolderDialog();
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './assets/uploads' });
    expect(await shownFolder()).toBe('assets/uploads');
    await vi.waitFor(() =>
      expect(toastTitles('success')).toContain('Attachment folder set to assets/uploads'),
    );
  });

  function blockFolderOnNextSave(h: SettingsSectionHarness) {
    h.fake.replaceEveryAnswer('brains.settings.get', {
      settings: {
        [LINKS]: {
          value: 'on',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
        [FOLDER_PATH]: {
          value: './assets',
          source: 'chosen',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          problem: {
            file: SETTINGS_FILE,
            line: 3,
            column: 1,
            message: 'The content group is an alias',
          },
        },
      },
    });
    h.fake.failNext('brains.settings.update', { status: 409, code: 'SETTINGS_UNREADABLE' });
  }
  const FOLDER_REPAIR =
    'To change this setting, fix line 3, column 1 of .openknowledge/config.yml.';

  test('a blocked folder save keeps the typed folder and gives the repair in the open dialog', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER, stored: { [FOLDER_PATH]: './assets' } });
    await shownFolder();
    blockFolderOnNextSave(h);
    await saveFolder(h, 'uploads');
    const dialog = folderDialog();
    const repair = FOLDER_REPAIR;
    await expect
      .element(await within(dialog).findByRole('alert'))
      .toHaveTextContent(repair.replace(SETTINGS_FILE, isolatePath(SETTINGS_FILE)));
    expect(within(dialog).getByRole('textbox', { name: 'Folder' })).toHaveValue('uploads');
    expect(within(dialog).queryByRole('button', { name: 'Save' })).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await closedFolderDialog();
    expect(await screen.findByRole('group', { name: 'Folder' })).toHaveAccessibleDescription(
      'assets',
    );
    expect(
      screen.getByRole('group', {
        name: 'Location',
        description: (description) => description.endsWith(` ${repair}`),
      }),
    ).toBeTruthy();
  });

  test('a blocked folder save pressed from the keyboard leaves focus on Cancel in the open dialog', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER, stored: { [FOLDER_PATH]: './assets' } });
    await shownFolder();
    blockFolderOnNextSave(h);
    const folder = await openFolder(h);
    await h.user.clear(folder);
    await h.user.type(folder, 'uploads');
    const dialog = folderDialog();
    const save = within(dialog).getByRole('button', { name: 'Save' });
    await h.user.tab();
    await h.user.tab();
    expect(document.activeElement).toBe(save);
    await h.user.keyboard('{Enter}');
    await expect
      .element(await within(dialog).findByRole('alert'))
      .toHaveTextContent(FOLDER_REPAIR.replace(SETTINGS_FILE, isolatePath(SETTINGS_FILE)));
    expect(within(dialog).queryByRole('button', { name: 'Save' })).toBeNull();
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    await vi.waitFor(() => expect(document.activeElement).toBe(cancel));
  });

  test('a folder saved as the settings file becomes unreadable leaves the dialog open with its failure, one toast and the typed folder kept', async () => {
    const h = mountFilesAndLinks({ brain: FOLDER, stored: { [FOLDER_PATH]: './assets' } });
    await shownFolder();
    h.fake.setBrainSettingsUnreadable(brainIdOnWire(FOLDER), {
      message: 'bad mapping',
      file: SETTINGS_FILE,
      line: 2,
      column: 1,
    });
    await saveFolder(h, 'uploads');
    expect(await screen.findByText(UNREADABLE_TITLE)).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());

    expect(
      await within(folderDialog()).findByText("Couldn't save the changes. Try again."),
    ).toBeTruthy();
    expect(within(folderDialog()).getByRole('textbox', { name: 'Folder' })).toHaveProperty(
      'value',
      'uploads',
    );
    expect(storedOf(h.fake, FOLDER)).toEqual({ [FOLDER_PATH]: './assets' });
    await vi.waitFor(() =>
      expect(toastTitles('error')).toEqual(["Couldn't save the changes. Try again."]),
    );
  });

  test('a saved fixed folder opens on its location and name, a folder outside the brain is refused in the dialog without a save, and a location picked next saves the saved folder instead', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: 'assets' } });
    expect(await shownFolder()).toBe('assets');
    expect(await shownLocation()).toBe('Fixed folder in content root');

    await saveFolder(h, '../escape');
    await vi.waitFor(() => expect(folderRefusal()).toBe(OUTSIDE_BRAIN));
    expect(writes(h.fake)).toHaveLength(0);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: 'assets' });
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Cancel' }));
    await closedFolderDialog();

    await pickLocation(h, 'Subfolder under current folder');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './assets' });
    expect(await shownFolder()).toBe('assets');
    expect(JSON.stringify(writes(h.fake).map((write) => write.body))).not.toContain('..');
  });

  test('under the current folder, a typed drive letter is refused in the dialog without a save', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await saveFolder(h, 'C:/assets');
    await vi.waitFor(() => expect(folderRefusal()).toBe(RESERVED_CHARACTER));
    expect(writes(h.fake)).toHaveLength(0);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './assets' });
  });

  test('in a fixed folder, a typed folder inside .openknowledge is refused in the dialog without a save', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: 'assets' } });
    expect(await shownLocation()).toBe('Fixed folder in content root');
    await saveFolder(h, '.openknowledge/media');
    await vi.waitFor(() => expect(folderRefusal()).toBe(RESERVED_FOLDER));
    expect(writes(h.fake)).toHaveLength(0);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: 'assets' });
  });

  test('under the current folder, a typed leading slash is dropped and the folder saves under the current folder', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await saveFolder(h, '/abs');
    await closedFolderDialog();
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './abs' });
    expect(await shownFolder()).toBe('abs');
  });

  test.each([
    ['.//abs', '/abs'],
    ['././/abs', './/abs'],
    ['./ a', ' a'],
  ])(
    'a subfolder saved as %s shows as %s, and saving the dialog untouched refuses nothing and sends nothing',
    async (saved, shown) => {
      const h = mountFilesAndLinks({ stored: { [LINKS]: 'on', [FOLDER_PATH]: saved } });
      expect(await shownFolder()).toBe(shown);
      const folder = await openFolder(h);
      expect(folder).toHaveProperty('value', shown);
      await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
      await closedFolderDialog();
      await pick(h, "Don't show");
      await h.settled();
      expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off', [FOLDER_PATH]: saved });
      expect(JSON.stringify(writes(h.fake).map((write) => write.body))).not.toContain(FOLDER_PATH);
    },
  );

  test('a saved folder for each page sends nothing when the dialog is saved untouched or the page is left', async () => {
    const h = mountFilesAndLinks({
      stored: { [LINKS]: 'on', [FOLDER_PATH]: './{{filename}}.assets' },
    });
    expect(await shownFolder()).toBe('{{filename}}.assets');
    await openFolder(h);
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
    await closedFolderDialog();
    await pick(h, "Don't show");
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [LINKS]: 'off', [FOLDER_PATH]: './{{filename}}.assets' });
    h.switchBrain(null);
    await h.settled();
    expect(writes(h.fake)).toHaveLength(1);
    expect(JSON.stringify(writes(h.fake).map((write) => write.body))).not.toContain(FOLDER_PATH);
  });

  test('the Folder box in the dialog says where a file added to a page is saved for the folder it holds, and not while the folder is refused', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './{{filename}}.assets' } });
    const folder = await openFolder(h);
    expect(
      within(folderDialog()).getByRole('textbox', {
        name: 'Folder',
        description:
          /Example: a file added to notes\/meeting\.md is saved as notes\/meeting\.assets\/image\.png/,
      }),
    ).toBe(folder);
    await h.user.clear(folder);
    await h.user.type(folder, 'uploads');
    expect(
      await within(folderDialog()).findByRole('textbox', {
        name: 'Folder',
        description: /is saved as notes\/uploads\/image\.png/,
      }),
    ).toBe(folder);

    await h.user.clear(folder);
    await h.user.type(folder, '../escape');
    await h.user.click(within(folderDialog()).getByRole('button', { name: 'Save' }));
    await vi.waitFor(() => expect(folderRefusal()).toBe(OUTSIDE_BRAIN));
    expect(
      within(folderDialog()).queryByRole('textbox', { name: 'Folder', description: /Example:/ }),
    ).toBeNull();
    expect(writes(h.fake)).toHaveLength(0);
  });

  test.each([
    ['./assets', 'a /'],
    ['./assets', '/ /'],
    ['./assets', '/ a'],
    ['./assets', '/ ..'],
    ['./assets', './ /a'],
    ['assets', '/ a'],
    ['assets', '/ /'],
  ])(
    'over a saved %j, a typed %j that leaves a space beside a slash is refused in the dialog without a save',
    async (saved, typed) => {
      const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: saved } });
      await saveFolder(h, typed);
      await vi.waitFor(() => expect(folderRefusal()).toBe(SURROUNDING_SPACE));
      expect(writes(h.fake)).toHaveLength(0);
      expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: saved });
    },
  );

  test.each([
    ['My Notes/Attachments', './My Notes/Attachments'],
    ['assets/ 2024', './assets/ 2024'],
  ])(
    'a typed %j with a space inside the path saves as %j with no refusal',
    async (typed, saved) => {
      const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
      await saveFolder(h, typed);
      await closedFolderDialog();
      await h.settled();
      expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: saved });
      expect(await shownFolder()).toBe(typed);
    },
  );

  test('a subfolder picked over a saved folder it does not allow saves the attachments folder', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: 'assets:v2' } });
    expect(await shownFolder()).toBe('assets:v2');
    await pickLocation(h, 'Subfolder under current folder');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './attachments' });
    expect(JSON.stringify(writes(h.fake).map((write) => write.body))).not.toContain('assets:v2');
  });

  test('a Folder box saved with only spaces keeps the saved folder and sends nothing', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './assets' } });
    await saveFolder(h, '   ');
    await closedFolderDialog();
    await h.settled();
    expect(await shownFolder()).toBe('assets');
    expect(writes(h.fake)).toHaveLength(0);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './assets' });
  });

  test('a subfolder saved with a doubled slash keeps its folder name when a fixed folder is picked', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './/abs' } });
    await shownFolder();
    await pickLocation(h, 'Fixed folder in content root');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: 'abs' });
  });

  test('a folder typed so it resolves to the saved one sends nothing and keeps the saved name', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: 'assets' } });
    await saveFolder(h, 'assets/');
    await closedFolderDialog();
    await h.settled();
    expect(await shownFolder()).toBe('assets');
    expect(writes(h.fake)).toHaveLength(0);
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: 'assets' });
  });

  test('picking the same folder as the current file keeps it as a choice', async () => {
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: 'assets' } });
    await pickLocation(h, 'Same folder as current file');
    await h.settled();
    expect(storedOf(h.fake)).toEqual({ [FOLDER_PATH]: './' });
  });

  test('on a right-to-left page the folder, its variable and the example stay left to right', async () => {
    const pageDirection = document.documentElement.dir;
    onTestFinished(() => {
      document.documentElement.dir = pageDirection;
    });
    document.documentElement.dir = 'rtl';
    const h = mountFilesAndLinks({ stored: { [FOLDER_PATH]: './{{filename}}.assets' } });
    expect(await shownFolder()).toBe('{{filename}}.assets');
    const edit = screen.getByRole('button', { name: 'Edit folder' });
    expect(getComputedStyle(edit).direction).toBe('rtl');
    const [valueId = ''] = (edit.getAttribute('aria-describedby') ?? '').split(' ');
    const shown = document.getElementById(valueId)?.querySelector('bdi');
    expect(shown === null || shown === undefined ? null : getComputedStyle(shown).direction).toBe(
      'ltr',
    );

    const folder = await openFolder(h);
    expect(getComputedStyle(folder).direction).toBe('ltr');
    const examples = [...folderDialog().querySelectorAll('code')];
    expect(examples.length).toBeGreaterThan(0);
    expect(examples.map((example) => getComputedStyle(example).direction)).toEqual(
      examples.map(() => 'ltr'),
    );
  });
});

const CONTRAST_WORDS = {
  'Content rules': ['>Broken internal links<', '>Default (Show)<', `>${NOT_IN_USE}<`],
  Attachments: ['>Location<', '>Folder<', '>assets<'],
} as const;

describe('Files and links in the default themes', () => {
  test.each(
    THEMES.flatMap((theme) =>
      (['Content rules', 'Attachments'] as const).map((section) => [theme, section] as const),
    ),
  )(
    'every word of the editable page reads at AA contrast in the %s theme: %s',
    async (theme, name) => {
      localStorage.setItem('ok-theme-v1', theme);
      const h = mountFilesAndLinks({
        stored: { [LINKS]: 'sometimes', [FOLDER_PATH]: 'assets' },
      });
      await brokenLinks();
      await shownFolder();
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
      const section = screen.getByRole('region', { name });
      await parkPointerInCorner(h.user);
      expect(section.querySelector(':hover')).toBeNull();
      await settleAnimations();

      const report = await colorContrastOf(section);

      const evidence = JSON.stringify(report);
      expect(report.checked, evidence).toEqual(
        expect.arrayContaining(CONTRAST_WORDS[name].map((words) => expect.stringContaining(words))),
      );
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );

  test.each(THEMES)(
    'every word of the line for a settings file that cannot be read reads at AA contrast in the %s theme',
    async (theme) => {
      localStorage.setItem('ok-theme-v1', theme);
      const h = mountFilesAndLinks({
        brain: FOLDER,
        stored: {},
        unreadable: { message: 'bad mapping', file: SETTINGS_FILE, line: 3, column: 7 },
      });
      const notice = (await unreadableNotice()).firstElementChild;
      if (!(notice instanceof HTMLElement))
        throw new Error('the unreadable settings line has no box');
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      await parkPointerInCorner(h.user);
      await settleAnimations();

      const report = await colorContrastOf(notice);

      const evidence = JSON.stringify(report);
      expect(report.checked, evidence).toEqual(
        expect.arrayContaining([
          expect.stringContaining(">This brain's settings file can't be read<"),
          expect.stringContaining(`>${SETTINGS_FILE}<`),
        ]),
      );
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );
});
