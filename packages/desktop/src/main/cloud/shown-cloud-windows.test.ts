import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { BrainIdentity, BrainRef } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, it, vi } from 'vitest';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import type { CloudDispatchRequest, CloudDispatchResult } from '../../shared/ipc-channels.ts';
import type { AppWindowId } from '../app-windows/registry.ts';
import { accountIdFor, type SignedInAccount } from '../endpoint-client/account-read.ts';
import {
  ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrainRef,
  workspace,
} from '../landing/references.test-helper.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import type { CloudIpcDeps } from './ipc.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  },
}));

const { registerCloudIpc } = await import('./ipc.ts');

const NOT_THIS_WINDOWS_BRAIN = "Folder sync actions can only access this window's brain.";

function brainUrlOf(brain: BrainIdentity): string {
  if (brain.host !== 'cloud') throw new Error('a Cloud brain was expected');
  return cloudBrainBaseUrl(brain.server, brain.brainId);
}

function shellRig() {
  const states = createShellWindowStates();
  const windows = new Map<
    number,
    { readonly id: AppWindowId; readonly kind: OkDesktopWindowKind }
  >();
  const noteBrains = new Map<AppWindowId, BrainIdentity>();
  const shown = createShownCloudWindows({
    windowByContents: (webContentsId) => windows.get(webContentsId),
    view: (window) => states.window(window)?.view,
    noteBrain: (window) => noteBrains.get(window),
    showing: (brain) => states.showing(brain),
  });
  const suggestedNames: string[] = [];
  const folderActions: string[] = [];
  const account: { current: SignedInAccount } = {
    current: { status: 'signed-in', cloudOrigin: CLOUD_SERVER, accountId: ACCOUNT.accountId },
  };
  const teardown = registerCloudIpc({ cloudWindowSpec: shown.spec }, {
    shownCloudBrain: shown.brain,
    signedInAccountOn: (brainUrl: string) => accountIdFor(account.current, brainUrl),
    folderBindings: {
      remove: async () => {
        folderActions.push('folder-remove');
        return { ok: true };
      },
      turnOff: async () => {
        folderActions.push('unbind-folder');
        return { ok: true };
      },
      onState: () => () => {},
      getState: (brainUrl: string) => ({ projectUrl: brainUrl, folder: '/Users/me/Notes' }),
      suggestFolder: async (_brainUrl: string, brainName: string) => {
        suggestedNames.push(brainName);
        return { ok: false, reason: 'unavailable' };
      },
    },
    account: { isAppWindow: () => true, isLauncher: () => false },
    logger: { warn: () => {} },
  } as unknown as CloudIpcDeps);

  const addWindow = (kind: OkDesktopWindowKind, view?: WindowView) => {
    const n = windows.size + 1;
    const id = n as AppWindowId;
    const webContentsId = 200 + n;
    windows.set(webContentsId, { id, kind });
    if (view !== undefined) states.report(id, { view, toasts: null });
    return { id, webContentsId };
  };

  const dispatch = (webContentsId: number, request: CloudDispatchRequest) => {
    const handler = handlers.get('ok:cloud:dispatch');
    if (handler === undefined) throw new Error('the Cloud dispatch is not registered');
    return Promise.resolve(
      handler(
        {
          sender: { id: webContentsId, mainFrame: { frameTreeNodeId: 1 } },
          senderFrame: { frameTreeNodeId: 1 },
        },
        request,
      ) as Promise<CloudDispatchResult>,
    );
  };

  const folderState = (webContentsId: number, brainUrl: string) =>
    dispatch(webContentsId, { kind: 'get-folder-state', brainUrl });

  return {
    states,
    noteBrains,
    shown,
    addWindow,
    dispatch,
    folderState,
    suggestedNames,
    account,
    folderActions,
    teardown,
  };
}

function brainView(brain: BrainRef, name: string | null = 'Team notes'): WindowView {
  return { kind: 'brain', brain, name };
}

