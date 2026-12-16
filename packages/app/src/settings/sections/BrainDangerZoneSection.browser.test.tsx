import type {
  CloudConvertReleaseResult,
  CloudFolderBindResult,
  CloudFolderRemoveResult,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderUnbindResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import {
  BRAIN_ID,
  BRAIN_URL,
  FOLDER,
  folderState,
  showCloudBrain,
  stuckDoc,
} from '@/components/CloudFolderBadge.test-helper';
import { Button } from '@/components/ui/base-button';
import { _resetAppliedWindowView } from '@/lib/applied-window-report';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import {
  brainSettingsAccess,
  offersBrainDeletion,
  offersBrainTransfer,
} from '@/lib/data/settings-access';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { brainReadOptions } from '@/lib/data/settings-reads';
import {
  cloudBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { BrainGeneralSection } from './BrainGeneralSection';

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: WORKSPACE_ID,
  name: 'Docs',
  alias: 'docs',
  role: 'owner',
};
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: WORKSPACE_ID,
  brainId: DOCS.brainId,
  brainPath: DOCS_PATH,
};

function ShellBrainNames() {
  const brains = useQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).brains(WORKSPACE_ID));
  useQuery(shellQueries(SETTINGS_API_ACCOUNT.userId).workspaces());
  return (
    <ul aria-label="Shell projects">
      {brains.data?.items.map((brain) => (
        <li key={brain.id}>{brain.name}</li>
      ))}
    </ul>
  );
}

function shellBrainNames(): string[] {
  const list = document.querySelector('ul[aria-label="Shell projects"]');
  if (list === null) throw new Error('the shell project list is not mounted');
  return [...list.querySelectorAll('li')].map((item) => item.textContent ?? '');
}

const LEE = { userId: 'user_lee', name: 'Lee', email: 'lee@example.com' };
const OLA = { userId: 'user_ola', name: 'Ola', email: 'ola@example.com' };
const RAE = { userId: 'user_rae', name: 'Rae', email: 'rae@example.com' };
const TEAM = [LEE, OLA, RAE].map((person) => ({
  ...person,
  role: 'member',
  status: 'active' as const,
  removedAt: null,
}));

const GLOBEX = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  role: 'owner',
} as const;

function mountDangerZone({
  docs = DOCS,
  deleted = () => undefined,
  elsewhere = [],
}: {
  readonly docs?: SettingsApiBrainSeed;
  readonly deleted?: () => void;
  readonly elsewhere?: readonly (typeof GLOBEX)[];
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
            deleted={deleted}
            moved={() => undefined}
            workspaceName="Acme"
            workspaceAlias="acme"
            peopleLink={null}
            unavailable={({ retry }) => (
              <div role="alert">
                unavailable
                <Button onClick={retry}>Retry</Button>
              </div>
            )}
          />
          <ShellBrainNames />
        </>
      ),
    {
      brainPath: DOCS_PATH,
      workspaces: [
        { workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner', members: TEAM },
        ...elsewhere,
      ],
      brains: [docs],
    },
  );
}

function deletions(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'brains.delete')
    .map((request) => request.params);
}

function isDisabled(element: HTMLElement): boolean {
  return (
    (element instanceof HTMLButtonElement && element.disabled) ||
    element.getAttribute('aria-disabled') === 'true'
  );
}

function toastType(text: HTMLElement): string | null {
  return text.closest('[data-slot="notice-card"]')?.getAttribute('data-type') ?? null;
}

async function openDialog(h: ReturnType<typeof mountDangerZone>) {
  await h.user.click(await screen.findByRole('button', { name: 'Delete brain' }));
  return screen.findByRole('alertdialog', { name: 'Delete Docs?' });
}

async function submitName(h: ReturnType<typeof mountDangerZone>, dialog: HTMLElement) {
  await h.user.type(
    within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
    'Docs{Enter}',
  );
}

