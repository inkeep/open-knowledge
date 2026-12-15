import type { CloudBrain } from '@inkeep/openknowledge-core/public-api';
import { useQuery } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { shellQueries } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  dismissWithPausedExit,
  shownNoticeCards,
  shownNotices,
} from '@/components/ui/base-toast.test-helper';
import { swipeNotice } from '@/components/ui/toast-swipe.test-helper';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOperation,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import {
  type ContrastReport,
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
  type Theme,
} from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { BrainGeneralSection } from './BrainGeneralSection';

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const GUIDES_PATH = '/acme/guides';
const LONG_PATH = '/personal-974a9c22-69db-4786-9f82-03a8a94b6295/capacity-rerun-20260930-resident';
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: WORKSPACE_ID,
  name: 'Docs',
  alias: 'docs',
  role: 'editor',
};
const GUIDES: SettingsApiBrainSeed = {
  brainId: '7d3b9e21-4c6a-4f8e-b1d2-5a9c0e8f7b6d',
  workspaceId: WORKSPACE_ID,
  name: 'Guides',
  alias: 'guides',
  role: 'editor',
};
const LONG: SettingsApiBrainSeed = {
  brainId: '3f8d2c1e-6b7a-4e9f-8c0d-1a2b3c4d5e6f',
  workspaceId: WORKSPACE_ID,
  name: 'Capacity rerun',
  alias: 'capacity-rerun-20260930-resident',
  role: 'editor',
};
const BY_PATH: Readonly<Record<string, SettingsApiBrainSeed>> = {
  [DOCS_PATH]: DOCS,
  [GUIDES_PATH]: GUIDES,
  [LONG_PATH]: LONG,
};

function scopeOf(brainPath: string): SettingsLayerScope<'project'> {
  const seed = BY_PATH[brainPath];
  if (seed === undefined) throw new Error(`no project at ${brainPath}`);
  return {
    layer: 'project',
    accountId: SETTINGS_API_ACCOUNT.userId,
    workspaceId: WORKSPACE_ID,
    brainId: seed.brainId,
    brainPath,
  };
}

function ShellBrainNames() {
  const brains = useQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE_ID));
  return (
    <ul aria-label="Shell projects">
      {brains.data?.items.map((brain) => (
        <li key={brain.id}>{brain.name}</li>
      ))}
    </ul>
  );
}

function shellListNames(): string[] {
  const list = document.querySelector('ul[aria-label="Shell projects"]');
  if (list === null) throw new Error('the shell list is not mounted');
  return [...list.querySelectorAll('li')].map((item) => item.textContent ?? '');
}

function mountBrainGeneral({
  seeds = [DOCS, GUIDES],
  shellList = false,
  settingUp = false,
  brainPath = DOCS_PATH,
  workspaceAlias = 'acme',
}: {
  readonly seeds?: readonly SettingsApiBrainSeed[];
  readonly shellList?: boolean;
  readonly settingUp?: boolean;
  readonly brainPath?: string;
  readonly workspaceAlias?: string;
} = {}) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <>
          <BrainGeneralSection
            host={host}
            scope={scopeOf(brainPath)}
            location={BY_PATH[brainPath]?.name ?? brainPath}
            open={() => undefined}
            deleted={() => undefined}
            moved={() => undefined}
            unavailable={({ retry }) => (
              <div role="alert">
                unavailable
                <Button onClick={retry}>Retry</Button>
              </div>
            )}
            peopleLink={null}
            workspaceName="Acme"
            workspaceAlias={workspaceAlias}
            settingUp={settingUp}
          />
          {shellList ? <ShellBrainNames /> : null}
        </>
      ),
    {
      brainPath,
      workspaces: [
        { workspaceId: WORKSPACE_ID, name: 'Acme', alias: workspaceAlias, role: 'owner' },
      ],
      brains: seeds,
    },
  );
}

function details(): HTMLElement {
  return screen.getByRole('region', { name: 'Brain details' });
}

type Edited = 'name' | 'description' | 'URL';

const EDITORS: Readonly<Record<Edited, { readonly button: string; readonly field: string }>> = {
  name: { button: 'Edit name', field: 'Name' },
  description: { button: 'Edit description', field: 'Description' },
  URL: { button: 'Edit URL', field: 'URL' },
};

function editButton(edited: Edited): Promise<HTMLElement> {
  return screen.findByRole('button', { name: EDITORS[edited].button });
}

function editor(): HTMLElement {
  return screen.getByRole('dialog', { name: /^Edit (name|description|URL)$/ });
}

type EditorField = HTMLInputElement | HTMLTextAreaElement;

async function openEditor(h: SettingsSectionHarness, edited: Edited): Promise<EditorField> {
  await h.user.click(await editButton(edited));
  const field = await within(
    await screen.findByRole('dialog', { name: EDITORS[edited].button }),
  ).findByRole('textbox', {
    name: new RegExp(`^${EDITORS[edited].field}(\\s|$)`),
  });
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
    throw new Error(`the ${edited} field is not a text field`);
  return field;
}

async function editorClosed() {
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: /^Edit (name|description|URL)$/ })).toBeNull(),
  );
}

async function retype(h: SettingsSectionHarness, field: EditorField, text: string) {
  await h.user.clear(field);
  await h.user.type(field, text);
}

