import {
  LOCAL_ENDPOINT_STATE_ERROR_CODES,
  LOCAL_ENDPOINT_STATE_HEADER,
  type LocalEndpointState,
} from '@inkeep/openknowledge-core/local-api';
import { type PublicApiErrorEnvelope, publicApiErrorEnvelope } from './handler.ts';

const STATE_MESSAGES: Readonly<Record<LocalEndpointState, string>> = {
  signed_out: 'No account is signed in to the Cloud on this computer.',
  cloud_unreachable: 'The request could not be completed, so nothing changed.',
  outcome_unknown: 'The Cloud may have applied the request.',
};

export function localEndpointStateAnswer(state: LocalEndpointState): PublicApiErrorEnvelope {
  return publicApiErrorEnvelope(LOCAL_ENDPOINT_STATE_ERROR_CODES[state], STATE_MESSAGES[state], {
    headers: { [LOCAL_ENDPOINT_STATE_HEADER]: state },
  });
}
