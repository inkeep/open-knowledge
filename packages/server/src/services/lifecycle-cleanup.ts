import { getLogger } from '../runtime-logger.ts';

export type LifecycleCleanupStep = 'close-documents' | 'derived-index';

export interface LifecycleCleanupFailure {
  readonly step: LifecycleCleanupStep;
  readonly cause: unknown;
}

export type SettledMutation<T> = T extends { readonly ok: true }
  ? T & { readonly cleanupFailures: readonly LifecycleCleanupFailure[] }
  : T;

export async function runCleanupStep(
  step: LifecycleCleanupStep,
  documentNames: readonly string[],
  run: () => Promise<unknown>,
): Promise<LifecycleCleanupFailure | undefined> {
  try {
    await run();
    return undefined;
  } catch (cause) {
    getLogger('lifecycle').error(
      { err: cause, step, documentNames },
      'Committed mutation cleanup failed; the catalog change stands',
    );
    return { step, cause };
  }
}