function paste(field: EditorField, text: string) {
  field.dispatchEvent(
    new InputEvent('beforeinput', {
      inputType: 'insertFromPaste',
      data: text,
      bubbles: true,
      cancelable: true,
    }),
  );
}

async function save(h: SettingsSectionHarness) {
  await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
  await h.settled();
}

async function edit(h: SettingsSectionHarness, edited: Edited, to: string) {
  const field = await openEditor(h, edited);
  await retype(h, field, to);
  await save(h);
  return field;
}

function failureInEditor(): string | null {
  const failure = within(editor())
    .queryAllByRole('alert')
    .find((alert) => alert.closest('[data-slot="field"]') === null);
  return failure?.textContent ?? null;
}

function toastTitles(): string[] {
  return shownNotices().map(({ title }) => title ?? '');
}

async function toastsAfterSettling(h: SettingsSectionHarness): Promise<string[]> {
  await h.settled();
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return toastTitles();
}

function sent(fake: SettingsApiFake, operation: SettingsApiOperation) {
  return fake.requests.filter((request) => request.operation === operation);
}

function updates(fake: SettingsApiFake) {
  return sent(fake, 'brains.update').map((request) => request.body);
}

function savedBrain(fake: SettingsApiFake, brainId = DOCS.brainId) {
  const state = fake.brains.get(brainId);
  if (state === undefined) throw new Error(`no project ${brainId} in the fake`);
  return { name: state.brain.name, alias: state.brain.alias };
}

async function landBrainRead(h: SettingsSectionHarness, brainId: string) {
  const read = settingsKeys(SETTINGS_API_ACCOUNT.userId).brain(brainId);
  const before = h.queries.getQueryState(read)?.dataUpdateCount ?? 0;
  await act(() => h.queries.invalidateQueries({ queryKey: read, exact: true }));
  expect(h.queries.getQueryState(read)?.dataUpdateCount).toBeGreaterThan(before);
}

function copyStatus(copy: HTMLElement): HTMLElement {
  const value = copy.closest<HTMLElement>('[data-slot="copy-value"]');
  if (value === null) throw new Error('the copy button is not inside a copied value');
  return within(value).getByRole('status');
}

function unansweredUnlandedHoldingTheNextRead(h: SettingsSectionHarness) {
  h.fake.failNext('brains.update', { answer: 'none', applied: false });
  const reread = h.fake.hold('brains.get', { phase: 'request' });
  return {
    async afterSave() {
      await reread.reached;
      const nextRead = h.fake.hold('brains.get', { phase: 'request' });
      reread.release();
      await nextRead.reached;
      return nextRead;
    },
  };
}

const ORIGIN = pageCloudServer();
const HOST = new URL(ORIGIN).host;
const REFUSED = "You don't have permission to change this brain's details.";
const UNCONFIRMED = "Couldn't confirm the change. Check the brain's details before trying again.";
const TRY_AGAIN = "Couldn't save the changes. Try again.";
const TAKEN = 'Another brain in Acme uses this URL.';

