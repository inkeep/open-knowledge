import type { ProblemDetails } from '@inkeep/openknowledge-core/config-api';
import type { KnownRefusal } from '@inkeep/openknowledge-core/public-api';
import type { SharedPublicApiFailureReason } from './public-api-failure';

type SettingsFailureReason = SharedPublicApiFailureReason | 'conflict' | 'request-failed';

interface SettingsFailure {
  readonly ok: false;
  readonly reason: SettingsFailureReason;
  readonly status: number | null;
  readonly problem: ProblemDetails | null;
  readonly refusal?: KnownRefusal;
  readonly refusedForAnotherAccount?: true;
}

export type SettingsResult<Value> =
  | { readonly ok: true; readonly snapshot: Value }
  | SettingsFailure;
