import { afterEach, expect, test, vi } from 'vitest';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { DeviceSaveError } from './install-stale-tab-reload-prompt';
import {
  type OpenBrainSavedWork,
  setOpenBrainSavedWork,
  waitForOpenBrainSavedWork,
} from './open-brain-saved-work';

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  resetAppUpdateRequiredForTests();
});

function brainWithEditsTheServerNeverTakes(
  keepOnDevice: () => Promise<void> = () => Promise.resolve(),
) {
  const prepareForNavigation = vi.fn(keepOnDevice);
  const brain: OpenBrainSavedWork = {
    awaitMismatchSettled: () => Promise.resolve(),
    isMismatchRecycleInFlight: () => false,
    hasUnsavedWork: () => true,
    resyncUnsavedWork: () => {},
    addUnsyncedWorkListener: () => () => {},
    documentPathsToOpenForSaving: () => ['notes'],
    unsavedWorkReport: () => ({ sources: ['pending-sync'], documentPaths: ['notes'] }),
    prepareForNavigation,
  };
  cleanups.push(setOpenBrainSavedWork(brain));
  return { prepareForNavigation };
}

test('a tab with nothing open has nothing to save', async () => {
  await expect(waitForOpenBrainSavedWork(50)).resolves.toBe('saved');
});

test('edits that have not reached the server hold the reload', async () => {
  const { prepareForNavigation } = brainWithEditsTheServerNeverTakes();

  await expect(waitForOpenBrainSavedWork(50)).resolves.toBe('unsaved');
  expect(prepareForNavigation).not.toHaveBeenCalled();
});

test('once the server has refused this tab as too old, its edits are kept on this device and the reload goes ahead', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const { prepareForNavigation } = brainWithEditsTheServerNeverTakes();
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });

    await expect(waitForOpenBrainSavedWork(50)).resolves.toBe('saved');
    expect(prepareForNavigation).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test('a too-old tab that cannot finish keeping its edits on this device refuses within the deadline', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    brainWithEditsTheServerNeverTakes(() => new Promise<void>(() => {}));
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });

    await expect(waitForOpenBrainSavedWork(20)).rejects.toThrow(DeviceSaveError);
  } finally {
    warn.mockRestore();
  }
});

test('a too-old tab whose edits cannot be kept on this device refuses and says why', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    brainWithEditsTheServerNeverTakes(() =>
      Promise.reject(new Error('Pending edits do not have local persistence')),
    );
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });

    const refusal = waitForOpenBrainSavedWork(60_000);
    await expect(refusal).rejects.toThrow(DeviceSaveError);
    await expect(refusal).rejects.toThrow('Error: Pending edits do not have local persistence');
  } finally {
    warn.mockRestore();
  }
});