describe('Brain details', () => {
  test('the name is renamed in its dialog, sent trimmed and alone, shown in the row and confirmed, and the shell list catches up', async () => {
    const h = mountBrainGeneral({ shellList: true });
    await editButton('name');
    expect(within(details()).getByText('Docs')).toBeVisible();
    expect(within(details()).queryByRole('textbox')).toBeNull();
    expect(within(details()).queryByRole('button', { name: 'Save' })).toBeNull();

    const field = await openEditor(h, 'name');
    expect(field.value).toBe('Docs');
    expect(field).toHaveAttribute('aria-required', 'true');
    await retype(h, field, '  Handbook ');
    await save(h);
    await editorClosed();

    expect(updates(h.fake)).toEqual([{ name: 'Handbook' }]);
    expect(within(details()).getByText('Handbook')).toBeVisible();
    expect(await screen.findByText('Name set to Handbook')).toBeVisible();
    await vi.waitFor(() =>
      expect(screen.getByRole('list', { name: 'Shell projects' }).textContent).toContain(
        'Handbook',
      ),
    );
  });

  test('a renamed brain shows its new name in the shell list once the rename is saved, while the list is still being read again', async () => {
    const h = mountBrainGeneral({ shellList: true });
    await vi.waitFor(() => expect(shellListNames()).toContain('Docs'));
    const reread = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await edit(h, 'name', 'Handbook');
    await editorClosed();
    await reread.reached;

    await vi.waitFor(() => expect(shellListNames()).toEqual(['Guides', 'Handbook']));
  });

  test('a rename the server refuses leaves the shell list on the name it had', async () => {
    const h = mountBrainGeneral({ shellList: true });
    await vi.waitFor(() => expect(shellListNames()).toContain('Docs'));
    h.fake.failNext('brains.update', { status: 403 });

    await edit(h, 'name', 'Handbook');

    await vi.waitFor(() => expect(failureInEditor()).toBe(REFUSED));
    expect(shellListNames()).toEqual(['Guides', 'Docs']);
  });

  test('the URL dialog edits the slug after the address it builds, sends only the slug, and both addresses follow', async () => {
    const h = mountBrainGeneral();
    await editButton('URL');
    expect(within(details()).getByText(exactTextContent(`${HOST}/acme/docs`))).toBeVisible();

    const field = await openEditor(h, 'URL');
    expect(field.value).toBe('docs');
    expect(within(editor()).getByText(`${HOST}/acme/`, { ignore: '.sr-only' })).toBeVisible();
    expect(field).toHaveAccessibleName(`URL ${HOST}/acme/`);
    expect(
      within(editor()).getByText('Lowercase letters, numbers and hyphens, up to 63 characters'),
    ).toBeVisible();
    await retype(h, field, 'handbook');
    await h.user.keyboard('{Enter}');
    await h.settled();
    await editorClosed();

    expect(updates(h.fake)).toEqual([{ alias: 'handbook' }]);
    expect(savedBrain(h.fake)).toEqual({ name: 'Docs', alias: 'handbook' });
    expect(within(details()).getByText(exactTextContent(`${HOST}/acme/handbook`))).toBeVisible();
    expect(within(details()).getByText(exactTextContent(`${HOST}/mcp`))).toBeVisible();
    expect(await screen.findByText(`URL set to ${HOST}/acme/handbook`)).toBeVisible();
  });

  test('the description shows under its label, is edited in its dialog, sent trimmed and alone, confirmed, and removed by saving it empty', async () => {
    const h = mountBrainGeneral({ shellList: true });
    await editButton('description');
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'No description',
    );

    const field = await openEditor(h, 'description');
    expect(field.value).toBe('');
    expect(field).not.toHaveAttribute('aria-required');
    await retype(h, field, '  Runbooks and on-call notes for the payments service ');
    await save(h);
    await editorClosed();

    expect(updates(h.fake)).toEqual([
      { description: 'Runbooks and on-call notes for the payments service' },
    ]);
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'Runbooks and on-call notes for the payments service',
    );
    expect(await screen.findByText('Description saved')).toBeVisible();
    expect(shellListNames()).toEqual(['Guides', 'Docs']);

    await h.user.clear(await openEditor(h, 'description'));
    await save(h);
    await editorClosed();

    expect(updates(h.fake).at(-1)).toEqual({ description: '' });
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'No description',
    );
    expect(await screen.findByText('Description removed')).toBeVisible();
  });

  test('Enter saves the description, and a line break typed or pasted into it becomes a space', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'description');
    expect(field).toBeInstanceOf(HTMLTextAreaElement);
    await h.user.fill(field, 'Runbooks and on-call notes\nfor the payments service');
    expect(field.value).toBe('Runbooks and on-call notes for the payments service');
    await h.user.keyboard('{Enter}');
    await h.settled();
    await editorClosed();
    expect(updates(h.fake)).toEqual([
      { description: 'Runbooks and on-call notes for the payments service' },
    ]);
  });

  test('a saved description reaches the cached brain list while the list is still being read again', async () => {
    const h = mountBrainGeneral({ shellList: true });
    await vi.waitFor(() => expect(shellListNames()).toContain('Docs'));
    const reread = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await edit(h, 'description', 'Product docs and release notes');
    await editorClosed();
    await reread.reached;

    const listed = h.queries.getQueryData(
      shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE_ID).queryKey,
    );
    expect(listed?.items.find((item) => item.id === DOCS.brainId)?.description).toBe(
      'Product docs and release notes',
    );
  });

  test('an unanswered description save that did apply is confirmed by its re-read and shown in the row', async () => {
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { answer: 'none', applied: true });
    await edit(h, 'description', 'Product docs and release notes');
    await editorClosed();
    expect(await screen.findByText('Description saved')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'Product docs and release notes',
    );
  });

  test('saving the description dialog untouched sends nothing, even after another writer changed the description while it was open', async () => {
    const h = mountBrainGeneral();
    await openEditor(h, 'description');
    const state = h.fake.brains.get(DOCS.brainId);
    assert(state !== undefined);
    state.brain = { ...state.brain, description: 'Written by an agent' };
    await landBrainRead(h, DOCS.brainId);
    await vi.waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Edit description', hidden: true }),
      ).toHaveAccessibleDescription('Written by an agent'),
    );

    await save(h);
    await editorClosed();

    expect(updates(h.fake)).toEqual([]);
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'Written by an agent',
    );
  });

  test('the spaces around a pasted line break fold into one, and a line break that arrives some other way is folded too', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'description');
    await h.user.fill(field, 'Runbooks\n\n\tand on-call notes');
    expect(field.value).toBe('Runbooks and on-call notes');
    fireEvent.input(field, { target: { value: 'Runbooks\r\n  for payments' } });
    await vi.waitFor(() => expect(field.value).toBe('Runbooks for payments'));
    await save(h);
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ description: 'Runbooks for payments' }]);
  });

  test('a description over 300 characters shows the limit on the field and sends nothing', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'description');
    await h.user.fill(field, 'a'.repeat(301));
    await save(h);
    expect(
      within(editor()).getByText('Keep the description to 300 characters or fewer.'),
    ).toBeVisible();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(updates(h.fake)).toEqual([]);
  });

  test('saving an unchanged name sends nothing and closes the dialog', async () => {
    const h = mountBrainGeneral();
    await edit(h, 'name', 'Docs');
    await editorClosed();
    expect(updates(h.fake)).toEqual([]);
  });

  test('a slug that is not lowercase kebab-case shows the rule on the field and sends nothing', async () => {
    const h = mountBrainGeneral();
    const field = await edit(h, 'URL', 'Hand Book');
    expect(
      within(editor()).getByText(
        'Use lowercase letters and numbers, with single hyphens between them, up to 63 characters.',
      ),
    ).toBeVisible();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(updates(h.fake)).toEqual([]);
  });

  test('a slug another brain holds says so on the field, moves focus there and keeps the dialog, with no other failure line or toast, and a free slug then saves', async () => {
    const h = mountBrainGeneral();
    const field = await edit(h, 'URL', 'guides');
    await vi.waitFor(() => expect(within(editor()).getByText(TAKEN)).toBeVisible());
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(document.activeElement).toBe(field);
    expect(failureInEditor()).toBeNull();
    expect(await toastsAfterSettling(h)).toEqual([]);
    expect(savedBrain(h.fake)).toEqual({ name: 'Docs', alias: 'docs' });

    await retype(h, field, 'handbook');
    expect(within(editor()).queryByText(TAKEN)).toBeNull();
    await save(h);
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ alias: 'guides' }, { alias: 'handbook' }]);
  });

  test('reopening after a failed save and saving the unchanged value sends nothing and shows no second failure', async () => {
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { status: 503 });
    await edit(h, 'name', 'Handbook');
    await vi.waitFor(() => expect(failureInEditor()).toBe(TRY_AGAIN));
    await h.user.click(within(editor()).getByRole('button', { name: 'Cancel' }));
    await editorClosed();
    expect(await toastsAfterSettling(h)).toEqual([TRY_AGAIN]);

    expect((await openEditor(h, 'name')).value).toBe('Docs');
    await save(h);
    await editorClosed();
    expect(await toastsAfterSettling(h)).toEqual([TRY_AGAIN]);
    expect(updates(h.fake)).toEqual([{ name: 'Handbook' }]);
  });

  test('a save in progress cannot be dismissed and a second Enter sends nothing more', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    const held = h.fake.hold('brains.update', { phase: 'request' });
    await h.user.keyboard('{Enter}');
    await held.reached;
    await h.user.keyboard('{Enter}');
    await h.user.keyboard('{Escape}');
    expect(editor()).not.toHaveAttribute('data-closed');
    expect(within(editor()).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(within(editor()).getByRole('button', { name: 'Cancel' })).toBeDisabled();

    held.release();
    await h.settled();
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ name: 'Handbook' }]);
  });
});