describe('Brain Danger zone in General', () => {
  test("an owner deletes the brain after typing its exact name: the toast names it, the shell's list drops it and the host leaves", async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    expect(await screen.findByText('Delete brain')).toBeTruthy();
    await vi.waitFor(() => expect(shellBrainNames()).toEqual(['Docs']));
    const dialog = await openDialog(h);
    expect(dialog.textContent).toContain(
      'Everyone loses access, and its published pages come down. People who sync it to a folder keep their files.',
    );
    expect(within(dialog).getByRole('button', { name: 'Copy brain name' })).toBeTruthy();
    const confirmField = within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' });
    await vi.waitFor(() => expect(document.activeElement).toBe(confirmField));
    const confirm = within(dialog).getByRole('button', { name: 'Delete brain' });
    expect(isDisabled(confirm)).toBe(true);
    await h.user.type(confirmField, 'docs');
    expect(isDisabled(confirm)).toBe(true);
    await h.user.clear(confirmField);
    await h.user.type(confirmField, 'Docs');
    expect(isDisabled(confirm)).toBe(false);

    await h.user.click(confirm);
    await h.settled();

    expect(deletions(h.fake)).toEqual([
      { brainId: DOCS.brainId, expectedWorkspaceId: WORKSPACE_ID },
    ]);
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(await screen.findByRole('heading', { name: 'Docs deleted' })).toBeTruthy();
    await vi.waitFor(() => expect(shellBrainNames()).toEqual([]));
  });

  test.for([
    ['an editor', 'editor'],
    ['a viewer', 'viewer'],
  ] as const)('%s is not offered the Danger zone', async ([, role]) => {
    mountDangerZone({ docs: { ...DOCS, role } });
    expect(await screen.findByRole('button', { name: 'Copy MCP address' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Danger zone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Transfer to another workspace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete brain' })).toBeNull();
  });

  test('deletion still targets the confirmed workspace after a membership change', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    const state = h.fake.brains.get(DOCS.brainId);
    if (state === undefined) throw new Error('Docs is missing from the fake');
    state.roleRevisions.set(SETTINGS_API_ACCOUNT.userId, 2);

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(deletions(h.fake)).toEqual([
      { brainId: DOCS.brainId, expectedWorkspaceId: WORKSPACE_ID },
    ]);
  });

  test('a brain moved to another workspace during confirmation is not deleted', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted, elsewhere: [GLOBEX] });
    const dialog = await openDialog(h);
    const state = h.fake.brains.get(DOCS.brainId);
    if (state === undefined) throw new Error('Docs is missing from the fake');
    state.brain = { ...state.brain, workspaceId: GLOBEX.workspaceId };

    await submitName(h, dialog);
    await h.settled();

    expect(deletions(h.fake)).toEqual([
      { brainId: DOCS.brainId, expectedWorkspaceId: WORKSPACE_ID },
    ]);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This brain changed or moved. Review it in its current workspace before deleting it.',
    );
    expect(isDisabled(within(dialog).getByRole('button', { name: 'Delete brain' }))).toBe(true);
    expect(h.fake.brains.get(DOCS.brainId)?.brain.workspaceId).toBe(GLOBEX.workspaceId);
    expect(deleted).not.toHaveBeenCalled();
  });

  test('a refused delete keeps the dialog open with the reason', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { status: 403 });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "This brain wasn't deleted. Only brain owners can delete a brain. If your role on this brain changed, ask a brain owner to delete it or change your role. If this workspace is read-only, a workspace owner needs to subscribe in Billing.",
    );
    expect(deleted).not.toHaveBeenCalled();
  });

  test('a delete blocked by a refused access update says the brain needs a fix, not a retry', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', {
      status: 409,
      data: {
        reason: 'brain_access_blocked',
        brainId: DOCS.brainId,
        retryable: false,
      },
    });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "This brain wasn't deleted because of an access problem on our side. Contact support so we can fix it.",
    );
    expect(deleted).not.toHaveBeenCalled();
  });

  test('a delete refused because the reader is no longer an owner removes the lifecycle actions from General', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.setBrainRole(DOCS.brainId, 'editor');

    await submitName(h, dialog);

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Edit name' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Danger zone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Transfer to another workspace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete brain' })).toBeNull();
    expect(deleted).not.toHaveBeenCalled();
  });

  test('a delete answered not found leaves the brain, saying it is no longer available rather than refused', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { status: 404 });

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(await screen.findByText('This brain is no longer available.')).toBeTruthy();
    expect(screen.queryByText(/This brain wasn't deleted/)).toBeNull();
  });

  test.for([
    ['the session ended', { status: 401 }],
    [
      'the tab now belongs to another account',
      { status: 409, data: { reason: 'principal_mismatch' } },
    ],
  ] as const)(
    'a delete refused because %s is sent once, offers no retry and does not say the brain is changing',
    async ([, failure]) => {
      const deleted = vi.fn();
      const h = mountDangerZone({ deleted });
      const dialog = await openDialog(h);
      h.fake.failNext('brains.delete', failure);

      await submitName(h, dialog);
      await vi.waitFor(() => expect(deletions(h.fake)).toHaveLength(1));
      await h.settled();

      const confirm = within(dialog).getByRole('button', { name: 'Delete brain' });
      await vi.waitFor(() => expect(isDisabled(confirm)).toBe(false));
      expect(within(dialog).queryByRole('alert')).toBeNull();
      expect(deletions(h.fake)).toHaveLength(1);
      expect(deleted).not.toHaveBeenCalled();
    },
  );

  test('while the delete is in flight the dialog shows it is deleting and Escape does not close it', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    const answer = h.fake.hold('brains.delete');

    await submitName(h, dialog);
    await answer.reached;
    await h.user.keyboard('{Escape}');

    expect(screen.getByRole('alertdialog', { name: 'Delete Docs?' })).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Deleting' })).toBeTruthy();
    expect(dialog.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
    const deleting = within(dialog).getByText('Deleting', { selector: '[role="status"]' });
    expect(deleting.closest('[aria-busy="true"]')).toBeNull();
    answer.release();
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
  });

  test('a delete that lands but goes unanswered is confirmed by the brain being gone', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { answer: 'none', applied: true });

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(await screen.findByRole('heading', { name: 'Docs deleted' })).toBeTruthy();
  });

  test('a delete that goes unanswered while the brain cannot be read says the outcome is unknown', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { answer: 'none', applied: true });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "We couldn't confirm whether this brain was deleted. Refresh the page or reopen the app to check before trying again.",
    );
    expect(deleted).not.toHaveBeenCalled();
  });

  test('offline, a delete is still sent once and its failure leaves the dialog free to close', async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    onlineManager.setOnline(false);
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { answer: 'none', applied: false });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Something went wrong, and this brain wasn't deleted. Try again.",
    );
    expect(isDisabled(within(dialog).getByRole('button', { name: 'Cancel' }))).toBe(false);
    expect(deletions(h.fake)).toHaveLength(1);
    expect(deleted).not.toHaveBeenCalled();
  });

  test('a delete that goes unanswered and did not land says it was not deleted', async () => {
    const deleted = vi.fn();
    const h = mountDangerZone({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { answer: 'none', applied: false });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Something went wrong, and this brain wasn't deleted. Try again.",
    );
    expect(deleted).not.toHaveBeenCalled();
    expect(h.fake.brains.has(DOCS.brainId)).toBe(true);
  });
});

