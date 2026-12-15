import assert from 'node:assert/strict';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { stormError } from './crash-storm-observation.test-helper.ts';

const ORIGIN = 'https://worker.example.com';
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const DEPTH_LIMIT = { status: 'depth-limit' };

function connectRefused(address: string, port: number) {
  return Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), {
    errno: -61,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address,
    port,
  });
}

function causeChain(messages: readonly string[], last: Error): Error {
  return messages.reduceRight<Error>((cause, message) => new Error(message, { cause }), last);
}

async function clientRejection(answer: () => Response): Promise<unknown> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: ORIGIN,
    fetch: async () => answer(),
  });
  return api.brains.files.list({ params: { brainId: BRAIN_ID }, query: { limit: 1 } }).then(
    () => expect.unreachable('the client resolved an answer it should refuse'),
    (error: unknown) => error,
  );
}

function responseBodyOf(error: unknown): unknown {
  assert(error instanceof Error);
  const response: unknown = Reflect.get(error, 'response');
  assert(typeof response === 'object' && response !== null);
  return Reflect.get(response, 'body');
}

describe('stormError', () => {
  test('a fetch failure keeps the transport fields of every connection attempt', () => {
    const attempts = [connectRefused('::1', 4318), connectRefused('127.0.0.1', 4318)];
    const refused = Object.assign(new AggregateError(attempts), { code: 'ECONNREFUSED' });
    const failure = new TypeError('fetch failed', { cause: refused });

    expect(stormError(failure)).toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: {
        name: 'AggregateError',
        code: 'ECONNREFUSED',
        errors: {
          count: 2,
          entries: [
            {
              message: 'connect ECONNREFUSED ::1:4318',
              errno: -61,
              code: 'ECONNREFUSED',
              syscall: 'connect',
              address: '::1',
              port: 4318,
            },
            {
              message: 'connect ECONNREFUSED 127.0.0.1:4318',
              errno: -61,
              code: 'ECONNREFUSED',
              syscall: 'connect',
              address: '127.0.0.1',
              port: 4318,
            },
          ],
        },
      },
    });
  });

  test('an error keeps code, errno, syscall, address, port and status', () => {
    const error = Object.assign(new Error('answered 503'), {
      code: 'E_GATEWAY',
      errno: 7,
      syscall: 'read',
      address: '10.0.0.9',
      port: 8443,
      status: 503,
    });

    expect(stormError(error)).toMatchObject({
      code: 'E_GATEWAY',
      errno: 7,
      syscall: 'read',
      address: '10.0.0.9',
      port: 8443,
      status: 503,
    });
  });

  test('a cause chain is followed to depth 4 and marked past it', () => {
    const chain = causeChain(
      ['level-0', 'level-1', 'level-2', 'level-3', 'level-4'],
      new Error('level-5', { cause: new Error('level-6') }),
    );

    expect(stormError(chain)).toMatchObject({
      message: 'level-0',
      cause: {
        message: 'level-1',
        cause: {
          message: 'level-2',
          cause: { message: 'level-3', cause: { message: 'level-4', cause: DEPTH_LIMIT } },
        },
      },
    });
  });

  test('an AggregateError past depth 4 still counts its entries but marks them', () => {
    const entries = [new Error('a'), new Error('b'), new Error('c')];
    const chain = causeChain(
      ['level-0', 'level-1', 'level-2', 'level-3'],
      new AggregateError(entries, 'level-4'),
    );

    expect(stormError(chain)).toMatchObject({
      cause: {
        cause: {
          cause: {
            cause: {
              name: 'AggregateError',
              message: 'level-4',
              errors: { count: 3, entries: DEPTH_LIMIT },
            },
          },
        },
      },
    });
  });

  test('an AggregateError keeps its first 16 entries and counts all of them', () => {
    const entries = Array.from({ length: 20 }, (_, index) => new Error(`entry-${index}`));

    expect(stormError(new AggregateError(entries))).toMatchObject({
      errors: {
        count: 20,
        entries: Array.from({ length: 16 }, (_, index) => ({ message: `entry-${index}` })),
      },
    });
  });

  describe('a malformed oRPC answer', () => {
    test('records its status, headers and JSON body once', async () => {
      const headers = { 'content-type': 'application/json', 'x-request-id': 'req-7' };
      const body = { error: 'gateway said no' };
      const error = await clientRejection(() =>
        Response.json(body, { status: 502, headers: { 'x-request-id': 'req-7' } }),
      );
      const record = stormError(error);

      expect(record).toMatchObject({
        name: 'MalformedResponseError',
        malformedResponse: {
          status: 502,
          headers: {
            length: JSON.stringify(headers).length,
            excerpt: JSON.stringify(headers),
          },
          body: {
            kind: 'json',
            length: JSON.stringify(body).length,
            excerpt: JSON.stringify(body),
          },
        },
      });
      expect(record).not.toHaveProperty('cause');
    });

    test('keeps the true length of a long body and an excerpt of its first 2048 characters', async () => {
      const body = { error: 'x'.repeat(5000) };
      const serialized = JSON.stringify(body);
      const error = await clientRejection(() => Response.json(body, { status: 502 }));

      expect(stormError(error)).toMatchObject({
        malformedResponse: {
          body: { kind: 'json', length: serialized.length, excerpt: serialized.slice(0, 2048) },
        },
      });
    });

    test('names a stream body by type and leaves it unread', async () => {
      const page = '<html>Bad gateway</html>';
      const error = await clientRejection(
        () => new Response(page, { status: 502, headers: { 'content-type': 'text/html' } }),
      );

      expect(stormError(error)).toMatchObject({
        malformedResponse: { status: 502, body: { kind: 'opaque', type: 'ReadableStream' } },
      });
      const stream = responseBodyOf(error);
      assert(stream instanceof ReadableStream);
      expect(stream.locked).toBe(false);
      expect(await new Response(stream).text()).toBe(page);
    });

    test('records an answer that did not come from the API with no body', async () => {
      const error = await clientRejection(
        () =>
          new Response('<html>Sign in</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      );

      expect(stormError(error)).toMatchObject({
        name: 'MalformedResponseError',
        malformedResponse: {
          status: 200,
          headers: { length: 2, excerpt: '{}' },
          body: { kind: 'none' },
        },
      });
    });
  });

  test('errors other than a malformed oRPC answer gain no response record', async () => {
    const workerError = await clientRejection(() =>
      Response.json(
        { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
        { status: 500 },
      ),
    );
    const fetchFailure = new TypeError('fetch failed', {
      cause: connectRefused('127.0.0.1', 4318),
    });

    const workerRecord = stormError(workerError);
    expect(workerRecord).toMatchObject({ name: 'ORPCError', code: 'INTERNAL_SERVER_ERROR' });
    expect(workerRecord).not.toHaveProperty('malformedResponse');
    const fetchRecord = stormError(fetchFailure);
    expect(fetchRecord).toMatchObject({ cause: { code: 'ECONNREFUSED' } });
    expect(fetchRecord).not.toHaveProperty('malformedResponse');
    expect(fetchRecord).not.toHaveProperty('cause.malformedResponse');
  });
});