describe('Spaces in the URL', () => {
  test('a space typed in the URL becomes a hyphen at the caret, and typing goes on after it', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'myproject');
    await h.user.keyboard('{Home}{ArrowRight}{ArrowRight} big ');
    expect(field.value).toBe('my-big-project');

    await save(h);
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ alias: 'my-big-project' }]);
  });

  test('a space typed next to a hyphen or at the start adds nothing', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'my-project');
    await h.user.keyboard('{Home}{ArrowRight}{ArrowRight}{ArrowRight} ');
    expect(field.value).toBe('my-project');
    await h.user.keyboard('{ArrowLeft} ');
    expect(field.value).toBe('my-project');
    await h.user.keyboard('{Home} ');
    expect(field.value).toBe('my-project');
    await h.user.keyboard('x');
    expect(field.value).toBe('xmy-project');
  });

  test('a space typed over a selection replaces it, adding nothing at the start or after a hyphen', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'my-project');
    await h.user.keyboard('{Home}{ArrowRight}{ArrowRight}{ArrowRight}{Shift>}{End}{/Shift} ');
    expect(field.value).toBe('my-');
    await h.user.keyboard('{ControlOrMeta>}a{/ControlOrMeta} ');
    expect(field.value).toBe('');
  });

  test('a space over a selection that a hyphen follows leaves no double hyphen and none at the start', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'my-big-project');
    await h.user.keyboard(
      '{Home}{ArrowRight}{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift} ',
    );
    expect(field.value).toBe('my-project');
    await h.user.keyboard('x');
    expect(field.value).toBe('my-xproject');

    await h.user.keyboard('{Home}{Shift>}{ArrowRight}{ArrowRight}{/Shift} ');
    expect(field.value).toBe('xproject');

    await retype(h, field, 'my-big-project');
    field.setSelectionRange(3, 6);
    paste(field, 'a b');
    expect(field.value).toBe('my-a-b-project');

    await retype(h, field, 'my-big-project');
    field.setSelectionRange(3, 6);
    paste(field, '  ');
    expect(field.value).toBe('my-project');

    await save(h);
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ alias: 'my-project' }]);
  });

  test('a space over a selection with a letter on one side removes only the selection', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'my-bigproject');
    await h.user.keyboard(
      '{Home}{ArrowRight}{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift} ',
    );
    expect(field.value).toBe('my-project');

    await retype(h, field, 'mybig-project');
    await h.user.keyboard(
      '{Home}{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift} ',
    );
    expect(field.value).toBe('my-project');
  });

  test('pasted text has each run of spaces turned into one hyphen, with none at the ends of the URL or beside a hyphen', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await h.user.clear(field);
    paste(field, ' my  big   project ');
    expect(field.value).toBe('my-big-project');

    await retype(h, field, 'myproject');
    await h.user.keyboard('{Home}{ArrowRight}{ArrowRight}');
    paste(field, ' big ');
    expect(field.value).toBe('my-big-project');
    await h.user.keyboard('x');
    expect(field.value).toBe('my-big-xproject');

    await retype(h, field, 'team-');
    paste(field, 'a - b');
    expect(field.value).toBe('team-a-b');
  });

  test('undo takes back a hyphen made from a space and what was typed before it', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await h.user.click(field);
    await h.user.keyboard('{End} big');
    expect(field.value).toBe('docs-big');
    for (let step = 0; step < 6; step += 1) {
      await h.user.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    }
    expect(field.value).toBe('docs');
  });

  test('a space inside an IME composition is left alone', async () => {
    const h = mountBrainGeneral();
    const field = await openEditor(h, 'URL');
    await h.user.clear(field);
    await cdp().send('Input.imeSetComposition', {
      text: 'ni hao',
      selectionStart: 6,
      selectionEnd: 6,
    });
    expect(field.value).toBe('ni hao');
    await cdp().send('Input.insertText', { text: '你好' });
    expect(field.value).toBe('你好');
  });

  test('the name keeps the spaces typed in it', async () => {
    const h = mountBrainGeneral();
    await edit(h, 'name', 'Team Handbook');
    await editorClosed();
    expect(updates(h.fake)).toEqual([{ name: 'Team Handbook' }]);
  });
});