describe('a Cloud request admitted for the brain a shell window shows', () => {
  it.each(['folder-remove', 'unbind-folder'] as const)(
    '%s requires the signed-in account shown by the window',
    async (kind) => {
      const rig = shellRig();
      try {
        const window = rig.addWindow('main', brainView(cloudBrainRef(1)));
        const brainUrl = brainUrlOf(cloudBrain(1));
        const request =
          kind === 'folder-remove'
            ? { kind, brainUrl, confirmedFolder: '/chosen' }
            : { kind, brainUrl };
        expect(await rig.dispatch(window.webContentsId, request)).toEqual({
          kind,
          result: { ok: true },
        });
        expect(rig.folderActions).toEqual([kind]);
        for (const account of [
          { status: 'signed-in', cloudOrigin: CLOUD_SERVER, accountId: 'acct_two' },
          { status: 'signed-out' },
        ] as const) {
          rig.account.current = account;
          expect(await rig.dispatch(window.webContentsId, request)).toMatchObject({
            kind,
            result: { ok: false, reason: 'signed-out' },
          });
          expect(rig.folderActions).toEqual([kind]);
        }
      } finally {
        rig.teardown();
      }
    },
  );

  it('admits a window whose report shows that Cloud brain', async () => {
    const rig = shellRig();
    const window = rig.addWindow('main', brainView(cloudBrainRef(1)));

    await expect(rig.folderState(window.webContentsId, brainUrlOf(cloudBrain(1)))).resolves.toEqual(
      {
        kind: 'get-folder-state',
        result: { projectUrl: brainUrlOf(cloudBrain(1)), folder: '/Users/me/Notes' },
      },
    );
    rig.teardown();
  });

  it('refuses a window that shows another brain, the signed-out view of that brain, Home or nothing', async () => {
    const rig = shellRig();
    const asked = brainUrlOf(cloudBrain(1));
    const refused = [
      rig.addWindow('main', brainView(cloudBrainRef(2))),
      rig.addWindow('main', brainView(localBrainRef(1))),
      rig.addWindow('main', { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) }),
      rig.addWindow('main', { kind: 'home', place: workspace('ws_one') }),
      rig.addWindow('main'),
    ];

    for (const window of refused) {
      await expect(rig.folderState(window.webContentsId, asked)).rejects.toThrow(
        NOT_THIS_WINDOWS_BRAIN,
      );
    }
    rig.teardown();
  });

  it('refuses a web contents that no registered window has', async () => {
    const rig = shellRig();
    rig.addWindow('main', brainView(cloudBrainRef(1)));

    await expect(rig.folderState(999, brainUrlOf(cloudBrain(1)))).rejects.toThrow(
      NOT_THIS_WINDOWS_BRAIN,
    );
    rig.teardown();
  });

  it('admits a note window for the Cloud brain it was opened on, and refuses one on another brain', async () => {
    const rig = shellRig();
    const note = rig.addWindow('note');
    rig.noteBrains.set(note.id, cloudBrain(1));
    const other = rig.addWindow('note');
    rig.noteBrains.set(other.id, cloudBrain(2));

    await expect(
      rig.folderState(note.webContentsId, brainUrlOf(cloudBrain(1))),
    ).resolves.toMatchObject({ kind: 'get-folder-state' });
    await expect(rig.folderState(other.webContentsId, brainUrlOf(cloudBrain(1)))).rejects.toThrow(
      NOT_THIS_WINDOWS_BRAIN,
    );
    rig.teardown();
  });

  it('answers the address, brain id, server and name from the report', () => {
    const rig = shellRig();
    const window = rig.addWindow('main', brainView(cloudBrainRef(1), null));

    expect(rig.shown.spec(window.webContentsId)).toEqual({
      origin: CLOUD_SERVER,
      projectId: cloudBrain(1).brainId,
      projectUrl: brainUrlOf(cloudBrain(1)),
      projectName: '',
    });
    rig.teardown();
  });
});

describe('a folder suggested for the Cloud brain a shell window shows', () => {
  it("is named after the brain's name, and after its id when the window has not reported a name", async () => {
    const rig = shellRig();
    const named = rig.addWindow('main', brainView(cloudBrainRef(1), 'Team notes'));
    const unnamed = rig.addWindow('main', brainView(cloudBrainRef(2), null));

    await rig.dispatch(named.webContentsId, {
      kind: 'suggest-folder',
      brainUrl: brainUrlOf(cloudBrain(1)),
    });
    await rig.dispatch(unnamed.webContentsId, {
      kind: 'suggest-folder',
      brainUrl: brainUrlOf(cloudBrain(2)),
    });

    expect(rig.suggestedNames).toEqual(['Team notes', cloudBrain(2).brainId]);
    rig.teardown();
  });
});

describe('the windows that show a Cloud brain', () => {
  it('answers the windows showing it, most recently focused first, and no others', () => {
    const rig = shellRig();
    const first = rig.addWindow('main', brainView(cloudBrainRef(1)));
    const second = rig.addWindow('main', brainView(cloudBrainRef(1)));
    rig.addWindow('main', brainView(cloudBrainRef(2)));
    rig.states.focused(first.id);
    rig.states.focused(second.id);

    expect(rig.shown.showing(brainUrlOf(cloudBrain(1)))).toEqual([second.id, first.id]);

    rig.states.focused(first.id);
    expect(rig.shown.showing(brainUrlOf(cloudBrain(1)))).toEqual([first.id, second.id]);
    expect(rig.shown.showing('not an address')).toEqual([]);
    rig.teardown();
  });
});
