import { isAppUpdateRequired } from '@/lib/app-update-required';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import {
  DeviceSaveError,
  type SavedWorkResult,
  type SavedWorkSource,
  waitForSavedWork,
} from '@/lib/install-stale-tab-reload-prompt';
import type { UnsavedWorkReport } from '@/lib/unsaved-work';

export interface OpenBrainSavedWork extends SavedWorkSource {
  documentPathsToOpenForSaving(): string[];
  unsavedWorkReport(): UnsavedWorkReport;
  prepareForNavigation(): Promise<void>;
}

let openBrain: OpenBrainSavedWork | null = null;

registerBrainScopeReset(() => {
  openBrain = null;
});

export function setOpenBrainSavedWork(source: OpenBrainSavedWork): () => void {
  openBrain = source;
  return () => {
    if (openBrain === source) openBrain = null;
  };
}

export function getOpenBrainSavedWork(): OpenBrainSavedWork | null {
  return openBrain;
}

export async function waitForOpenBrainSavedWork(timeoutMs: number): Promise<SavedWorkResult> {
  const brain = openBrain;
  if (brain === null) return 'saved';
  if (isAppUpdateRequired()) {
    await keepEditsOnThisDevice(brain, timeoutMs);
    return 'saved';
  }
  return waitForSavedWork(brain, timeoutMs);
}

async function keepEditsOnThisDevice(brain: OpenBrainSavedWork, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new DeviceSaveError(`Keeping edits on this device did not finish within ${timeoutMs}ms`),
        ),
      timeoutMs,
    );
  });
  const kept = brain.prepareForNavigation().catch((err: unknown) => {
    throw new DeviceSaveError(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });
  try {
    await Promise.race([kept, expired]);
  } finally {
    clearTimeout(timer);
  }
}