describe('Brain details failures', () => {
  test('a refused save keeps the dialog and what was typed and says the caller may not change the details', async () => {
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { status: 403 });
    const field = await edit(h, 'name', 'Handbook');
    await vi.waitFor(() => expect(failureInEditor()).toBe(REFUSED));
    expect(field.value).toBe('Handbook');
  });

  test('a save refused because access changed keeps its dialog until it is closed, then the rows have no pencil and focus is on the row', async () => {
    const h = mountBrainGeneral();
    await editButton('name');
    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    await edit(h, 'name', 'Handbook');
    await vi.waitFor(() => expect(failureInEditor()).toBe(REFUSED));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Edit URL' })).toBeNull());
    expect(editor()).toBeVisible();

    await h.user.click(within(editor()).getByRole('button', { name: 'Cancel' }));
    await editorClosed();
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Name' }));
    expect(within(details()).getByText('Docs')).toBeVisible();
  });

  test('rows lose their pencil when a read shows access was lost, and keep their copy buttons', async () => {
    const h = mountBrainGeneral();
    await editButton('URL');
    h.fake.setBrainRole(DOCS.brainId, 'viewer');
    await landBrainRead(h, DOCS.brainId);
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Edit URL' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy brain URL' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy MCP address' })).toBeVisible();
  });

  test('a save that finds no brain says it is unavailable', async () => {
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { status: 404 });
    await edit(h, 'name', 'Handbook');
    await vi.waitFor(() =>
      expect(failureInEditor()).toBe('This brain is unavailable. Reload the page.'),
    );
  });

  test.for([409, 503])(
    'a save the server is too busy for (%i) asks to try again, keeps what was typed, and Save again saves',
    async (status) => {
      const h = mountBrainGeneral();
      h.fake.failNext('brains.update', { status });
      const field = await edit(h, 'URL', 'handbook');
      await vi.waitFor(() => expect(failureInEditor()).toBe(TRY_AGAIN));
      expect(field.value).toBe('handbook');
      expect(savedBrain(h.fake).alias).toBe('docs');
      await save(h);
      await editorClosed();
      expect(updates(h.fake)).toEqual([{ alias: 'handbook' }, { alias: 'handbook' }]);
    },
  );

  test('an unanswered save that did apply closes the dialog and shows the saved name', async () => {
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { answer: 'none', applied: true });
    await edit(h, 'name', 'Handbook');
    await editorClosed();
    expect(savedBrain(h.fake).name).toBe('Handbook');
    expect(within(details()).getByText('Handbook')).toBeVisible();
  });

  test('an unanswered save whose confirming read is lost asks to check, then closes once a later read shows it applied', async () => {
    const h = mountBrainGeneral();
    await editButton('URL');
    h.fake.failNext('brains.update', { answer: 'none', applied: true });
    const confirming = h.fake.hold('brains.get', { phase: 'request' });
    const later = h.fake.hold('brains.get', { phase: 'request' });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });
    const field = await openEditor(h, 'URL');
    await retype(h, field, 'handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await confirming.reached;
    confirming.release();
    await later.reached;
    await vi.waitFor(() => expect(failureInEditor()).toBe(UNCONFIRMED));
    later.release();
    await editorClosed();
    expect(sent(h.fake, 'brains.update')).toHaveLength(1);
    expect(within(details()).getByText(exactTextContent(`${HOST}/acme/handbook`))).toBeVisible();
  });

  test('a later read confirms the saved name in one toast while a newer draft stays open', async () => {
    const h = mountBrainGeneral();
    await editButton('name');
    h.fake.failNext('brains.update', { answer: 'none', applied: true });
    const confirming = h.fake.hold('brains.get', { phase: 'request' });
    const later = h.fake.hold('brains.get', { phase: 'request' });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await confirming.reached;
    confirming.release();
    await later.reached;
    await vi.waitFor(() => expect(failureInEditor()).toBe(UNCONFIRMED));
    await vi.waitFor(() => expect(toastTitles()).toEqual([UNCONFIRMED]));
    const [originalNotice] = shownNoticeCards();
    assert(originalNotice);
    await retype(h, field, 'Newer draft');
    later.release();
    await vi.waitFor(() => expect(failureInEditor()).toBeNull());
    expect(editor()).not.toHaveAttribute('data-closed');
    expect(field).toHaveValue('Newer draft');
    expect(savedBrain(h.fake).name).toBe('Handbook');
    await vi.waitFor(() => expect(toastTitles()).toEqual(['Name set to Handbook']));
    expect(await screen.findByRole('button', { name: 'Close toast' })).toBeVisible();
    expect(shownNoticeCards()).toEqual([originalNotice]);
  });
  test('a later read confirms the saved name after its unconfirmed toast starts closing', async () => {
    const h = mountBrainGeneral();
    await editButton('name');
    h.fake.failNext('brains.update', { answer: 'none', applied: true });
    const confirming = h.fake.hold('brains.get', { phase: 'request' });
    const later = h.fake.hold('brains.get', { phase: 'request' });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await confirming.reached;
    confirming.release();
    await later.reached;
    await vi.waitFor(() => expect(failureInEditor()).toBe(UNCONFIRMED));
    await vi.waitFor(() => expect(toastTitles()).toEqual([UNCONFIRMED]));
    const [originalNotice] = shownNoticeCards();
    assert(originalNotice);
    const exit = await dismissWithPausedExit(originalNotice, () =>
      swipeNotice(originalNotice, 'padding'),
    );
    later.release();
    await editorClosed();
    expect(savedBrain(h.fake).name).toBe('Handbook');
    expect(await screen.findByText('Name set to Handbook')).toBeVisible();
    const [replacement] = shownNoticeCards();
    assert(replacement);
    expect(replacement).not.toBe(originalNotice);
    expect(originalNotice).toBeInTheDocument();
    expect(originalNotice).toHaveAttribute('data-ending-style');
    exit.finish();
    await vi.waitFor(() => expect(originalNotice).not.toBeInTheDocument());
    expect(toastTitles()).toEqual(['Name set to Handbook']);
    await landBrainRead(h, DOCS.brainId);
    expect(shownNoticeCards()).toEqual([replacement]);
  });

  test('an unanswered save that did not apply asks to check, then says it was not saved once a read settles it, in one toast that changes', async () => {
    const h = mountBrainGeneral();
    await editButton('name');
    const unanswered = unansweredUnlandedHoldingTheNextRead(h);
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    const nextRead = await unanswered.afterSave();
    await vi.waitFor(() => expect(failureInEditor()).toBe(UNCONFIRMED));
    expect(await toastsAfterSettling(h)).toEqual([UNCONFIRMED]);
    nextRead.release();
    await vi.waitFor(() => expect(failureInEditor()).toBe(TRY_AGAIN));
    expect(await toastsAfterSettling(h)).toEqual([TRY_AGAIN]);
    expect(field.value).toBe('Handbook');
    expect(savedBrain(h.fake).name).toBe('Docs');
  });

  test("a save that fails after its brain is left shows one app-wide notice naming the first brain's name, with Open", async () => {
    renderWithI18n(<BaseToaster />);
    const h = mountBrainGeneral();
    h.fake.failNext('brains.update', { status: 503 });
    const answer = h.fake.hold('brains.update');
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    const request = await answer.reached;
    expect(request.params.brainId).toBe(DOCS.brainId);
    h.switchBrain(GUIDES_PATH);
    await vi.waitFor(() => expect(within(details()).getByText('Guides')).toBeVisible());
    await editorClosed();
    answer.release();
    await h.settled();
    expect(await screen.findAllByText('Name in Docs')).toHaveLength(1);
    const card = screen.getByRole('dialog', {
      name: 'Not saved',
      description: 'Name in Docs',
    });
    expect(within(card).getByRole('button', { name: 'Open' })).toBeVisible();
    expect(within(details()).getByText('Guides')).toBeVisible();
  });

  test('a save made in one brain lands there and confirms after the section moves to another, which keeps its own values', async () => {
    const h = mountBrainGeneral();
    const answer = h.fake.hold('brains.update');
    const field = await openEditor(h, 'name');
    await retype(h, field, 'Handbook');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await answer.reached;
    h.switchBrain(GUIDES_PATH);
    await vi.waitFor(() => expect(within(details()).getByText('Guides')).toBeVisible());
    answer.release();
    await h.settled();
    expect(savedBrain(h.fake)).toEqual({ name: 'Handbook', alias: 'docs' });
    expect(savedBrain(h.fake, GUIDES.brainId)).toEqual({ name: 'Guides', alias: 'guides' });
    expect(await screen.findByText('Name set to Handbook')).toBeTruthy();
    expect(within(details()).getByText('Guides')).toBeVisible();
    expect(within(details()).getByText(exactTextContent(`${HOST}/acme/guides`))).toBeVisible();
  });
});

