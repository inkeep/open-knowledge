import { describe, expect, test } from 'vitest';
import {
  errorAnswer,
  errorAnswerResponse,
  PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
  runtimeErrorAnswer,
  runtimeErrorAnswerResponse,
} from './error-answer.ts';
import { CAUSES } from './errors/causes/index.ts';
import { ERROR_NAMES } from './errors/names.ts';

const IMPORT_RECEIPT = {
  formatVersion: 1,
  digest: 'a'.repeat(64),
  counts: { folders: 1, docs: 0, symlinks: 0, updates: 0, events: 0, threads: 0, messages: 0 },
  documents: [],
} as const;

describe('a cause answered with the /v1 error body', () => {
  test('carries the cause’s status, its summary as the message and its data without a type', () => {
    const answer = errorAnswer('IMPORT_BATCH_OUT_OF_ORDER', {
      data: { expectedBatchNumber: 4, batches: 3 },
    });
    expect(answer.status).toBe(409);
    expect(answer.headers['content-type']).toBe('application/json');
    expect(JSON.parse(answer.body)).toEqual({
      code: 'IMPORT_BATCH_OUT_OF_ORDER',
      message: CAUSES.IMPORT_BATCH_OUT_OF_ORDER.summary,
      data: { expectedBatchNumber: 4, batches: 3 },
    });
  });

  test('leaves data out when the cause has none to send', () => {
    expect(JSON.parse(errorAnswer('IMPORT_ALREADY_SEALED').body)).toEqual({
      code: 'IMPORT_ALREADY_SEALED',
      message: CAUSES.IMPORT_ALREADY_SEALED.summary,
    });
  });

  test('keeps a message the caller gives', () => {
    const answer = errorAnswer('IMPORT_RECEIPT_MISMATCH', {
      data: { receipt: IMPORT_RECEIPT },
      message: 'The digest differs.',
    });
    expect(JSON.parse(answer.body)).toMatchObject({ message: 'The digest differs.' });
  });

  test('sends Retry-After for a retryable cause and none for one that is never retried', () => {
    expect(errorAnswer('REQUEST_TIMEOUT', { retryAfterSeconds: 5 }).headers['retry-after']).toBe(
      '5',
    );
    expect(errorAnswer('IMPORT_ATTEMPT_ACTIVE').headers).not.toHaveProperty('retry-after');
  });

  test('sends a cause’s own retryAfterSeconds as Retry-After too', () => {
    const answer = errorAnswer('UPLOAD_NOT_FOUND', {
      data: { uploadEnd: 'failed', retryAfterSeconds: 3 },
    });
    expect(answer.status).toBe(404);
    expect(answer.headers['retry-after']).toBe('3');
    expect(JSON.parse(answer.body).data).toEqual({ uploadEnd: 'failed', retryAfterSeconds: 3 });
  });
});

describe('an HTTP-kind fallback answered with the /v1 error body', () => {
  test('names the most specific error in data.type and keeps the other fields', () => {
    const answer = errorAnswer('UNPROCESSABLE_CONTENT', {
      data: { type: 'invalid-record', recordIndex: 2, field: 'createdAt' },
    });
    expect(answer.status).toBe(422);
    expect(JSON.parse(answer.body)).toEqual({
      code: 'UNPROCESSABLE_CONTENT',
      message: ERROR_NAMES['invalid-record'],
      data: {
        type: 'urn:openknowledge:error:invalid-record',
        recordIndex: 2,
        field: 'createdAt',
      },
    });
  });

  test('sends the default Retry-After on retry-guided statuses unless explicitly withheld', () => {
    const unavailable = { data: { type: 'api-unavailable' } } as const;
    expect(errorAnswer('SERVICE_UNAVAILABLE', unavailable).headers['retry-after']).toBe(
      PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
    );
    expect(
      errorAnswer('SERVICE_UNAVAILABLE', { ...unavailable, retryAfterSeconds: 12 }).headers[
        'retry-after'
      ],
    ).toBe('12');
    expect(
      errorAnswer('SERVICE_UNAVAILABLE', { ...unavailable, retryAfterSeconds: null }).headers,
    ).not.toHaveProperty('retry-after');
  });
});

