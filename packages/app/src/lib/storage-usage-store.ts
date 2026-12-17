import type { MeasureUsage, ReceivedWarning } from '@inkeep/openknowledge-core/public-api';
import { registerBrainScopeReset } from './brain-scope';

let warnedSinceBelow = false;

registerBrainScopeReset(() => {
  warnedSinceBelow = false;
});

type CreateStorageVerdict =
  | { readonly kind: 'warn'; readonly detail: string }
  | { readonly kind: 'quiet' };

export function recordCreateStorageWarning(
  warnings: readonly ReceivedWarning[] | undefined,
): CreateStorageVerdict {
  const nearLimit = warnings?.find((warning) => warning.code === 'storage_near_limit');
  if (nearLimit === undefined) {
    warnedSinceBelow = false;
    return { kind: 'quiet' };
  }
  if (warnedSinceBelow) return { kind: 'quiet' };
  warnedSinceBelow = true;
  return { kind: 'warn', detail: nearLimit.detail };
}

export function noteRetainedAssetUsage(retained: MeasureUsage | undefined): void {
  if (retained?.status === 'within') warnedSinceBelow = false;
}

export function __resetStorageUsageForTests(): void {
  warnedSinceBelow = false;
}