describe('Brain details for a viewer', () => {
  test('a viewer sees the name, description and URL as text with no pencil and no View only marker, and their copy buttons', async () => {
    mountBrainGeneral({
      seeds: [{ ...DOCS, role: 'viewer', description: 'Product docs and release notes' }, GUIDES],
    });
    expect(await screen.findByText('Docs')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit description' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Description' })).toHaveAccessibleDescription(
      'Product docs and release notes',
    );
    expect(within(details()).getByText(exactTextContent(`${HOST}/acme/docs`))).toBeVisible();
    expect(within(details()).getByText(exactTextContent(`${HOST}/mcp`))).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit URL' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Name' })).toHaveAccessibleDescription('Docs');
    expect(within(details()).queryByText('View only')).toBeNull();
    expect(within(details()).getByRole('button', { name: 'Copy brain URL' })).toBeVisible();
    expect(within(details()).getByRole('button', { name: 'Copy MCP address' })).toBeVisible();
  });

  test('keeps a long viewer address inside its row at sm and above', async () => {
    const viewport = { width: innerWidth, height: innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    await page.viewport(700, 600);
    mountBrainGeneral({
      brainPath: LONG_PATH,
      seeds: [{ ...LONG, role: 'viewer' }],
      workspaceAlias: 'personal-974a9c22-69db-4786-9f82-03a8a94b6295',
    });
    const detailsRegion = await screen.findByRole('region', { name: 'Brain details' });
    const value = await within(detailsRegion).findByTitle(
      `${HOST}/personal-974a9c22-69db-4786-9f82-03a8a94b6295/capacity-rerun-20260930-resident`,
    );
    const copyValue = value.closest<HTMLElement>('[data-slot="copy-value"]');
    if (copyValue === null) throw new Error('the viewer URL value is missing its copy container');
    const detailsBox = detailsRegion.getBoundingClientRect();
    const valueBox = copyValue.getBoundingClientRect();
    expect(valueBox.left).toBeGreaterThanOrEqual(detailsBox.left);
    expect(valueBox.right).toBeLessThanOrEqual(detailsBox.right);
    const truncation = copyValue.querySelector<HTMLElement>('span[dir="rtl"]');
    if (truncation === null) throw new Error('the viewer URL value is missing its truncation span');
    expect(truncation.scrollWidth).toBeGreaterThan(truncation.clientWidth);
    expect(value).toHaveAttribute(
      'title',
      `${HOST}/personal-974a9c22-69db-4786-9f82-03a8a94b6295/capacity-rerun-20260930-resident`,
    );
  });
});

