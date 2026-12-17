import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type BrainIdentity, type BrainRef, brainKey } from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OkDesktopWindowKind } from '../../../shared/bridge-contract.ts';
import type { AppWindowId } from '../../app-windows/registry.ts';
import {
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
} from '../../landing/references.test-helper.ts';
import { translateEnglish } from '../../menu-translator.ts';
import type { AppLink } from '../../url-scheme.ts';
import { createMoveWindows } from './move-windows.ts';

class FakeWindow {
  readonly calls: string[] = [];
  private destroyed = false;
  private readonly closedListeners: Array<() => void> = [];

  constructor(private readonly closesWhenAsked: boolean) {}

  close(): void {
    this.calls.push('close');
    if (this.closesWhenAsked) this.end();
  }

  destroy(): void {
    this.calls.push('destroy');
    this.end();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  once(_event: 'closed', listener: () => void): void {
    this.closedListeners.push(listener);
  }

  private end(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.closedListeners.splice(0)) listener();
  }
}

interface RigWindow {
  readonly id: AppWindowId;
  readonly kind: OkDesktopWindowKind;
  readonly window: FakeWindow;
  readonly webContentsId: number;
}

function moveRig() {
  const windows: RigWindow[] = [];
  const shown = new Map<AppWindowId, { brain: BrainRef; folder: string | null }>();
  const folders = new Map<string, string>();
  const recents: Array<{ brain: BrainIdentity }> = [];
  const landed: WindowTarget[] = [];
  const landedIn: { window: AppWindowId; target: WindowTarget }[] = [];
  const routed: AppLink[] = [];
  const forgotten: BrainIdentity[] = [];
  const addWindow = (
    kind: OkDesktopWindowKind,
    show?: { brain: BrainRef; folder: string | null },
    closesWhenAsked = true,
  ): RigWindow => {
    const n = windows.length + 1;
    const entry: RigWindow = {
      id: n as AppWindowId,
      kind,
      window: new FakeWindow(closesWhenAsked),
      webContentsId: 100 + n,
    };
    windows.push(entry);
    if (show !== undefined) shown.set(entry.id, show);
    return entry;
  };

  const showMessageBox = vi.fn(async () => ({ response: 0 }));
  const { promise: firstWindowShown, resolve: showFirstWindow } = Promise.withResolvers<void>();
  const moves = createMoveWindows({
    translate: () => translateEnglish,
    showMessageBox,
    firstWindowShown: () => firstWindowShown,
    windowByContents: (webContentsId) =>
      windows.find((entry) => entry.webContentsId === webContentsId),
    shownBrainFolder: (id) => shown.get(id) ?? null,
    brainFolder: (brain) => folders.get(brainKey(brain)) ?? null,
    recentBrains: () => recents,
    land: (target) => landed.push(target),
    landIn: (window, target) => landedIn.push({ window, target }),
    routeLink: (link) => routed.push(link),
    forgetBrain: (brain) => forgotten.push(brain),
  });

  return {
    moves,
    showMessageBox,
    showFirstWindow,
    addWindow,
    folders,
    recents,
    landed,
    landedIn,
    routed,
    forgotten,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the windows a move to the Cloud uses', () => {
  it('offers the existing cloud brain after relaunch and only opens it on request', async () => {
    const rig = moveRig();
    const brain = cloudBrain(1);
    const recovered = {
      projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId),
      projectName: 'Field notes',
    };
    rig.showFirstWindow();
    rig.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await rig.moves.showRecoveredBrain(recovered);
    expect(rig.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining(recovered.projectName),
        buttons: ['Open in cloud', 'Close'],
        cancelId: 1,
      }),
    );
    expect(rig.landed).toEqual([]);

    await rig.moves.showRecoveredBrain(recovered);
    expect(rig.landed).toEqual([{ kind: 'brain', brain }]);
  });

  it('waits until a window is on screen before showing the recovery notice', async () => {
    const rig = moveRig();
    const notice = rig.moves.showRecoveredBrain({
      projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, cloudBrain(1).brainId),
      projectName: 'Field notes',
    });
    await Promise.resolve();
    expect(rig.showMessageBox).not.toHaveBeenCalled();
    rig.showFirstWindow();
    await notice;
    expect(rig.showMessageBox).toHaveBeenCalledOnce();
  });

  it('starts from the folder of the local brain a main window shows, and from nothing else', () => {
    const rig = moveRig();
    const local = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    const databaseBrain = rig.addWindow('main', { brain: localBrainRef(2), folder: null });
    const cloud = rig.addWindow('main', { brain: cloudBrainRef(3), folder: '/work/synced' });
    const note = rig.addWindow('note', { brain: localBrainRef(1), folder: '/work/notes' });
    const home = rig.addWindow('main');

    expect(rig.moves.localWindow(local.webContentsId)).toEqual({
      projectPath: '/work/notes',
      brainId: localBrain(1).brainId,
    });
    expect(
      [databaseBrain, cloud, note, home].map((entry) => rig.moves.localWindow(entry.webContentsId)),
    ).toEqual([null, null, null, null]);
    expect(rig.moves.localWindow(999)).toBeNull();
  });

  it('shows the moved Cloud brain in the main window that ran the move, and opens nothing for an address that names no Cloud brain', async () => {
    const rig = moveRig();
    const moving = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    rig.addWindow('main');
    const brain = cloudBrain(4);

    const brainUrl = cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId);
    await expect(rig.moves.openCloudBrain(brainUrl, moving.webContentsId)).resolves.toEqual({
      ok: true,
      projectUrl: brainUrl,
    });
    await expect(rig.moves.openCloudBrain('not an address', moving.webContentsId)).resolves.toEqual(
      {
        ok: false,
        reason: 'invalid-link',
        message: 'That is not a cloud brain link.',
      },
    );

    expect(rig.landedIn).toEqual([{ window: moving.id, target: { kind: 'brain', brain } }]);
    expect(rig.landed).toEqual([]);
    expect(moving.window.calls).toEqual([]);
  });

  it('opens the moved Cloud brain through the landing once the window that ran the move is gone', async () => {
    const rig = moveRig();
    const brain = cloudBrain(4);

    await rig.moves.openCloudBrain(cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId), 999);

    expect(rig.landed).toEqual([{ kind: 'brain', brain }]);
    expect(rig.landedIn).toEqual([]);
  });

  it('closes the window that ran the move and resolves once it has closed', async () => {
    const rig = moveRig();
    const moving = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    const other = rig.addWindow('main', { brain: localBrainRef(2), folder: '/work/other' });

    await rig.moves.closeWindow(moving.webContentsId);

    expect(moving.window.calls).toEqual(['close']);
    expect(moving.window.isDestroyed()).toBe(true);
    expect(other.window.calls).toEqual([]);
    await expect(rig.moves.closeWindow(999)).resolves.toBeUndefined();
  });

  it('destroys a window that does not close when asked, once the grace has passed', async () => {
    vi.useFakeTimers();
    const rig = moveRig();
    const stuck = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' }, false);

    const closing = rig.moves.closeWindow(stuck.webContentsId);
    expect(stuck.window.calls).toEqual(['close']);
    expect(stuck.window.isDestroyed()).toBe(false);

    await vi.runOnlyPendingTimersAsync();
    await closing;

    expect(stuck.window.calls).toEqual(['close', 'destroy']);
    expect(stuck.window.isDestroyed()).toBe(true);
  });

  it('reopens a local brain by its folder, the way a folder link does', async () => {
    const rig = moveRig();

    await rig.moves.openLocalBrain('/work/notes');

    expect(rig.routed).toEqual([{ kind: 'folder', folder: '/work/notes' }]);
    expect(rig.landed).toEqual([]);
  });

  it('recovers the original device brain when the issuing window now shows another brain', async () => {
    const rig = moveRig();
    const origin = rig.addWindow('main', { brain: localBrainRef(2), folder: '/other' });
    const source = localBrain(1);

    await rig.moves.openLocalBrain('/work/notes', {
      windowId: origin.webContentsId,
      brainId: source.brainId,
    });

    expect(rig.landedIn).toEqual([
      { window: origin.id, target: { kind: 'brain', brain: source, reopenAfterMove: true } },
    ]);
  });

  it('uses the original folder link when the issuing window has closed', async () => {
    const rig = moveRig();
    const origin = rig.addWindow('main');
    origin.window.close();

    await rig.moves.openLocalBrain('/work/notes', {
      windowId: origin.webContentsId,
      brainId: localBrain(1).brainId,
    });

    expect(rig.routed).toEqual([{ kind: 'folder', folder: '/work/notes' }]);
    expect(rig.landedIn).toEqual([]);
  });

  it('forgets the recent local brain whose folder moved, and keeps every other recent brain', () => {
    const rig = moveRig();
    const moved = localBrain(1);
    const sameNameElsewhere = localBrain(2);
    const cloud = cloudBrain(1);
    rig.folders.set(brainKey(moved), '/work/notes');
    rig.folders.set(brainKey(sameNameElsewhere), '/archive/notes');
    rig.folders.set(brainKey(cloud), '/work/notes');
    rig.recents.push({ brain: cloud }, { brain: sameNameElsewhere }, { brain: moved });

    rig.moves.forgetLocalRecent('/work/notes');

    expect(rig.forgotten).toEqual([moved]);
  });
});
