import { expect, test } from 'vitest';
import {
  brainShuttingDownResponse,
  brainStillOpeningResponse,
} from './brain-held-request-answer.ts';

const ORIGIN = 'http://127.0.0.1:4100';

test('an upload part held while the brain opens answers a retryable BRAIN_BUSY error body', async () => {
  const response = await brainStillOpeningResponse(
    new Request(`${ORIGIN}/v1/brains/local/uploads/upload-1/parts/1`, {
      method: 'PUT',
      headers: { 'openknowledge-connection-type': 'cli' },
      body: 'bytes',
    }),
    'write',
  );

  expect(response.status).toBe(429);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('retry-after')).toBe('2');
  expect(response.headers.get('x-request-id')).not.toBeNull();
  expect(await response.json()).toMatchObject({ code: 'BRAIN_BUSY' });
});

test('a /v1 call held while the brain opens keeps the JSON error envelope', async () => {
  const response = await brainStillOpeningResponse(
    new Request(`${ORIGIN}/v1/brains/local/documents`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
    'read',
  );

  expect(response.status).toBe(429);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.get('retry-after')).toBe('2');
  expect(await response.json()).toMatchObject({ code: 'BRAIN_BUSY' });
});

test('an upload part held while the server shuts down answers SERVICE_UNAVAILABLE without Retry-After', async () => {
  const response = await brainShuttingDownResponse(
    new Request(`${ORIGIN}/v1/brains/local/uploads/upload-1/parts/1`, {
      method: 'PUT',
      headers: { 'openknowledge-connection-type': 'cli' },
      body: 'bytes',
    }),
    'write',
  );

  expect(response.status).toBe(503);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('retry-after')).toBeNull();
  expect(response.headers.get('x-request-id')).not.toBeNull();
  expect(await response.json()).toEqual({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.any(String),
    data: { type: 'urn:openknowledge:error:api-unavailable' },
  });
});