describe('Brain addresses', () => {
  test('keeps a long editable address inside its row at sm and above', async () => {
    const viewport = { width: innerWidth, height: innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    await page.viewport(700, 600);
    const h = mountBrainGeneral({
      brainPath: LONG_PATH,
      seeds: [LONG],
      workspaceAlias: 'personal-974a9c22-69db-4786-9f82-03a8a94b6295',
    });
    const detailsRegion = await screen.findByRole('region', { name: 'Brain details' });
    const value = await within(detailsRegion).findByTitle(
      `${HOST}/personal-974a9c22-69db-4786-9f82-03a8a94b6295/capacity-rerun-20260930-resident`,
    );
    const copyValue = value.closest<HTMLElement>('[data-slot="copy-value"]');
    if (copyValue === null) throw new Error('the URL value is missing its copy container');
    const detailsBox = detailsRegion.getBoundingClientRect();
    const valueBox = copyValue.getBoundingClientRect();
    expect(valueBox.left).toBeGreaterThanOrEqual(detailsBox.left);
    expect(valueBox.right).toBeLessThanOrEqual(detailsBox.right);
    const truncation = copyValue.querySelector<HTMLElement>('span[dir="rtl"]');
    if (truncation === null) throw new Error('the URL value is missing its truncation span');
    expect(truncation.scrollWidth).toBeGreaterThan(truncation.clientWidth);
    expect(value).toHaveAttribute(
      'title',
      `${HOST}/personal-974a9c22-69db-4786-9f82-03a8a94b6295/capacity-rerun-20260930-resident`,
    );
    await h.settled();
  });

  test('keeps the label share of a short-value row in the below-sm wrapping layout', async () => {
    const viewport = { width: innerWidth, height: innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    await page.viewport(610, 600);
    mountBrainGeneral();
    const name = await screen.findByText('Name', { exact: true });
    expect(name.parentElement?.getBoundingClientRect().width).toBeGreaterThan(420);
  });

  test('stacks a long URL action below the label in the below-sm wrapping layout', async () => {
    const viewport = { width: innerWidth, height: innerHeight };
    onTestFinished(() => page.viewport(viewport.width, viewport.height));
    await page.viewport(390, 844);
    mountBrainGeneral({
      brainPath: LONG_PATH,
      seeds: [LONG],
      workspaceAlias: 'personal-974a9c22-69db-4786-9f82-03a8a94b6295',
    });
    const label = await screen.findByText('URL', { exact: true });
    const editUrl = await editButton('URL');
    expect(editUrl.getBoundingClientRect().top).toBeGreaterThan(
      label.getBoundingClientRect().bottom,
    );
  });

  test('the URL row copies the address it shows, on this site', async () => {
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const h = mountBrainGeneral();
    await h.user.click(await screen.findByRole('button', { name: 'Copy brain URL' }));
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(`${ORIGIN}/acme/docs`));
  });
});

test('a viewer can copy the MCP address, which is the same for every brain', async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const h = mountBrainGeneral({ seeds: [{ ...DOCS, role: 'viewer' }, GUIDES] });
  const address = `${ORIGIN}/mcp`;
  expect(await screen.findByText(exactTextContent(`${HOST}/mcp`))).toBeVisible();
  const copy = screen.getByRole('button', { name: 'Copy MCP address' });
  copy.focus();
  await h.user.keyboard('{Enter}');
  await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(address));
  await vi.waitFor(() => expect(copyStatus(copy)).toHaveTextContent('Copied'));
  expect(sent(h.fake, 'brains.update')).toHaveLength(0);

  h.switchBrain(GUIDES_PATH);
  expect(await screen.findByText(exactTextContent(`${HOST}${GUIDES_PATH}`))).toBeVisible();
  expect(screen.getByText(exactTextContent(`${HOST}/mcp`))).toBeVisible();
  await h.user.click(screen.getByRole('button', { name: 'Copy MCP address' }));
  await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(2));
  expect(clipboardWrite).toHaveBeenLastCalledWith(address);
});

