import {
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_ERROR_STATUS_MAP,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import {
  isPublicApiFailureStatus,
  isPublicApiRetryGuidedStatus,
  PUBLIC_API_ERROR_STATUS,
  publicApiCodeForStatus,
} from './boundary.ts';

const registered = [...PUBLIC_API_ERROR_CODES, ...PUBLIC_API_TRANSPORT_ERROR_CODES];

test('the status table holds every registered code with the status oRPC answers for it', () => {
  expect(Object.keys(PUBLIC_API_ERROR_STATUS).sort()).toEqual([...registered].sort());
  expect(
    Object.fromEntries(registered.map((code) => [code, PUBLIC_API_ERROR_STATUS[code]])),
  ).toEqual(
    Object.fromEntries(registered.map((code) => [code, PUBLIC_API_ERROR_STATUS_MAP[code]])),
  );
});

test('each registered status answers its own code, an unregistered refusal BAD_REQUEST and an unregistered failure INTERNAL_SERVER_ERROR', () => {
  for (const code of registered)
    expect(publicApiCodeForStatus(PUBLIC_API_ERROR_STATUS_MAP[code])).toBe(code);
  expect([300, 402, 405, 418, 451].map(publicApiCodeForStatus)).toEqual([
    'BAD_REQUEST',
    'BAD_REQUEST',
    'BAD_REQUEST',
    'BAD_REQUEST',
    'BAD_REQUEST',
  ]);
  expect([501, 502, 505, 599].map(publicApiCodeForStatus)).toEqual([
    'INTERNAL_SERVER_ERROR',
    'INTERNAL_SERVER_ERROR',
    'INTERNAL_SERVER_ERROR',
    'INTERNAL_SERVER_ERROR',
  ]);
});

test('a failure is any status from 500 up, and only 429 and 503 carry retry guidance', () => {
  expect([400, 429, 499, 500, 503, 504].filter(isPublicApiFailureStatus)).toEqual([500, 503, 504]);
  expect([400, 429, 500, 503, 504].filter(isPublicApiRetryGuidedStatus)).toEqual([429, 503]);
});
