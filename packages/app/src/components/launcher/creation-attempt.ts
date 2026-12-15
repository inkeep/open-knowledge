import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { CreationAttemptEvent } from './creation-attempt-state';
import { beginCreationTiming } from './creation-timing';
import {
  type AcceptedCreation,
  type CreateBrainInput,
  type CreateBrainResult,
  createCloudBrain,
} from './web-launcher-data';

export const CREATION_STATUS_DELAY_MS = 2000;

export interface CreationHandle {
  readonly settled: Promise<CreateBrainResult | null>;
  readonly abandon: () => void;
}

export function startCreationAttempt(
  api: PublicApiClient,
  request: CreateBrainInput,
  attempt: number,
  dispatch: (event: CreationAttemptEvent) => void,
  onAccepted?: (accepted: AcceptedCreation) => boolean,
): CreationHandle {
  const controller = new AbortController();
  const timing = beginCreationTiming(
    onAccepted === undefined ? 'waited-for-ready' : 'pending-editor',
  );
  dispatch({ kind: 'submitted', attempt, request });
  const announce = setTimeout(
    () => dispatch({ kind: 'announce-due', attempt }),
    CREATION_STATUS_DELAY_MS,
  );
  const settled = createCloudBrain(api, request, {
    signal: controller.signal,
    onAccepted: (accepted) => {
      timing.accepted();
      dispatch({ kind: 'accepted', attempt });
      if (onAccepted === undefined) return false;
      if (!onAccepted(accepted)) {
        timing.waitsForReady();
        return false;
      }
      timing.awaitEditable({ workspaceAlias: request.workspace.alias, alias: accepted.alias });
      clearTimeout(announce);
      controller.abort();
      dispatch({ kind: 'abandoned', attempt });
      return true;
    },
    onReach: (reach) => dispatch({ kind: 'reach-changed', attempt, reach }),
  })
    .catch((error: unknown): CreateBrainResult => {
      if (!controller.signal.aborted) console.warn('[launcher] project creation failed', error);
      return { ok: false, reason: 'try-again' };
    })
    .then((result) => {
      clearTimeout(announce);
      if (controller.signal.aborted) return null;
      if (result.ok)
        timing.awaitEditable({ workspaceAlias: request.workspace.alias, alias: result.alias });
      else timing.failed(result.reason);
      dispatch(
        result.ok || result.reason === 'signed-out'
          ? { kind: 'finished', attempt }
          : { kind: 'refused', attempt, failure: result },
      );
      return result;
    });
  return {
    settled,
    abandon: () => {
      clearTimeout(announce);
      timing.abandoned();
      controller.abort();
      dispatch({ kind: 'abandoned', attempt });
    },
  };
}
