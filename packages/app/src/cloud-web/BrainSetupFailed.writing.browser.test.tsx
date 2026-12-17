import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, screen, waitFor, within } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn } from '@/components/ui/base-toast.test-helper';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import { sharedExtensions } from '@/editor/extensions/shared';
import { cloudCollaborationAddress } from '@/lib/brain-scope';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  markPendingBrainFailed,
  notePendingWriting,
  noteWritingCarryFailed,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from '@/lib/pending-brain-record';
import {
  downloadPendingWriting,
  listPendingWriting,
  PendingWritingReaderLoadError,
} from '@/lib/pending-brain-recovery';
import { cloudBrainStorageScope } from '@/lib/storage-scope';
import { isNoticeActive, toast, toastId } from '@/lib/toast';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  cleanupCloudWeb,
  prepareCloudWebPage,
  renderCloudWebAt,
  type UnroutedAnswer,
} from './cloud-web-shell.test-helper';
import { presentWritingMove } from './setup-writing-move';
import { shellQueries } from './shell-data';

vi.mock(import('@/lib/pending-brain-recovery'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, downloadPendingWriting: vi.fn(actual.downloadPendingWriting) };
});

const ACCOUNT = SETTINGS_API_ACCOUNT.id;
const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const FAILED = {
  brainId: '1e2d3c4b-5a69-4788-9a1b-2c3d4e5f6a71',
  alias: 'field-notes',
  name: 'Field Notes',
};
const AGAIN = {
  brainId: '2f3e4d5c-6b7a-4899-8b2c-3d4e5f6a7b82',
  alias: 'field-notes-2',
};

afterEach(async () => {
  cleanupCloudWeb();
  toast.clearAll();
  vi.restoreAllMocks();
  resetPendingBrainsForTests();
  localStorage.clear();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined)
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
});

function renderWritingNotices() {
  renderWithI18n(<BaseToaster />);
}

