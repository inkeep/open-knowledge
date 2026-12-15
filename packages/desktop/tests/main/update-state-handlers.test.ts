import { describe, expect, test, vi } from 'vitest';
import {
  type AppState,
  emptyState,
  type SchemaIncompatibilityDiagnostic,
} from '../../src/main/state-store.ts';
import {
  applyResetIncompatible,
  applyStateQuery,
  type UpdateStateHandlerDeps,
} from '../../src/main/update-state-handlers.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';

interface Rig {
  state: AppState;
  pending: SchemaIncompatibilityDiagnostic | null;
  saveCalls: AppState[];
  saveResult: boolean;
  clearPendingCalls: number;
  updaterRunning: boolean;
  deps: UpdateStateHandlerDeps;
}

function makeRig(overrides?: {
  state?: AppState;
  pending?: SchemaIncompatibilityDiagnostic | null;
  saveResult?: boolean;
  updaterRunning?: boolean;
}): Rig {
  const rig: Rig = {
    state: overrides?.state ?? emptyState(),
    pending: overrides?.pending ?? null,
    saveCalls: [],
    saveResult: overrides?.saveResult ?? true,
    clearPendingCalls: 0,
    updaterRunning: overrides?.updaterRunning ?? true,
    deps: undefined as unknown as UpdateStateHandlerDeps,
  };
  rig.deps = {
    getAppState: () => rig.state,
    setAppState: (s) => {
      rig.state = s;
    },
    saveAppState: vi.fn((next: AppState) => {
      rig.saveCalls.push(next);
      return rig.saveResult;
    }),
    getPendingSchemaIncompatibility: () => rig.pending,
    clearPendingSchemaIncompatibility: () => {
      rig.clearPendingCalls++;
      rig.pending = null;
    },
    getAppVersion: () => '0.83.0-beta.8',
    variant: DESKTOP_VARIANTS.beta,
    isUpdaterRunning: () => rig.updaterRunning,
  };
  return rig;
}

describe('applyResetIncompatible — happy path', () => {
  test('wipes state to defaults and clears pending', async () => {
    const polluted: AppState = { ...emptyState(), lastOpenedProject: '/tmp/some-project' };
    const rig = makeRig({
      state: polluted,
      pending: { currentBuild: '0.4.0', persistedSchemaVersion: 999, maxSupported: 1 },
    });

    await applyResetIncompatible(rig.deps);

    expect(rig.state).toEqual(emptyState());
    expect(rig.saveCalls).toHaveLength(1);
    expect(rig.clearPendingCalls).toBe(1);
    expect(rig.pending).toBeNull();
  });
});

describe('applyResetIncompatible — saveAppState rollback', () => {
  test('rollback restores prior state and rejects', async () => {
    const before: AppState = { ...emptyState(), lastOpenedProject: '/tmp/p' };
    const rig = makeRig({ state: before, saveResult: false });

    await expect(applyResetIncompatible(rig.deps)).rejects.toThrow(/saveAppState failed/);

    expect(rig.state).toBe(before);
    expect(rig.clearPendingCalls).toBe(0);
  });
});

describe('applyStateQuery', () => {
  test('returns null when no pending diagnostic', async () => {
    const rig = makeRig();
    const snapshot = await applyStateQuery(rig.deps);
    expect(snapshot).toMatchObject({ schemaIncompatibility: null });
  });

  test('returns pending diagnostic when armed', async () => {
    const diagnostic: SchemaIncompatibilityDiagnostic = {
      currentBuild: '0.4.0',
      persistedSchemaVersion: 999,
      maxSupported: 1,
    };
    const rig = makeRig({ pending: diagnostic });
    const snapshot = await applyStateQuery(rig.deps);
    expect(snapshot.schemaIncompatibility).toEqual({
      currentBuild: '0.4.0',
      persistedSchemaVersion: 999,
      maxSupported: 1,
    });
  });
});

describe('applyStateQuery about info', () => {
  test('describes the installed build with its variant product name and release notes', async () => {
    const snapshot = await applyStateQuery(makeRig().deps);
    expect(snapshot.about).toEqual({
      productName: 'OpenKnowledge Beta',
      version: '0.83.0-beta.8',
      releasesUrl: 'https://github.com/inkeep/openknowledge/releases',
      releaseNotesUrl: 'https://github.com/inkeep/openknowledge/releases/tag/v0.83.0-beta.8',
      updateChecks: 'available',
    });
  });

  test('reports update checks unavailable until the updater has booted, then available', async () => {
    const rig = makeRig({ updaterRunning: false });

    const before = await applyStateQuery(rig.deps);
    rig.updaterRunning = true;
    const after = await applyStateQuery(rig.deps);

    expect(before.about.updateChecks).toBe('unavailable');
    expect(after.about.updateChecks).toBe('available');
  });
});
