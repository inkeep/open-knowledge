import type { BrainAuthorizationRefusalReason } from '@inkeep/openknowledge-core/public-api';
import { actionRefusalDetails } from '@inkeep/openknowledge-core/public-api/action-refusal';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import { publicActionRefusalError } from '@inkeep/openknowledge-server/public-brain-actions';

type DeniedOptions = ConstructorParameters<typeof BrainActionDeniedError>[1];

export function serverActionRefusal(
  reason: BrainAuthorizationRefusalReason,
  options?: DeniedOptions,
): Response {
  const denied = new BrainActionDeniedError(reason, options);
  const error = publicActionRefusalError(denied);
  return Response.json(
    { ...error.toJSON(), defined: true },
    { status: actionRefusalDetails(denied).status },
  );
}