async function leaveWritingFromAFailedSetup(markdown: string, description = '') {
  prepareCloudWebPage();
  recordAcceptedBrain(ACCOUNT, {
    brainId: FAILED.brainId,
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    alias: FAILED.alias,
    name: FAILED.name,
    description,
    createdAt: Date.now(),
    audience: 'team',
  });
  notePendingWriting(ACCOUNT, FAILED.brainId);
  markPendingBrainFailed(ACCOUNT, FAILED.brainId, 'setup-failed');
  const doc = new Y.Doc();
  const json = new MarkdownManager({ extensions: sharedExtensions }).parse(markdown);
  prosemirrorJSONToYXmlFragment(getSchema(sharedExtensions), json, doc.getXmlFragment('default'));
  const persistence = createClientPersistence({
    accountId: ACCOUNT,
    storageScope: cloudBrainStorageScope(
      { server: pageCloudServer(), accountId: ACCOUNT },
      FAILED.brainId,
    ),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: '',
    documentPath: 'untitled.md',
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  doc.destroy();
}

const creationAgain: UnroutedAnswer = (url, init) => {
  if (url.pathname === `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`)
    return Promise.resolve(Response.json({ alias: AGAIN.alias }));
  if (init.method === 'POST' && url.pathname === `/v1/workspaces/${ACME.workspaceId}/brains`)
    return Promise.resolve(
      Response.json(
        {
          kind: 'cloud',
          id: AGAIN.brainId,
          audience: 'team',
          workspaceId: ACME.workspaceId,
          name: FAILED.name,
          alias: AGAIN.alias,
          description: '',
          status: 'pending',
          origin: null,
          url: null,
          collabUrl: null,
          createdAt: '2026-12-05T10:00:00.000Z',
          updatedAt: '2026-12-05T10:00:00.000Z',
          ...brainCapabilities({ kind: 'setting_up' }),
          lastOpenedAt: null,
          owners: [],
        },
        { status: 201 },
      ),
    );
  return undefined;
};

const holdAgainReads = (fake: SettingsApiFake) => {
  fake.brainReadGates.set(AGAIN.brainId, new Promise(() => {}));
};

function refusePendingDocumentMarks() {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.includes(':pending-documents-v1:'))
      throw new DOMException('full', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
}

describe('creating a brain again with the writing a failed setup left on this device', () => {
  test("opens New brain with the failed brain's description, read back from this device, and records it for the brain made again", async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n', 'Field research notes');
    renderWritingNotices();
    const { shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    expect(within(dialog).getByRole('textbox', { name: /^Description/ })).toHaveValue(
      'Field research notes',
    );
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() =>
      expect(
        readPendingBrains(ACCOUNT).find(({ brainId }) => brainId === AGAIN.brainId)?.description,
      ).toBe('Field research notes'),
    );
  });

  test('when the writing cannot be moved, says so, keeps it on this device, and offers to download it', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    renderWritingNotices();
    const { router, shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    refusePendingDocumentMarks();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    const notice = await screen.findByRole('heading', {
      name: "Your writing couldn't be added to Field Notes. It's still on this device.",
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/acme/${AGAIN.alias}/`));
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toHaveLength(1);
    expect(readPendingBrains(ACCOUNT).find(({ brainId }) => brainId === FAILED.brainId)).toEqual(
      expect.objectContaining({ phase: 'failed' }),
    );

    await screen.findByTestId('setup-writing-notice');
    vi.mocked(Storage.prototype.setItem).mockRestore();
    const toastElement = notice.closest('[data-slot="notice-card"]');
    if (!(toastElement instanceof HTMLElement)) throw new Error('the notice is not a toast');
    within(toastElement).getByRole('button', { name: 'Download' }).focus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(saved).toEqual(['Field Notes untitled-draft.md']));
  });

  test('stays open with the name, says why, and stops offering Create brain when the workspace list no longer includes the workspace', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    let creates = 0;
    const { fake, shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      (url, init) => {
        if (init.method === 'POST' && url.pathname === `/v1/workspaces/${ACME.workspaceId}/brains`)
          creates += 1;
        return creationAgain(url, init);
      },
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    const create = within(dialog).getByRole('button', { name: 'Create brain' });
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    fake.workspaces = [];

    await act(() =>
      queryClient.refetchQueries({
        queryKey: shellQueries(ACCOUNT).workspaces().queryKey,
      }),
    );

    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toBe(
        "You don't have permission to create brains in this workspace.",
      ),
    );
    expect(screen.getByRole('dialog', { name: 'Create new brain' })).toBe(dialog);
    expect(within(dialog).getByRole('textbox', { name: 'Brain name' })).toHaveProperty(
      'value',
      FAILED.name,
    );
    expect(create.matches(':disabled, [aria-disabled="true"]')).toBe(true);
    await userEvent.click(create, { force: true });
    expect(creates).toBe(0);
  });
});

function headingsWhileOn(
  router: { readonly state: { readonly location: { readonly pathname: string } } },
  pathname: string,
) {
  const seen = new Set<string>();
  const sample = () => {
    if (router.state.location.pathname !== pathname) return;
    for (const heading of document.querySelectorAll('h1')) seen.add(heading.textContent ?? '');
  };
  const observer = new MutationObserver(sample);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return seen;
}

describe('a failed setup whose writing waits on this device', () => {
  test('offers the writing back on its page after a reload, and carrying it lands on the carried page without showing another view first', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    renderWritingNotices();
    const { router, shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await screen.findByRole('heading', { name: `Couldn't set up ${FAILED.name}` });
    const headings = headingsWhileOn(router, `/acme/${FAILED.alias}/`);
    await userEvent.click(
      screen.getByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );

    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/acme/${AGAIN.alias}/~/untitled.md`),
    );
    expect(router.state.location.hash).toBe('');
    expect(await listPendingWriting(ACCOUNT, AGAIN.brainId)).toHaveLength(1);
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toEqual([]);
    expect([...headings].filter((text) => text !== `Couldn't set up ${FAILED.name}`)).toEqual([]);
  });

  test('says so, and lands on the carried page, when the writing moved but its old copy could not be removed', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderWritingNotices();
    const { router, shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementationOnce(() => {
      const request = { error: new DOMException('blocked', 'UnknownError') } as {
        error: DOMException;
        onerror?: () => void;
      };
      queueMicrotask(() => request.onerror?.());
      return request as unknown as IDBOpenDBRequest;
    });

    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    expect(
      await screen.findByRole('dialog', {
        name: "Your writing is in Field Notes, but its old copy couldn't be removed from this device.",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /couldn't be added to Field Notes/ })).toBeNull();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/acme/${AGAIN.alias}/~/untitled.md`),
    );
    expect(router.state.location.hash).toBe('');
  });

  test('says why the writing cannot go into a new brain where brains cannot be created, and still offers Download', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    const { shownAt } = renderCloudWebAt(`/acme/${FAILED.alias}/`, {
      workspaces: [{ ...ACME, canCreateBrains: false }],
      brains: [],
    });
    await shownAt(`/acme/${FAILED.alias}/`);

    expect(
      await screen.findByText(
        "You can't create brains in this workspace, so this writing can't go into a new one here. Download keeps a copy.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create it again/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  test('is offered on the Home card too, which carries the writing into the new brain and offers no Dismiss', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    const { router, shownAt } = renderCloudWebAt(
      '/acme',
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt('/acme');
    const createAgain = await screen.findByRole('button', {
      name: 'Create it again with this writing',
    });
    const main = within(screen.getByRole('main'));
    expect(main.getByRole('link', { name: 'Review the writing' }).getAttribute('href')).toBe(
      `/acme/${FAILED.alias}/`,
    );
    expect(main.queryByRole('button', { name: 'Dismiss' })).toBeNull();

    await userEvent.click(createAgain);
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    expect(within(dialog).getByRole('textbox', { name: 'Brain name' })).toHaveProperty(
      'value',
      FAILED.name,
    );
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/acme/${AGAIN.alias}/~/untitled.md`),
    );
    expect(router.state.location.hash).toBe('');
    expect(await listPendingWriting(ACCOUNT, AGAIN.brainId)).toHaveLength(1);
    expect(readPendingBrains(ACCOUNT).map(({ brainId }) => brainId)).toEqual([AGAIN.brainId]);
  });
});

const NOTICE = 'Your writing from the earlier Field Notes setup is still on this device.';
const CARRIED_TO = {
  brainId: AGAIN.brainId,
  workspaceAlias: ACME.alias,
  alias: AGAIN.alias,
  name: FAILED.name,
};

function rememberTheBrainMadeAgain() {
  noteWritingCarryFailed(ACCOUNT, FAILED.brainId, CARRIED_TO);
}

function brainMadeAgainStillSettingUp() {
  recordAcceptedBrain(ACCOUNT, {
    brainId: AGAIN.brainId,
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    alias: AGAIN.alias,
    name: FAILED.name,
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
}

const RENAMED_ALIAS = 'field-notes-renamed';

const READY_AGAIN = {
  brainId: AGAIN.brainId,
  workspaceId: ACME.workspaceId,
  name: FAILED.name,
  alias: AGAIN.alias,
  status: 'ready' as const,
};

function importsInto(brainId: string, imported: { path: string; body: string }[]): UnroutedAnswer {
  return (url, init) => {
    if (init.method !== 'POST' || url.pathname !== `/v1/brains/${brainId}/files/import`)
      return undefined;
    const body = JSON.parse(String(init.body)) as { path: string; base64: string };
    const bytes = Uint8Array.from(atob(body.base64), (char) => char.charCodeAt(0));
    imported.push({ path: body.path, body: new TextDecoder().decode(bytes) });
    return Promise.resolve(
      Response.json(documentItem(body.path, { brainId, size: bytes.byteLength }), { status: 201 }),
    );
  };
}

describe('writing a brain made again could not take', () => {
  test('is offered inside that brain with Move it here, Download and Discard, and the notice stays until the writing moves', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderWritingNotices();
    const { router, shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Create it again with this writing' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Create new brain' });
    await waitFor(() =>
      expect(within(dialog).getByTestId('web-create-url').textContent).toContain(
        `/acme/${AGAIN.alias}`,
      ),
    );
    refusePendingDocumentMarks();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create brain' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/acme/${AGAIN.alias}/`));
    vi.mocked(Storage.prototype.setItem).mockRestore();

    const notice = await screen.findByTestId('setup-writing-notice');
    expect(notice.textContent).toContain(NOTICE);
    expect(within(notice).getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(within(notice).getByRole('button', { name: 'Discard' })).toBeTruthy();
    const moveNoticeId = toastId(`pending-writing-move:${FAILED.brainId}`);
    expect(isNoticeActive(moveNoticeId, 'until-closed')).toBe(true);

    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await userEvent.click(within(notice).getByRole('button', { name: 'Move it here' }));

    await expect.element(page.getByTestId('setup-writing-notice')).not.toBeInTheDocument();
    const moved = page.getByRole('dialog', {
      name: 'Moved your writing into Field Notes.',
    });
    await expect.element(moved).toBeVisible();
    expect(moved.getByRole('button', { name: 'Download' }).elements()).toHaveLength(0);
    expect(isNoticeActive(moveNoticeId)).toBe(true);
    expect(await listPendingWriting(ACCOUNT, AGAIN.brainId)).toHaveLength(1);
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toEqual([]);
    expect(readPendingBrains(ACCOUNT).map(({ brainId }) => brainId)).toEqual([AGAIN.brainId]);

    await act(() => commands.parkPointerOutsideViewport());
    expect(document.hasFocus()).toBe(true);
    await expectToastExpiresIn(moved, 4000);
  });

  test('is offered again after a reload inside the brain made to take it', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    brainMadeAgainStillSettingUp();
    rememberTheBrainMadeAgain();
    renderWritingNotices();
    const { shownAt } = renderCloudWebAt(
      `/acme/${AGAIN.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${AGAIN.alias}/`);

    expect((await screen.findByTestId('setup-writing-notice')).textContent).toContain(NOTICE);
  });

  test('is a warning toast with its three actions and no way to put it aside', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    brainMadeAgainStillSettingUp();
    rememberTheBrainMadeAgain();
    renderWithI18n(<BaseToaster />);
    const { shownAt } = renderCloudWebAt(
      `/acme/${AGAIN.alias}/`,
      { workspaces: [ACME], brains: [] },
      creationAgain,
      holdAgainReads,
    );
    await shownAt(`/acme/${AGAIN.alias}/`);

    const notice = await screen.findByTestId('setup-writing-notice');
    expect(notice.dataset.type).toBe('warning');
    expect(within(notice).queryByRole('button', { name: 'Close toast' })).toBeNull();
    const copyMessage = within(notice).getByRole('button', { name: 'Copy message' });
    expect(
      within(notice)
        .getAllByRole('button')
        .filter((button) => button !== copyMessage)
        .map((button) => button.textContent),
    ).toEqual(['Download', 'Discard', 'Move it here']);
  });

  test('moves into the ready brain from the Home card, at the address the brain has now, and no longer offers to create a third brain', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    rememberTheBrainMadeAgain();
    const imported: { path: string; body: string }[] = [];
    renderWritingNotices();
    const { router, shownAt } = renderCloudWebAt(
      '/acme',
      { workspaces: [ACME], brains: [{ ...READY_AGAIN, alias: RENAMED_ALIAS }] },
      (url, init) => {
        if (url.pathname.endsWith(`/brains/${AGAIN.brainId}/bootstrap`))
          return Promise.resolve(
            Response.json({
              projectId: AGAIN.brainId,
              projectName: READY_AGAIN.name,
              collabUrl: cloudCollaborationAddress(pageCloudServer(), AGAIN.brainId),
            }),
          );
        return importsInto(AGAIN.brainId, imported)(url, init);
      },
    );
    await shownAt('/acme');
    const move = await screen.findByRole('button', { name: 'Move it into Field Notes' });
    const main = within(screen.getByRole('main'));
    expect(main.queryByRole('button', { name: /Create it again/ })).toBeNull();
    expect(main.getByRole('link', { name: 'Review the writing' })).toBeTruthy();

    await userEvent.click(move);

    expect(
      await screen.findByRole('dialog', {
        name: 'Moved your writing into Field Notes.',
      }),
    ).toBeTruthy();
    expect(imported).toEqual([{ path: 'untitled.md', body: 'Notes from the field.\n' }]);
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toEqual([]);
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
    await waitFor(() =>
      expect(router.state.location.pathname.startsWith(`/acme/${RENAMED_ALIAS}/`)).toBe(true),
    );
  });

  test('offers Reload when the app could not load the code for reading saved writing', async () => {
    renderWritingNotices();
    presentWritingMove(
      { kind: 'not-moved', failure: 'reload-required' },
      { accountId: ACCOUNT, fromBrainId: FAILED.brainId, writingName: FAILED.name },
      FAILED.name,
    );

    const notice = await screen.findByRole('dialog', { name: "Couldn't load part of the app" });
    expect(within(notice).getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(within(notice).queryByRole('button', { name: 'Download' })).toBeNull();
  });

  test('a failed reader load on a resumed move shows the delivery count with Reload', async () => {
    renderWritingNotices();
    presentWritingMove(
      { kind: 'partly-moved', pages: ['sent.md'], failure: 'reload-required' },
      { accountId: ACCOUNT, fromBrainId: FAILED.brainId, writingName: FAILED.name },
      FAILED.name,
    );

    const notice = await screen.findByRole('dialog', { name: "Couldn't load part of the app" });
    expect(notice.textContent).toContain(
      '1 page reached Field Notes. The rest is still on this device.',
    );
    expect(within(notice).getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  test('a move a retry cannot fix says why, offers Download in its message, and says where Discard is', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    rememberTheBrainMadeAgain();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderWritingNotices();
    const { shownAt } = renderCloudWebAt(
      '/acme',
      { workspaces: [ACME], brains: [READY_AGAIN] },
      (url, init) =>
        init.method === 'POST' && url.pathname === `/v1/brains/${AGAIN.brainId}/files/import`
          ? Promise.resolve(
              Response.json({ code: 'PAYLOAD_TOO_LARGE', message: 'Too large.' }, { status: 413 }),
            )
          : undefined,
    );
    await shownAt('/acme');

    await userEvent.click(await screen.findByRole('button', { name: 'Move it into Field Notes' }));

    const shown = await screen.findByRole('dialog', {
      name: "Your writing is too large for Field Notes, so it can't be moved there. Download it, or discard it from the brain that couldn't be set up.",
    });
    expect(within(shown).getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByText(/Try again/)).toBeNull();
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toHaveLength(1);
  });

  test('on the failed brain page offers Move it into the brain made again, with Download and Discard', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    rememberTheBrainMadeAgain();
    const { shownAt } = renderCloudWebAt(`/acme/${FAILED.alias}/`, {
      workspaces: [ACME],
      brains: [READY_AGAIN],
    });
    await shownAt(`/acme/${FAILED.alias}/`);

    await screen.findByRole('heading', { name: `Couldn't set up ${FAILED.name}` });
    expect(await screen.findByRole('button', { name: 'Move it into Field Notes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create it again/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy();
  });
});

function brainMadeAgainFailedToo() {
  brainMadeAgainStillSettingUp();
  notePendingWriting(ACCOUNT, AGAIN.brainId);
  markPendingBrainFailed(ACCOUNT, AGAIN.brainId, 'setup-failed');
}

describe('writing waiting for a brain made again that can no longer take it', () => {
  test.each([
    ['failed setup too', brainMadeAgainFailedToo],
    ['is gone', () => {}],
  ])(
    'offers to create the brain again on the failed page when that brain %s',
    async (_name, arrange) => {
      await leaveWritingFromAFailedSetup('Notes from the field.\n');
      arrange();
      rememberTheBrainMadeAgain();
      const { shownAt } = renderCloudWebAt(`/acme/${FAILED.alias}/`, {
        workspaces: [ACME],
        brains: [],
      });
      await shownAt(`/acme/${FAILED.alias}/`);

      expect(
        await screen.findByRole('button', { name: 'Create it again with this writing' }),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Move it into/ })).toBeNull();
    },
  );

  test.each([
    ['failed setup too', brainMadeAgainFailedToo],
    ['is gone', () => {}],
  ])(
    'offers to create the brain again on the Home card when that brain %s',
    async (_name, arrange) => {
      await leaveWritingFromAFailedSetup('Notes from the field.\n');
      arrange();
      rememberTheBrainMadeAgain();
      const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
      await shownAt('/acme');

      const card =
        (await screen.findAllByText("Couldn't set up"))[0]?.closest(
          '[data-slot="card"], article, li',
        ) ?? document.body;
      expect(
        await within(card as HTMLElement).findByRole('button', {
          name: 'Create it again with this writing',
        }),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Move it into/ })).toBeNull();
    },
  );
});

describe('writing waiting for a brain made again known only from the brains list', () => {
  test('the failed page offers no create action until the list has decided, then offers the move', async () => {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    rememberTheBrainMadeAgain();
    let held: { readonly release: () => void; readonly reached: Promise<unknown> } | undefined;
    const { shownAt } = renderCloudWebAt(
      `/acme/${FAILED.alias}/`,
      { workspaces: [ACME], brains: [READY_AGAIN] },
      undefined,
      (fake) => {
        held = fake.hold('brains.list');
      },
    );
    await shownAt(`/acme/${FAILED.alias}/`);
    await screen.findByRole('heading', { name: `Couldn't set up ${FAILED.name}` });
    await waitFor(() =>
      expect(queryClient.getQueryState(shellQueries(ACCOUNT).workspaces().queryKey)?.status).toBe(
        'success',
      ),
    );
    await held?.reached;
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();

    expect(screen.queryByRole('button', { name: /Create it again/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Move it into/ })).toBeNull();

    held?.release();

    expect(await screen.findByRole('button', { name: 'Move it into Field Notes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create it again/ })).toBeNull();
  });
});

describe('the notice inside a ready brain made again', () => {
  async function showNoticeInReadyBrain(unrouted?: UnroutedAnswer) {
    await leaveWritingFromAFailedSetup('Notes from the field.\n');
    rememberTheBrainMadeAgain();
    renderWritingNotices();
    const rendered = renderCloudWebAt(
      `/acme/${AGAIN.alias}/`,
      { workspaces: [ACME], brains: [READY_AGAIN] },
      (url, init) => {
        if (/\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url.pathname))
          return Promise.resolve(
            Response.json({
              projectId: AGAIN.brainId,
              projectName: READY_AGAIN.name,
              collabUrl: cloudCollaborationAddress(pageCloudServer(), AGAIN.brainId),
            }),
          );
        if (url.pathname.endsWith(`/brains/${AGAIN.brainId}/files`))
          return Promise.resolve(
            Response.json({ items: [], nextCursor: null, folderRevision: '0' }),
          );
        return unrouted?.(url, init);
      },
    );
    await rendered.shownAt(`/acme/${AGAIN.alias}/`);
    return { notice: await screen.findByTestId('setup-writing-notice'), ...rendered };
  }

  test('Move it here imports the writing into the brain, the notice goes, and focus lands on the page content', async () => {
    const imported: { path: string; body: string }[] = [];
    const { notice } = await showNoticeInReadyBrain(importsInto(AGAIN.brainId, imported));

    await userEvent.click(within(notice).getByRole('button', { name: 'Move it here' }));

    await waitFor(() => expect(screen.queryByTestId('setup-writing-notice')).toBeNull());
    expect(imported).toEqual([{ path: 'untitled.md', body: 'Notes from the field.\n' }]);
    expect(
      await screen.findByRole('dialog', {
        name: 'Moved your writing into Field Notes.',
      }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(document.querySelector('[data-slot="shell-content"]'));
    expect(readPendingBrains(ACCOUNT)).toEqual([]);
  });

  test('Download offers Reload when the saved writing reader cannot load', async () => {
    const { notice } = await showNoticeInReadyBrain();
    vi.mocked(downloadPendingWriting).mockRejectedValueOnce(new PendingWritingReaderLoadError());

    await userEvent.click(within(notice).getByRole('button', { name: 'Download' }));

    const error = await screen.findByRole('dialog', { name: "Couldn't load part of the app" });
    expect(within(error).getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.queryByText("Your writing couldn't be downloaded. Try again.")).toBeNull();
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toHaveLength(1);
  });

  test("Download saves the failed setup's writing, and a confirmed Discard removes it, says so and keeps focus in the page", async () => {
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    const { notice } = await showNoticeInReadyBrain();

    await userEvent.click(within(notice).getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(saved).toEqual(['Field Notes untitled-draft.md']));

    await userEvent.click(within(notice).getByRole('button', { name: 'Discard' }));
    const confirm = await screen.findByRole('alertdialog');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Discard writing' }));

    await waitFor(() => expect(screen.queryByTestId('setup-writing-notice')).toBeNull());
    expect(
      await screen.findByRole('dialog', {
        name: 'Discarded your writing for Field Notes.',
      }),
    ).toBeTruthy();
    expect(await listPendingWriting(ACCOUNT, FAILED.brainId)).toEqual([]);
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('[data-slot="shell-content"]')),
    );
  });

  test('a discard that fails, and a later cancel, return focus to Discard', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { notice } = await showNoticeInReadyBrain();
    const discard = within(notice).getByRole('button', { name: 'Discard' });
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementationOnce(() => {
      const request = { error: new DOMException('blocked', 'UnknownError') } as {
        error: DOMException;
        onerror?: () => void;
      };
      queueMicrotask(() => request.onerror?.());
      return request as unknown as IDBOpenDBRequest;
    });

    await userEvent.click(discard);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard writing',
      }),
    );

    expect(await screen.findByText("Your writing couldn't be discarded. Try again.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(discard));

    await userEvent.click(discard);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Keep it' }),
    );

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(discard));
    expect(screen.getByTestId('setup-writing-notice')).toBe(notice);
  });
});