test('a refused MCP address copy shows an inline error and can be tried again', async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const clipboardWrite = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new Error('clipboard refused'))
    .mockResolvedValue();
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  const h = mountBrainGeneral();
  const copy = await screen.findByRole('button', { name: 'Copy MCP address' });
  await h.user.click(copy);
  await vi.waitFor(() =>
    expect(copyStatus(copy)).toMatchTextContent(
      /^Couldn't copy\. Select the text and press .+ to copy it\.$/,
    ),
  );
  expect(window.getSelection()?.toString()).toBe(`${ORIGIN}/mcp`);
  await h.user.click(copy);
  await vi.waitFor(() => expect(copyStatus(copy)).toHaveTextContent('Copied'));
  expect(clipboardWrite).toHaveBeenCalledTimes(2);
});

describe('Brain General while the brain is set up', () => {
  test('says why the name and URL wait, offers no edit, and asks the brain nothing about its storage use', async () => {
    const h = mountBrainGeneral({ settingUp: true });

    expect(
      await screen.findByText('You can rename this brain and change its URL when setup finishes.'),
    ).toBeVisible();
    expect(within(details()).getByText('Docs')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit URL' })).toBeNull();
    await h.settled();
    expect(
      h.fake.requests.filter(
        (request) =>
          request.operation === 'uploads.usage' ||
          (request.operation === 'brains.get' && request.params.includeUsage === 'true'),
      ),
    ).toEqual([]);
  });

  test('the creator sees why the name and URL wait for setup, with the name as text', async () => {
    const h = mountBrainGeneral({
      seeds: [{ ...DOCS, role: 'owner', status: 'pending' }, GUIDES],
      settingUp: true,
    });

    expect(
      await screen.findByText('You can rename this brain and change its URL when setup finishes.'),
    ).toBeVisible();
    const read = h.queries.getQueryData<CloudBrain>(
      settingsKeys(SETTINGS_API_ACCOUNT.userId).brain(DOCS.brainId),
    );
    expect(read?.capabilities.rename.reasons).toEqual(['brain_setting_up']);
    expect(within(details()).getByText('Docs')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
  });
});

describe('Brain General loading', () => {
  test('the section keeps one placeholder until the brain and its access decision have arrived', async () => {
    const h = mountBrainGeneral();
    const held = h.fake.hold('brains.get', { phase: 'request' });
    await held.reached;
    expect(screen.queryByRole('button', { name: 'Edit name' })).toBeNull();
    expect(screen.queryByText('Docs')).toBeNull();
    expect(screen.getAllByText('Loading')).toHaveLength(1);
    held.release();
    expect(await screen.findByText('Docs')).toBeVisible();
    expect(screen.queryByText('Loading')).toBeNull();
  });
});

async function mountBrainGeneralIn(theme: Theme) {
  localStorage.setItem('ok-theme-v1', theme);
  const h = mountBrainGeneral();
  await editButton('name');
  await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
  expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
  return h;
}

async function contrastOf(h: SettingsSectionHarness, region: HTMLElement): Promise<ContrastReport> {
  await parkPointerInCorner(h.user);
  expect(region.querySelector(':hover')).toBeNull();
  await settleAnimations();
  return colorContrastOf(region);
}

function expectReadableAtAA(report: ContrastReport, texts: readonly string[]) {
  const evidence = JSON.stringify(report);
  expect(report.checked, evidence).toEqual(
    expect.arrayContaining(texts.map((text) => expect.stringContaining(text))),
  );
  expect(report.failing, evidence).toEqual([]);
  expect(report.undetermined, evidence).toEqual([]);
}

describe('Brain General in the default themes', () => {
  test.each(THEMES)(
    'every word of the details reads at AA contrast in the %s theme',
    async (theme) => {
      const h = await mountBrainGeneralIn(theme);
      expectReadableAtAA(await contrastOf(h, details()), [
        '>Brain details<',
        '>URL<',
        '>MCP address<',
        `>${HOST}/<`,
        '>acme/docs<',
      ]);
    },
  );
});
