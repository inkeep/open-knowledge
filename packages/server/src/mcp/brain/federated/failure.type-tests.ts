import type { FederatedApiFailureFacts, FederatedFailure } from './failure.ts';

const _apiRefusal: FederatedApiFailureFacts = {
  source: 'api',
  kind: 'forbidden',
  code: 'FORBIDDEN',
  status: 403,
  message: 'Denied.',
};

const _clientInputRefusal: FederatedApiFailureFacts = {
  source: 'client',
  kind: 'invalid-request',
  code: 'BAD_REQUEST',
  status: 400,
  message: 'Invalid input: revision.',
};

const _clientInternalMessage: FederatedApiFailureFacts = {
  source: 'client',
  kind: 'internal',
  code: undefined,
  status: undefined,
  // @ts-expect-error -- the message of an unlabelled exception is never relayed.
  message: 'db.internal.example refused',
};

// @ts-expect-error -- a gateway answer never carries an API verdict kind.
const _gatewayVerdict: FederatedApiFailureFacts = {
  source: 'gateway',
  kind: 'forbidden',
  code: 'MALFORMED_ORPC_RESPONSE',
  status: 403,
};

const _gatewayMessage: FederatedApiFailureFacts = {
  source: 'gateway',
  kind: 'malformed-response',
  code: 'MALFORMED_ORPC_RESPONSE',
  status: 403,
  // @ts-expect-error -- text from a gateway answer is never relayed.
  message: 'upstream text',
};

const _responseMessage: FederatedApiFailureFacts = {
  source: 'response',
  kind: 'malformed-response',
  code: undefined,
  status: undefined,
  // @ts-expect-error -- an unreadable answer carries no relayable message.
  message: 'upstream text',
};

// @ts-expect-error -- a transport failure has no answer, so no status.
const _transportStatus: FederatedApiFailureFacts = {
  source: 'transport',
  kind: 'network',
  code: undefined,
  status: 502,
};

// @ts-expect-error -- a transport failure is only a timeout, a network failure or an abort.
const _transportVerdict: FederatedApiFailureFacts = {
  source: 'transport',
  kind: 'unavailable',
  code: undefined,
  status: undefined,
};

const timedOut: FederatedApiFailureFacts = {
  source: 'transport',
  kind: 'timeout',
  code: undefined,
  status: undefined,
};

const _unsentHost: FederatedFailure = { host: 'unavailable', unsent: true, retryAfterSeconds: 30 };

const _apiFacts: FederatedFailure = { api: timedOut, retryAfterSeconds: 30 };

// @ts-expect-error -- a failure is a host outcome or API facts, never both.
const _hostAndApi: FederatedFailure = { host: 'failed', api: timedOut };

// @ts-expect-error -- API facts describe a call that was sent, so they are never marked unsent.
const _unsentApi: FederatedFailure = { api: timedOut, unsent: true };

void _apiRefusal;
void _clientInputRefusal;
void _clientInternalMessage;
void _gatewayVerdict;
void _gatewayMessage;
void _responseMessage;
void _transportStatus;
void _transportVerdict;
void _unsentHost;
void _apiFacts;
void _hostAndApi;
void _unsentApi;