describe('the headers of an error answer', () => {
  test('keep the caller’s headers by lowercase name beside the fixed ones', () => {
    const answer = errorAnswer('NOT_AN_IMPORT', {
      headers: { 'X-Request-Id': 'req-1', 'Content-Type': 'text/plain' },
    });
    expect(answer.headers).toEqual({
      'x-request-id': 'req-1',
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
  });
});

describe('an error answer as a fetch Response', () => {
  test('has the answer’s status, headers and body', async () => {
    const response = errorAnswerResponse('NOT_FOUND', {
      data: { type: 'import-not-found', resource: 'import' },
      headers: { 'x-request-id': 'req-2' },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('x-request-id')).toBe('req-2');
    expect(await response.json()).toEqual({
      code: 'NOT_FOUND',
      message: ERROR_NAMES['import-not-found'],
      data: { type: 'urn:openknowledge:error:import-not-found', resource: 'import' },
    });
  });
});

describe('an error answer for a code known only at runtime', () => {
  test('answers a cause exactly as the typed helper does', () => {
    const input = { data: { expectedBatchNumber: 4, batches: 3 } };
    expect(runtimeErrorAnswer('IMPORT_BATCH_OUT_OF_ORDER', input)).toEqual(
      errorAnswer('IMPORT_BATCH_OUT_OF_ORDER', input),
    );
  });

  test('answers an HTTP-kind fallback exactly as the typed helper does', async () => {
    const input = { data: { type: 'import-not-found', resource: 'import' } } as const;
    const response = runtimeErrorAnswerResponse('NOT_FOUND', input);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(JSON.parse(errorAnswer('NOT_FOUND', input).body));
  });

  test('refuses a code the registry does not hold', () => {
    expect(() => runtimeErrorAnswer('NOT_A_CODE', {})).toThrow(/NOT_A_CODE/);
  });

  test('refuses cause data of the wrong shape', () => {
    expect(() =>
      runtimeErrorAnswer('IMPORT_BATCH_OUT_OF_ORDER', {
        data: { expectedBatchNumber: 'four', batches: 3 },
      }),
    ).toThrow(/IMPORT_BATCH_OUT_OF_ORDER/);
  });

  test('refuses cause data with a field the cause does not declare', () => {
    expect(() =>
      runtimeErrorAnswer('IMPORT_BATCH_CONFLICT', {
        data: { expectedBatchNumber: 2, batches: 3 },
      }),
    ).toThrow(/batches/);
  });

  test('refuses required cause data that is missing', () => {
    expect(() => runtimeErrorAnswer('IMPORT_BATCH_CONFLICT', {})).toThrow(/IMPORT_BATCH_CONFLICT/);
  });

  test('refuses an HTTP-kind fallback whose data.type is not a registered name', () => {
    expect(() =>
      runtimeErrorAnswer('BAD_REQUEST', { data: { type: 'not-a-registered-name' } }),
    ).toThrow(/not-a-registered-name/);
    expect(() => runtimeErrorAnswer('UNPROCESSABLE_CONTENT', {})).toThrow(/data.type/);
  });

  test('holds a cause to its retry rule', () => {
    expect(() => runtimeErrorAnswer('REQUEST_TIMEOUT', {})).toThrow(/Retry-After/);
    expect(() => runtimeErrorAnswer('IMPORT_NOT_ACTIVE', { retryAfterSeconds: 5 })).toThrow(
      /Retry-After/,
    );
    expect(
      runtimeErrorAnswer('REQUEST_TIMEOUT', { retryAfterSeconds: 5 }).headers['retry-after'],
    ).toBe('5');
  });
});
