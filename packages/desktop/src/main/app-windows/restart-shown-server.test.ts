import type { OkServerRestartOutcome } from '@inkeep/openknowledge-core/desktop-bridge';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import { describe, expect, it } from 'vitest';
import { localBrain } from '../landing/references.test-helper.ts';
import type { AppWindowId } from './registry.ts';
import { restartShownServer } from './restart-shown-server.ts';

interface FakeWindow {
  readonly name: string;
}

function restartRig() {
  const restarted: Array<{ readonly window: AppWindowId; readonly projectPath?: string }> = [];
  const loneFilesRestarted: string[] = [];
  const noteBrains = new Map<AppWindowId, BrainIdentity>();
  const shownBy = new Map<string, readonly AppWindowId[]>();
  const deps = {
    restartShownBrain: async (
      window: AppWindowId,
      brainPath?: string,
    ): Promise<OkServerRestartOutcome> => {
      restarted.push(brainPath === undefined ? { window } : { window, projectPath: brainPath });
      return { ok: true };
    },
    noteBrain: (window: AppWindowId) => noteBrains.get(window),
    showing: (brain: BrainIdentity) => shownBy.get(brainKey(brain)) ?? [],
    restartLoneFile: async (window: FakeWindow): Promise<OkServerRestartOutcome> => {
      loneFilesRestarted.push(window.name);
      return { ok: true };
    },
  };
  return { deps, restarted, loneFilesRestarted, noteBrains, shownBy };
}

const id = (n: number) => n as AppWindowId;

describe('Restart Server, asked by a window that names no folder', () => {
  it('restarts the brain a main window shows, passing on any folder it names', async () => {
    const rig = restartRig();

    await expect(
      restartShownServer(rig.deps, { id: id(1), kind: 'main', window: { name: 'main' } }),
    ).resolves.toEqual({ ok: true });
    await restartShownServer(
      rig.deps,
      { id: id(1), kind: 'main', window: { name: 'main' } },
      '/work/notes',
    );

    expect(rig.restarted).toEqual([
      { window: id(1) },
      { window: id(1), projectPath: '/work/notes' },
    ]);
  });

  it('restarts a note window’s brain through the window that shows it, most recently focused first', async () => {
    const rig = restartRig();
    rig.noteBrains.set(id(5), localBrain(1));
    rig.shownBy.set(brainKey(localBrain(1)), [id(3), id(2)]);

    await expect(
      restartShownServer(rig.deps, { id: id(5), kind: 'note', window: { name: 'note' } }),
    ).resolves.toEqual({ ok: true });

    expect(rig.restarted).toEqual([{ window: id(3) }]);
  });

  it('restarts nothing for a note window whose brain no window shows, or that has no brain', async () => {
    const rig = restartRig();
    rig.noteBrains.set(id(5), localBrain(1));

    const answers = await Promise.all([
      restartShownServer(rig.deps, { id: id(5), kind: 'note', window: { name: 'note' } }),
      restartShownServer(rig.deps, { id: id(6), kind: 'note', window: { name: 'other note' } }),
    ]);

    expect(answers).toEqual([
      { ok: false, reason: 'other' },
      { ok: false, reason: 'other' },
    ]);
    expect(rig.restarted).toEqual([]);
  });

  it('restarts a lone-file window’s own server', async () => {
    const rig = restartRig();

    await expect(
      restartShownServer(rig.deps, { id: id(7), kind: 'lone-file', window: { name: 'todo.md' } }),
    ).resolves.toEqual({ ok: true });

    expect(rig.loneFilesRestarted).toEqual(['todo.md']);
    expect(rig.restarted).toEqual([]);
  });

  it('restarts nothing for a terminal window', async () => {
    const rig = restartRig();

    await expect(
      restartShownServer(rig.deps, { id: id(8), kind: 'terminal', window: { name: 'terminal' } }),
    ).resolves.toEqual({ ok: false, reason: 'other' });

    expect(rig.restarted).toEqual([]);
    expect(rig.loneFilesRestarted).toEqual([]);
  });
});