describe('Deleting a folder-synced brain from the desktop app', () => {
  const SYNCED_DOCS: SettingsApiBrainSeed = { ...DOCS, brainId: BRAIN_ID };
  const SYNCED_SCOPE: SettingsLayerScope<'project'> = { ...SCOPE, brainId: BRAIN_ID };
  const REFUSED =
    "This brain wasn't deleted. Only brain owners can delete a brain. If your role on this brain changed, ask a brain owner to delete it or change your role. If this workspace is read-only, a workspace owner needs to subscribe in Billing.";
  const TURNED_BACK_ON =
    'Folder sync was turned back on, and your folder is still on this computer.';
  const LEFT_OFF =
    "Your folder is still on this computer, but folder sync is off because we couldn't turn it back on. You can turn it on again in the brain's Folder sync settings.";
  const MAY_BE_BEHIND =
    "This folder may not be up to date with the cloud brain. Changes made in the cloud that haven't reached it won't be in your copy.";
  const UNREADABLE =
    "OpenKnowledge couldn't check folder sync for this brain, so it can't be deleted right now. Restart OpenKnowledge and try again.";
  const TRASH_UNCONFIRMED =
    "OpenKnowledge couldn't confirm whether your folder moved to the Trash. Check its location and the Trash.";
  const RESTART =
    'To open it as a local brain, restart OpenKnowledge and then use File > Open folder…';

  afterEach(() => {
    vi.unstubAllGlobals();
    _resetCloudFolderState();
    _resetAppliedWindowView();
  });

  function mountOnDesktop({
    deleted = () => undefined,
    folder = folderState(),
    readFolder = async () => folder,
    released = { ok: true, folder: FOLDER },
    turnedBackOn,
    trashed = { ok: true },
  }: {
    readonly deleted?: () => void;
    readonly folder?: CloudFolderState | null;
    readonly readFolder?: () => Promise<CloudFolderState | null>;
    readonly released?: CloudConvertReleaseResult;
    readonly turnedBackOn?: CloudFolderBindResult;
    readonly trashed?: CloudFolderRemoveResult | Error;
  } = {}) {
    const steps: string[] = [];
    const folderListeners = new Set<(event: CloudFolderStateEvent) => void>();
    const step = (name: string) => steps.push(`${name} after ${deletions(h.fake).length}`);
    const unbindFolder = vi.fn(
      async (_input: { projectUrl: string }): Promise<CloudFolderUnbindResult> => {
        step('sync off');
        return { ok: true };
      },
    );
    const bindFolder = vi.fn(
      async (input: { projectUrl: string; folder?: string }): Promise<CloudFolderBindResult> => {
        step('sync on');
        return turnedBackOn ?? { ok: true, folder: input.folder ?? FOLDER };
      },
    );
    const removeFolder = vi.fn(
      async (_input: {
        projectUrl: string;
        confirmedFolder: string;
      }): Promise<CloudFolderRemoveResult> => {
        step('trash');
        if (trashed instanceof Error) throw trashed;
        return trashed;
      },
    );
    const convertRelease = vi.fn(async (_input: { projectUrl: string }) => {
      step('release');
      return released;
    });
    vi.stubGlobal('okDesktop', {
      platform: 'darwin',
      windowKind: 'main',
      config: { cloudServer: location.origin },
      cloud: {
        getFolderState: readFolder,
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          folderListeners.add(listener);
          return () => {
            folderListeners.delete(listener);
          };
        },
        unbindFolder,
        bindFolder,
        removeFolder,
        convertRelease,
      },
    });
    const h = mountSettingsSection(
      ({ host, brainPath }) =>
        brainPath === null ? null : (
          <BrainGeneralSection
            host={host}
            scope={SYNCED_SCOPE}
            location={SYNCED_DOCS.name}
            open={() => undefined}
            deleted={deleted}
            moved={() => undefined}
            workspaceName="Acme"
            workspaceAlias="acme"
            peopleLink={null}
            unavailable={() => <div role="alert">unavailable</div>}
          />
        ),
      {
        brainPath: DOCS_PATH,
        workspaces: [
          { workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner', members: TEAM },
        ],
        brains: [SYNCED_DOCS],
        brain: cloudBrainIdentity(BRAIN_ID),
      },
    );
    showCloudBrain();
    const publishFolder = (state: CloudFolderState | null) =>
      act(() => {
        for (const listener of folderListeners) listener({ projectUrl: BRAIN_URL, state });
      });
    return {
      h,
      bridge: { unbindFolder, bindFolder, removeFolder, convertRelease },
      steps,
      publishFolder,
    };
  }

  async function clearKeepCopy(h: ReturnType<typeof mountDangerZone>, dialog: HTMLElement) {
    await h.user.click(
      await within(dialog).findByRole('checkbox', { name: 'Keep a copy on this computer' }),
    );
  }

  test('a kept copy turns folder sync off before the brain is deleted, then frees the folder it moved from', async () => {
    const deleted = vi.fn();
    const { h, bridge, steps } = mountOnDesktop({ deleted });
    const dialog = await openDialog(h);
    const keep = await within(dialog).findByRole('checkbox', {
      name: 'Keep a copy on this computer',
    });
    expect(keep.getAttribute('aria-checked')).toBe('true');
    expect(dialog.textContent).toContain(FOLDER);
    expect(dialog.textContent).toContain(
      'Folder sync turns off, and this folder is kept on this computer as an ordinary folder. You can open it as a local brain later.',
    );
    expect(within(dialog).queryByRole('checkbox', { name: 'Delete anyway' })).toBeNull();

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(steps).toEqual(['sync off after 0', 'release after 1']);
    expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
    expect(bridge.convertRelease.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
    expect(deletions(h.fake)).toEqual([{ brainId: BRAIN_ID, expectedWorkspaceId: WORKSPACE_ID }]);
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was kept on this computer.',
      }),
    ).toBeTruthy();
  });

  test('clearing Keep a copy turns folder sync off, deletes the brain, frees the folder, and only then moves it to the Trash', async () => {
    const deleted = vi.fn();
    const { h, bridge, steps } = mountOnDesktop({ deleted, released: { ok: true, folder: null } });
    const dialog = await openDialog(h);
    await clearKeepCopy(h, dialog);
    expect(dialog.textContent).toContain(
      'Deleting this brain also moves this folder to the Trash.',
    );

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(steps).toEqual(['sync off after 0', 'release after 1', 'trash after 1']);
    expect(bridge.removeFolder.mock.calls).toEqual([
      [{ projectUrl: BRAIN_URL, confirmedFolder: FOLDER }],
    ]);
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was moved to the Trash.',
      }),
    ).toBeTruthy();
  });

  test.for([
    [
      'refused, so it stays on this computer',
      { ok: false, reason: 'trash-refused', message: 'The folder could not be moved.' },
      "Docs deleted. Your folder couldn't be moved to the Trash, so it's still on this computer.",
    ],
    [
      'not answered by the app, so its location is unconfirmed',
      { ok: false, reason: 'error', message: 'The app did not answer the folder removal request.' },
      `Docs deleted. ${TRASH_UNCONFIRMED}`,
    ],
    [
      'not found at its path, so its location is unconfirmed',
      {
        ok: false,
        reason: 'folder-missing',
        message: 'The recorded folder could not be identified.',
      },
      `Docs deleted. ${TRASH_UNCONFIRMED}`,
    ],
    [
      'lost with the request, so its location is unconfirmed',
      new Error('The window closed before the folder removal answered.'),
      `Docs deleted. ${TRASH_UNCONFIRMED}`,
    ],
  ] as const)(
    'a folder whose move to the Trash after the brain is deleted was %s is reported as a warning',
    async ([, trashed, message]) => {
      const deleted = vi.fn();
      const { h } = mountOnDesktop({ deleted, released: { ok: true, folder: null }, trashed });
      const dialog = await openDialog(h);
      await clearKeepCopy(h, dialog);

      await submitName(h, dialog);

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
      expect(toastType(await screen.findByRole('heading', { name: message }))).toBe('warning');
    },
  );

  test('a folder that cannot move to the Trash while freeing it waits for a restart says how to open it', async () => {
    const deleted = vi.fn();
    const { h } = mountOnDesktop({
      deleted,
      released: { ok: false, reason: 'unavailable', message: 'locator is read-only' },
      trashed: { ok: false, reason: 'trash-refused', message: 'The folder could not be moved.' },
    });
    const dialog = await openDialog(h);
    await clearKeepCopy(h, dialog);

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole('heading', {
        name: `Docs deleted. Your folder couldn't be moved to the Trash, so it's still on this computer. ${RESTART}`,
      }),
    ).toBeTruthy();
  });

  test('a folder moved to the Trash is still reported as trashed when freeing the moved folder fails', async () => {
    const deleted = vi.fn();
    const { h } = mountOnDesktop({
      deleted,
      released: { ok: false, reason: 'unavailable', message: 'locator is read-only' },
    });
    const dialog = await openDialog(h);
    await clearKeepCopy(h, dialog);

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was moved to the Trash.',
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/kept on this computer/)).toBeNull();
  });

  test.for([
    [
      'because edits cannot be saved',
      {
        ok: false,
        reason: 'stop-refused',
        message: 'Cloud sync cannot stop while recovery storage is unavailable.',
      },
      "We couldn't turn off folder sync because OpenKnowledge can't save some edits, so this brain wasn't deleted. Keep OpenKnowledge open and try again when it can save files on this device.",
    ],
    [
      'for an unclassified reason',
      { ok: false, reason: 'error', message: 'The background host stopped.' },
      "We couldn't turn off folder sync, so this brain wasn't deleted. Try again.",
    ],
  ] as const)(
    'when folder sync cannot turn off %s, the brain is not deleted and the dialog says why',
    async ([, refusal, message]) => {
      const deleted = vi.fn();
      const { h, bridge } = mountOnDesktop({ deleted });
      bridge.unbindFolder.mockResolvedValueOnce(refusal);
      const dialog = await openDialog(h);

      await submitName(h, dialog);

      expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
      expect(deletions(h.fake)).toEqual([]);
      expect(deleted).not.toHaveBeenCalled();
    },
  );

  test.for([
    ['kept', false],
    ['cleared', true],
  ] as const)(
    'with Keep a copy %s, a delete that fails after folder sync turned off turns it back on for the same folder, and a retry turns it off again',
    async ([, clear]) => {
      const deleted = vi.fn();
      const { h, bridge, steps } = mountOnDesktop({ deleted });
      const dialog = await openDialog(h);
      if (clear) await clearKeepCopy(h, dialog);
      h.fake.failNext('brains.delete', { status: 403 });

      await submitName(h, dialog);

      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        `${REFUSED} ${TURNED_BACK_ON}`,
      );
      expect(steps).toEqual(['sync off after 0', 'sync on after 1']);
      expect(bridge.bindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, folder: FOLDER }]]);
      const keep = within(dialog).getByRole('checkbox', { name: 'Keep a copy on this computer' });
      expect(keep.getAttribute('aria-checked')).toBe(clear ? 'false' : 'true');
      expect(keep.hasAttribute('data-disabled')).toBe(false);
      expect(deleted).not.toHaveBeenCalled();

      await h.user.click(within(dialog).getByRole('button', { name: 'Delete brain' }));

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
      expect(steps).toEqual([
        'sync off after 0',
        'sync on after 1',
        'sync off after 1',
        'release after 2',
        ...(clear ? ['trash after 2'] : []),
      ]);
    },
  );

  test.for([
    ['refused', 'answered'],
    ['lost', 'rejected'],
  ] as const)(
    'when turning folder sync back on after a failed delete is %s, the dialog says it is off and a retry turns it off again before deleting',
    async ([, answer]) => {
      const deleted = vi.fn();
      const { h, bridge, steps } = mountOnDesktop({
        deleted,
        turnedBackOn: { ok: false, reason: 'error', message: 'The folder could not be checked.' },
      });
      if (answer === 'rejected')
        bridge.bindFolder.mockImplementationOnce(async () => {
          steps.push(`sync on after ${deletions(h.fake).length}`);
          throw new Error('The window closed before folder sync answered.');
        });
      const dialog = await openDialog(h);
      h.fake.failNext('brains.delete', { status: 500 });

      await submitName(h, dialog);

      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        `Something went wrong, and this brain wasn't deleted. Try again. ${LEFT_OFF}`,
      );
      expect(dialog.textContent).toContain(FOLDER);

      await h.user.click(within(dialog).getByRole('button', { name: 'Delete brain' }));

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
      expect(steps).toEqual([
        'sync off after 0',
        'sync on after 1',
        'sync off after 1',
        'release after 2',
      ]);
    },
  );

  test('after a failed delete, a folder that is linked again but could not start syncing is reported as neither on nor off', async () => {
    const { h } = mountOnDesktop({
      turnedBackOn: { ok: false, reason: 'not-started', folder: FOLDER, message: 'spawn EAGAIN' },
    });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { status: 403 });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      `${REFUSED} This folder is linked, but folder sync couldn't start.`,
    );
  });

  test('when the app cannot confirm whether the brain was deleted and folder sync stays off, the dialog says so without sending you to its settings', async () => {
    const deleted = vi.fn();
    const { h, steps } = mountOnDesktop({
      deleted,
      turnedBackOn: { ok: false, reason: 'error', message: 'The brain could not be reached.' },
    });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { answer: 'none', applied: true });
    h.fake.failNext('brains.get', { answer: 'none', applied: false });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "We couldn't confirm whether this brain was deleted. Refresh the page or reopen the app to check before trying again. Folder sync is now off, and your folder is still on this computer.",
    );
    expect(steps).toEqual(['sync off after 0', 'sync on after 1']);
    expect(deleted).not.toHaveBeenCalled();
  });

  test('the folder being deleted stays shown when folder sync reports it is off before the turn-off answers', async () => {
    const deleted = vi.fn();
    const { h, bridge, steps, publishFolder } = mountOnDesktop({ deleted });
    const turnedOff = Promise.withResolvers<CloudFolderUnbindResult>();
    bridge.unbindFolder.mockImplementationOnce(() => {
      steps.push('sync off after 0');
      return turnedOff.promise;
    });
    const dialog = await openDialog(h);
    await clearKeepCopy(h, dialog);

    await submitName(h, dialog);
    await vi.waitFor(() => expect(bridge.unbindFolder).toHaveBeenCalledOnce());
    await publishFolder(null);

    expect(dialog.textContent).toContain(FOLDER);
    expect(
      within(dialog)
        .getByRole('checkbox', { name: 'Keep a copy on this computer' })
        .getAttribute('aria-checked'),
    ).toBe('false');

    turnedOff.resolve({ ok: true });
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(steps).toEqual(['sync off after 0', 'release after 1', 'trash after 1']);
    expect(bridge.removeFolder.mock.calls).toEqual([
      [{ projectUrl: BRAIN_URL, confirmedFolder: FOLDER }],
    ]);
  });

  test('a delete refused because the session ended, after folder sync turned off, turns folder sync back on and says so', async () => {
    const deleted = vi.fn();
    const { h } = mountOnDesktop({ deleted });
    const dialog = await openDialog(h);
    h.fake.failNext('brains.delete', { status: 401 });

    await submitName(h, dialog);

    expect((await within(dialog).findByRole('alert')).textContent).toBe(TURNED_BACK_ON);
    expect(deleted).not.toHaveBeenCalled();
  });

  test('when the moved folder cannot be freed yet, the toast says to restart OpenKnowledge and open the folder', async () => {
    const deleted = vi.fn();
    const { h } = mountOnDesktop({
      deleted,
      released: { ok: false, reason: 'unavailable', message: 'locator is read-only' },
    });
    const dialog = await openDialog(h);

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was kept on this computer. To open it as a local brain, restart OpenKnowledge and then use File > Open folder…',
      }),
    ).toBeTruthy();
  });

  test('when freeing the moved folder fails before it is recorded, the toast promises nothing about a restart', async () => {
    const deleted = vi.fn();
    const { h, bridge } = mountOnDesktop({ deleted });
    bridge.convertRelease.mockRejectedValueOnce(new Error('This window does not show that brain.'));
    const dialog = await openDialog(h);

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was kept on this computer.',
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/restart OpenKnowledge/)).toBeNull();
  });

  test('when folder sync cannot be checked, Delete stays unavailable and names the reason in the dialog, not in a toast', async () => {
    const { h, bridge } = mountOnDesktop({
      readFolder: async () => {
        throw new Error('the folder state could not be read');
      },
    });
    const dialog = await openDialog(h);

    const reason = await within(dialog).findByText(UNREADABLE);
    await submitName(h, dialog);
    await h.settled();

    const confirm = within(dialog).getByRole('button', { name: 'Delete brain' });
    expect(isDisabled(confirm)).toBe(true);
    expect(confirm.getAttribute('aria-describedby')).toBe(reason.id);
    await h.user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    await h.user.tab();
    expect(document.activeElement).toBe(confirm);
    await h.user.keyboard('{Enter}');
    await h.settled();
    expect(screen.getAllByText(UNREADABLE)).toEqual([reason]);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(bridge.unbindFolder).not.toHaveBeenCalled();
    expect(deletions(h.fake)).toEqual([]);
  });

  test.for([
    [
      'moved to the Trash',
      { ok: true },
      'This brain is no longer available. Your folder was moved to the Trash.',
    ],
    [
      'kept because it could not move',
      { ok: false, reason: 'trash-refused', message: 'The folder could not be moved.' },
      "This brain is no longer available. Your folder couldn't be moved to the Trash, so it's still on this computer.",
    ],
    [
      'unconfirmed because the app did not answer',
      { ok: false, reason: 'error', message: 'The app did not answer the folder removal request.' },
      `This brain is no longer available. ${TRASH_UNCONFIRMED}`,
    ],
  ] as const)(
    'a brain already gone once folder sync turned off finishes like a delete, with the cleared folder %s',
    async ([, trashed, message]) => {
      const deleted = vi.fn();
      const { h, steps } = mountOnDesktop({
        deleted,
        released: { ok: true, folder: null },
        trashed,
      });
      const dialog = await openDialog(h);
      await clearKeepCopy(h, dialog);
      h.fake.failNext('brains.delete', { status: 404 });

      await submitName(h, dialog);

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
      expect(steps).toEqual(['sync off after 0', 'release after 1', 'trash after 1']);
      expect(await screen.findByText(message)).toBeTruthy();
    },
  );

  test.for([
    [
      'was freed',
      { ok: true, folder: FOLDER },
      'This brain is no longer available. Your folder was kept on this computer.',
    ],
    [
      'waits for a restart',
      { ok: false, reason: 'unavailable', message: 'locator is read-only' },
      `This brain is no longer available. Your folder was kept on this computer. ${RESTART}`,
    ],
    ['was never recorded', { ok: true, folder: null }, 'This brain is no longer available.'],
  ] as const)(
    'a brain already gone whose folder sync was already off reports the folder it moved from like a delete does when that folder %s',
    async ([, released, message]) => {
      const deleted = vi.fn();
      const { h, steps } = mountOnDesktop({ deleted, folder: null, released });
      const dialog = await openDialog(h);
      h.fake.failNext('brains.delete', { status: 404 });

      await submitName(h, dialog);

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
      expect(steps).toEqual(['release after 1']);
      expect(toastType(await screen.findByRole('heading', { name: message }))).toBe('info');
    },
  );

  test('Escape does not close the dialog while folder sync is turning off', async () => {
    const deleted = vi.fn();
    const { h, bridge } = mountOnDesktop({ deleted });
    const turnedOff = Promise.withResolvers<CloudFolderUnbindResult>();
    bridge.unbindFolder.mockImplementationOnce(() => turnedOff.promise);
    const dialog = await openDialog(h);

    await submitName(h, dialog);
    await vi.waitFor(() => expect(bridge.unbindFolder).toHaveBeenCalledOnce());
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog', { name: 'Delete Docs?' })).toBe(dialog);

    turnedOff.resolve({ ok: true });
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(deletions(h.fake)).toEqual([{ brainId: BRAIN_ID, expectedWorkspaceId: WORKSPACE_ID }]);
  });

  test('a brain whose folder sync is already off offers no folder choice and still frees a folder it moved from', async () => {
    const deleted = vi.fn();
    const { h, bridge, steps } = mountOnDesktop({ deleted, folder: null });
    const dialog = await openDialog(h);
    expect(within(dialog).queryByRole('checkbox')).toBeNull();

    await submitName(h, dialog);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(steps).toEqual(['release after 1']);
    expect(bridge.convertRelease.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
    expect(
      await screen.findByRole('heading', {
        name: 'Docs deleted. Your folder was kept on this computer.',
      }),
    ).toBeTruthy();
  });

  test.for([
    ['paused', { phase: 'paused', pauseReason: 'signed-out' }],
    ['still sending changes', { phase: 'syncing', pending: 3 }],
    ['holding a file it cannot sync', { phase: 'repairing', stuck: [stuckDoc()] }],
    ['failing', { phase: 'error', lastError: 'The disk is full.' }],
    ['offline', { phase: 'offline', reachable: false }],
  ] as const)(
    'a kept folder that is %s warns that it may not be up to date and needs Delete anyway first',
    async ([, behind]) => {
      const deleted = vi.fn();
      const { h } = mountOnDesktop({ deleted, folder: folderState(behind) });
      const dialog = await openDialog(h);

      const warning = (await within(dialog).findByText(MAY_BE_BEHIND)).closest('[role="status"]');
      if (warning === null) throw new Error('the warning is not in a status region');
      const anyway = within(dialog).getByRole('checkbox', { name: 'Delete anyway' });
      expect(anyway.getAttribute('aria-checked')).toBe('false');
      expect(anyway.getAttribute('aria-describedby')).toBe(warning.id);
      await h.user.type(
        within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
        'Docs',
      );
      const confirm = within(dialog).getByRole('button', { name: 'Delete brain' });
      expect(isDisabled(confirm)).toBe(true);
      expect(confirm.getAttribute('aria-describedby')).toBe(warning.id);

      await h.user.click(anyway);
      expect(isDisabled(confirm)).toBe(false);
      await h.user.click(confirm);

      await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    },
  );

  test('a folder that may not be up to date needs no extra confirmation once Keep a copy is cleared', async () => {
    const { h } = mountOnDesktop({ folder: folderState({ phase: 'syncing', pending: 3 }) });
    const dialog = await openDialog(h);
    expect(await within(dialog).findByText(MAY_BE_BEHIND)).toBeTruthy();

    await clearKeepCopy(h, dialog);
    await h.user.type(
      within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
      'Docs',
    );

    expect(within(dialog).queryByText(MAY_BE_BEHIND)).toBeNull();
    expect(within(dialog).queryByRole('checkbox', { name: 'Delete anyway' })).toBeNull();
    expect(isDisabled(within(dialog).getByRole('button', { name: 'Delete brain' }))).toBe(false);
  });

  test('a warning that appears while the dialog is open is announced and stays, with its confirmation, as folder sync catches up', async () => {
    const deleted = vi.fn();
    const { h, publishFolder } = mountOnDesktop({ deleted });
    const dialog = await openDialog(h);
    await within(dialog).findByRole('checkbox', { name: 'Keep a copy on this computer' });
    expect(within(dialog).queryByText(MAY_BE_BEHIND)).toBeNull();
    const regionsBefore = within(dialog).getAllByRole('status');

    await publishFolder(folderState({ phase: 'syncing', pending: 2 }));

    const warning = await within(dialog).findByText(MAY_BE_BEHIND);
    expect(regionsBefore).toContain(warning.closest('[role="status"]'));
    const anyway = within(dialog).getByRole('checkbox', { name: 'Delete anyway' });
    expect(anyway.closest('[role="status"]')).toBeNull();
    await h.user.click(anyway);
    expect(document.activeElement).toBe(anyway);

    await publishFolder(folderState());

    expect(within(dialog).getByText(MAY_BE_BEHIND)).toBe(warning);
    expect(within(dialog).getByRole('checkbox', { name: 'Delete anyway' })).toBe(anyway);
    expect(anyway.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(anyway);

    await h.user.type(
      within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
      'Docs{Enter}',
    );
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
  });

  test('a warning shown before folder sync turns off elsewhere stops holding Delete back once the folder leaves the dialog', async () => {
    const deleted = vi.fn();
    const { h, steps, publishFolder } = mountOnDesktop({ deleted });
    const dialog = await openDialog(h);
    await within(dialog).findByRole('checkbox', { name: 'Keep a copy on this computer' });
    await publishFolder(folderState({ phase: 'syncing', pending: 2 }));
    expect(await within(dialog).findByText(MAY_BE_BEHIND)).toBeTruthy();

    await publishFolder(null);
    await h.user.type(
      within(dialog).getByRole('textbox', { name: 'Type Docs to confirm.' }),
      'Docs',
    );

    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    const confirm = within(dialog).getByRole('button', { name: 'Delete brain' });
    expect(isDisabled(confirm)).toBe(false);
    expect(confirm.getAttribute('aria-describedby')).toBeNull();
    await h.user.click(confirm);

    await vi.waitFor(() => expect(deleted).toHaveBeenCalledOnce());
    expect(steps).toEqual(['release after 1']);
  });
});

test.each(['owner', 'editor', 'viewer'] as const)(
  'a brain %s sees Transfer and Delete brain exactly when their access predicates say so',
  async (role) => {
    const h = mountDangerZone({ docs: { ...DOCS, role }, elsewhere: [GLOBEX] });
    const read = brainReadOptions(h.host, SCOPE).queryKey;
    await screen.findByRole('button', { name: 'Copy MCP address' });
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));

    const access = brainSettingsAccess(h.queries.getQueryData(read));
    if (access.status !== 'known') throw new Error('The brain access is not known.');
    expect(offersBrainDeletion(access)).toBe(role === 'owner');
    expect(offersBrainTransfer(access)).toBe(role === 'owner');
    expect(screen.queryByRole('button', { name: 'Delete brain' }) !== null).toBe(
      offersBrainDeletion(access),
    );
    expect(screen.queryByRole('button', { name: 'Transfer to another workspace' }) !== null).toBe(
      offersBrainTransfer(access),
    );
  },
);
