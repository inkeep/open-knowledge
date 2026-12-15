import type { CloudDocumentsProbeFailure } from './brain-documents.ts';

const answered = { kind: 'error-response', code: 'X', status: null } as const;

export const missingBrain: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'api',
  answer: 'not-found',
  resource: 'brain',
};

export const unnamedNotFound: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'api',
  answer: 'not-found',
};

export const gatewayOutage: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'gateway',
  answer: 'network',
};

export const apiNetworkFailure: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'api',
  // @ts-expect-error -- the API never answers with a network failure.
  answer: 'network',
};

export const apiUnreadablePage: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'api',
  // @ts-expect-error -- an unreadable answer is never the API's own.
  answer: 'malformed-response',
};

export const gatewayRefusal: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'gateway',
  // @ts-expect-error -- a gateway page carries no API refusal.
  answer: 'unauthorized',
};

export const responseTimeout: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'response',
  // @ts-expect-error -- an unreadable response is only ever malformed.
  answer: 'timeout',
};

export const clientRefusal: CloudDocumentsProbeFailure = {
  ...answered,
  // @ts-expect-error -- a request the client refused was never answered.
  source: 'client',
  answer: 'invalid-request',
};

export const transportTimeout: CloudDocumentsProbeFailure = {
  ...answered,
  // @ts-expect-error -- a transport failure is not an answer.
  source: 'transport',
  answer: 'timeout',
};

export const gatewayMissingBrain: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'gateway',
  answer: 'malformed-response',
  // @ts-expect-error -- only the API's not-found answer can name the missing resource.
  resource: 'brain',
};

export const unreachableBrain: CloudDocumentsProbeFailure = {
  ...answered,
  source: 'api',
  answer: 'unavailable',
  // @ts-expect-error -- only a not-found answer can name the missing resource.
  resource: 'brain',
};

const named = { resource: 'brain' } as const;

export const forbiddenBrain: CloudDocumentsProbeFailure = {
  ...answered,
  ...named,
  source: 'api',
  // @ts-expect-error -- a resource spread in from elsewhere still cannot ride on another answer.
  answer: 'forbidden',
};
