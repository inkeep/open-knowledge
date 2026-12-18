import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, test, vi } from 'vitest';
import { ExecQueue } from './bash/exec-call.ts';
import { EXEC_REFUSAL_CODES } from './mcp/brain/definitions/exec-refusals.ts';
import { recordingOperations } from './operation-tracing.test-helper.ts';
import {
  boundedAttributes,
  classifyOperationError,
  OPERATION_ERROR_KINDS,
  type OperationAttributes,
  type OperationErrorKind,
  startOperation,
  traceDeferredOperation,
  traceOperation,
  withOperationTracing,
} from './operation-tracing.ts';

test('a deferred span includes planning time and all work, even when the plan fails', async () => {
  const { records, tracing } = recordingOperations();
  using clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  await withOperationTracing(tracing, async () => {
    await traceDeferredOperation(
      'doclog.seal.pass',
      async (work) => {
        clock.mockReturnValue(120);
        expect(records).toHaveLength(0);
        work(() => clock.mockReturnValue(130));
        return work(() => clock.mockReturnValue(141));
      },
      () => ({ outcome: 'ok' }),
    );
    const failure = new Error('private-plan');
    await expect(
      traceDeferredOperation(
        'doclog.seal.pass',
        async () => {
          clock.mockReturnValue(166);
          throw failure;
        },
        () => ({}),
      ),
    ).rejects.toBe(failure);
  });
  expect(
    records.map((r) => [r.attributes['ok.duration_ms'], r.attributes['ok.outcome'], r.ended]),
  ).toEqual([
    [41, 'ok', 1],
    [25, 'error', 1],
  ]);
  expect(JSON.stringify(records)).not.toContain('private-plan');
});

describe('bounded attributes', () => {
  test('keeps a category value only when the table lists it under that key', () => {
    const admit = boundedAttributes({
      categories: { outcome: ['ok', 'error'], route: ['leaf', 'record'] },
    });
    expect(admit({ outcome: 'error', route: 'record' })).toEqual({
      outcome: 'error',
      route: 'record',
    });
    expect(admit({ outcome: 'notes/passport.png', route: 'ok', mode: 'ok' })).toEqual({});
  });

  test('keeps a number only for a numeric key and only when it is a finite non-negative safe value', () => {
    const admit = boundedAttributes({ numeric: ['status', 'size', 'cap', 'byteLength'] });
    expect(admit({ status: 404, size: 0, cap: Number.MAX_SAFE_INTEGER, byteLength: 1.5 })).toEqual({
      status: 404,
      size: 0,
      cap: Number.MAX_SAFE_INTEGER,
      byteLength: 1.5,
    });
    expect(
      admit({
        status: -1,
        size: Number.NaN,
        cap: Number.MAX_SAFE_INTEGER + 2,
        byteLength: Number.POSITIVE_INFINITY,
        partNumber: 3,
      }),
    ).toEqual({});
    expect(admit({ status: '404' })).toEqual({});
  });

  test('keeps a boolean only for a listed boolean key', () => {
    const admit = boundedAttributes({ booleans: ['connection_present'] });
    expect(admit({ connection_present: false, deduped: true })).toEqual({
      connection_present: false,
    });
    expect(admit({ connection_present: 'true' })).toEqual({});
  });

  test('keeps an identifier only when it has its own key shape and is 1 to 128 characters with no whitespace or slash', () => {
    const admit = boundedAttributes({
      identifiers: { uploadId: /^[0-9a-f-]{36}$/, project: /^p+$/, requestId: /./ },
    });
    const uploadId = '0d9f7b8e-3c2a-4f61-9a55-6f1b2c3d4e5f';
    expect(admit({ uploadId, project: 'p'.repeat(128), requestId: 'req.01J9' })).toEqual({
      uploadId,
      project: 'p'.repeat(128),
      requestId: 'req.01J9',
    });
    expect(admit({ uploadId: 'passport.png', project: 'passport', requestId: uploadId })).toEqual({
      requestId: uploadId,
    });
    expect(
      admit({ uploadId: 'notes/passport.png', project: 'p'.repeat(129), requestId: 'my trip' }),
    ).toEqual({});
    expect(admit({ uploadId: '', project: 'tab\there', requestId: 'line\nbreak' })).toEqual({});
    expect(admit({ uploadId: 42, holder: uploadId })).toEqual({});
  });

  test('admits the same identifier on every call even when its key shape is global or sticky', () => {
    const uploadId = '0d9f7b8e-3c2a-4f61-9a55-6f1b2c3d4e5f';
    const shared = /^[0-9a-f-]{36}$/g;
    const admit = boundedAttributes({
      identifiers: { uploadId: shared, previousUploadId: shared, requestId: /^[0-9a-f-]{36}$/y },
    });
    const values = { uploadId, previousUploadId: uploadId, requestId: uploadId };
    expect([admit(values), admit(values), admit(values)]).toEqual([values, values, values]);
  });

  test('drops free-form keys such as path, name and message whatever their value', () => {
    const admit = boundedAttributes({ categories: { outcome: ['ok'] } });
    expect(
      admit({
        outcome: 'ok',
        path: 'notes/passport.png',
        name: 'passport.png',
        message: 'cannot read notes/passport.png',
        filename: 'passport.png',
        url: 'https://example.test/notes/passport.png',
        pathname: '/notes/passport.png',
        constructor: 'ok',
        toString: 'ok',
      }),
    ).toEqual({ outcome: 'ok' });
  });

  test('a consumer table embeds the operation error kinds as a closed category', () => {
    const admit = boundedAttributes({ categories: { error_kind: OPERATION_ERROR_KINDS } });
    const kind: OperationErrorKind = classifyOperationError(
      new TypeError('bucket binding is not a function'),
    );
    expect(admit({ error_kind: kind })).toEqual({ error_kind: 'type' });
    expect(admit({ error_kind: 'bucket binding is not a function' })).toEqual({});
  });
});

describe('runtime operation tracing', () => {
  test('classifies failures without allowing arbitrary names or codes into telemetry', () => {
    expect(classifyOperationError(new SyntaxError('private-body'))).toBe('syntax');
    expect(classifyOperationError(new TypeError('private-value'))).toBe('type');
    expect(
      classifyOperationError(
        Object.assign(new Error('private-db'), { code: 'SQLITE_IOERR_WRITE' }),
      ),
    ).toBe('sqlite-io');
    expect(
      classifyOperationError(Object.assign(new Error('private-name'), { name: 'private-kind' })),
    ).toBe('unknown');
    expect(
      classifyOperationError({
        get code() {
          throw new Error('private-getter');
        },
      }),
    ).toBe('unknown');
  });

  test.each([
    ['SQLITE_ERROR', 'sqlite-error'],
    ['SQLITE_ERROR_MISSING_COLLSEQ', 'sqlite-error'],
    ['SQLITE_CORRUPT', 'sqlite-corrupt'],
    ['SQLITE_CORRUPT_VTAB', 'sqlite-corrupt'],
    ['SQLITE_NOTADB', 'sqlite-notadb'],
    ['SQLITE_AUTH', 'sqlite-auth'],
    ['SQLITE_AUTH_USER', 'sqlite-auth'],
    ['SQLITE_CANTOPEN', 'sqlite-cantopen'],
    ['SQLITE_PERM', 'sqlite-perm'],
    ['SQLITE_PROTOCOL', 'sqlite-protocol'],
    ['SQLITE_NOTFOUND', 'sqlite-notfound'],
    ['SQLITE_INTERNAL', 'sqlite-internal'],
    ['SQLITE_FORMAT', 'sqlite-format'],
    ['SQLITE_NOLFS', 'sqlite-nolfs'],
    ['SQLITE_EMPTY', 'sqlite-empty'],
    ['SQLITE_TOOBIG', 'sqlite-toobig'],
    ['SQLITE_NOMEM', 'sqlite-nomem'],
    ['SQLITE_INTERRUPT', 'sqlite-interrupt'],
    ['SQLITE_ABORT_ROLLBACK', 'sqlite-abort'],
    ['SQLITE_LOCKED', 'sqlite-locked'],
    ['SQLITE_READONLY_DBMOVED', 'sqlite-readonly'],
    ['SQLITE_SCHEMA', 'sqlite-schema'],
    ['SQLITE_MISMATCH', 'sqlite-mismatch'],
    ['SQLITE_MISUSE', 'sqlite-misuse'],
    ['SQLITE_RANGE', 'sqlite-range'],
    ['SQLITE_BUSY_SNAPSHOT', 'sqlite-busy'],
    ['SQLITE_CONSTRAINT_UNIQUE', 'sqlite-constraint'],
    ['SQLITE_IOERR_WRITE', 'sqlite-io'],
    ['SQLITE_FULL', 'sqlite-full'],
    ['SQLITE_UNLISTED', 'sqlite-other'],
  ] as const)('names SQLite result code %s as %s', (code, kind) => {
    expect(classifyOperationError(Object.assign(new Error('private-db'), { code }))).toBe(kind);
  });

  test.each([
    ['Durable Object reset because its code was updated.', 'durable-object-code-updated'],
    [
      "The Durable Object's code has been updated, this version can no longer access storage.",
      'durable-object-code-updated',
    ],
    [
      'Cannot resolve Durable Object due to transient issue on remote node.',
      'durable-object-transient',
    ],
    ['The Durable Object was reset.', 'durable-object-reset'],
    [
      'Internal error in Durable Object storage caused object to be reset.',
      'durable-object-storage-reset',
    ],
    [
      'Durable Object storage operation exceeded timeout which caused object to be reset.',
      'durable-object-storage-reset',
    ],
    ["Durable Object's isolate exceeded its memory limit and was reset.", 'durable-object-reset'],
    ['Durable Object is overloaded. Too many requests queued.', 'durable-object-overloaded'],
    ['Durable Object is overloaded. Requests queued for too long.', 'durable-object-overloaded'],
    [
      'Your account is generating too much load on Durable Objects. Please back off and try again later.',
      'durable-object-account-overloaded',
    ],
    [
      'Your account is doing too many concurrent storage operations. Please back off and try again later.',
      'durable-object-account-overloaded',
    ],
    ['Network connection lost.', 'network-connection-lost'],
    ['internal error; reference = 2ccmc4i0d9g5o6ad5b0hs5rq', 'cloudflare-internal'],
    [
      'Durable Object storage is no longer accessible to this private-object.',
      'durable-object-other',
    ],
    ['Project identity does not match this Durable Object.', 'unknown'],
    ['private-object: Network connection lost.', 'unknown'],
  ] as const)('names the Cloudflare runtime error %j as %s', (message, kind) => {
    expect(classifyOperationError(new Error(message))).toBe(kind);
  });

  test("names a reset by workerd's durableObjectReset flag when its message is not one it knows", () => {
    expect(
      classifyOperationError(
        Object.assign(new Error('private-object'), { durableObjectReset: true }),
      ),
    ).toBe('durable-object-reset');
  });

  test('names the TypeError a project object on an older Worker version throws for a method it lacks', () => {
    expect(
      classifyOperationError(
        new TypeError('The RPC receiver does not implement the method "projectSessionEntry".'),
      ),
    ).toBe('rpc-method-missing');
    expect(
      classifyOperationError(
        new Error('The RPC receiver does not implement the method "projectSessionEntry".'),
      ),
    ).toBe('unknown');
    expect(classifyOperationError(new TypeError('cannot read the method "x"'))).toBe('type');
  });

  test('a SQLite result code or a named error type outranks a Cloudflare message', () => {
    expect(classifyOperationError(new Error('Durable Object storage failed: SQLITE_FULL'))).toBe(
      'sqlite-full',
    );
    expect(classifyOperationError(new TypeError('Network connection lost.'))).toBe('type');
  });

  test('reads the SQLite result code from the message when the error lost its code property', () => {
    expect(
      classifyOperationError(new Error('fts5: syntax error near "private": SQLITE_ERROR')),
    ).toBe('sqlite-error');
    expect(
      classifyOperationError(
        new Error('private-db: SQLITE_CORRUPT (extended: SQLITE_CORRUPT_VTAB)'),
      ),
    ).toBe('sqlite-corrupt');
    expect(classifyOperationError(new Error('database is locked: SQLITE_BUSY'))).toBe(
      'sqlite-busy',
    );
    expect(classifyOperationError(new TypeError('SQLITE_TOOBIG in private text'))).toBe('type');
  });

  test('preserves one execution when the backend fails after invoking its callback', async () => {
    const { tracing, records } = recordingOperations();
    const backend: typeof tracing = {
      startActiveSpan(name, callback) {
        tracing.startActiveSpan(name, callback);
        throw new Error('backend failure');
      },
    };
    const operation = vi.fn(async (span: { set(values: OperationAttributes): void }) => {
      expect(Object.keys(span)).toEqual(['set']);
      return 42;
    });
    await expect(
      withOperationTracing(backend, () => traceOperation('exec.execute', {}, operation)),
    ).resolves.toBe(42);
    expect(operation).toHaveBeenCalledOnce();
    expect(records[0]?.ended).toBe(1);
  });

  test('does not attach later background work to a completed request', async () => {
    const { tracing, records } = recordingOperations();
    let background: () => Promise<number> = async () => 0;
    await withOperationTracing(tracing, () =>
      traceOperation('mcp.request', {}, () => {
        background = AsyncLocalStorage.bind(() => traceOperation('db.lane', {}, () => 42));
      }),
    );
    await expect(background()).resolves.toBe(42);
    expect(records.map((record) => record.name)).toEqual(['mcp.request']);
    expect(records[0]?.ended).toBe(1);
  });
  test('is inert without a tracing backend and never repeats application work', async () => {
    const operation = vi.fn(() => 17);
    await expect(traceOperation('exec.execute', {}, operation)).resolves.toBe(17);
    const tracing = {
      startActiveSpan() {
        throw new Error('broken telemetry');
      },
    };
    await expect(
      withOperationTracing(tracing, () => traceOperation('exec.execute', {}, operation)),
    ).resolves.toBe(17);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  test('contains exporter failures without changing the application error or result', async () => {
    const fail = () => {
      throw new Error('broken exporter');
    };
    const tracing = {
      startActiveSpan<T>(
        _name: string,
        callback: (span: {
          setAttribute: typeof fail;
          recordException: typeof fail;
          end: typeof fail;
        }) => T,
      ) {
        return callback({ setAttribute: fail, recordException: fail, end: fail });
      },
    };
    const error = new Error('private-command-token');
    const operation = vi.fn(() => {
      throw error;
    });
    await expect(
      withOperationTracing(tracing, () => traceOperation('exec.execute', {}, operation)),
    ).rejects.toBe(error);
    expect(operation).toHaveBeenCalledOnce();
    await expect(
      withOperationTracing(tracing, () => traceOperation('exec.execute', {}, () => 3)),
    ).resolves.toBe(3);
  });

  test('exports only bounded attributes and sanitized exceptions', async () => {
    const { tracing, records } = recordingOperations();
    const unsafe = {
      tool: 'private-command-token',
      index_role: 'private-command-token',
      index_generation: -1,
      backfill_complete: 'private-command-token',
      principal: 'private-command-token',
      path: 'private-command-token',
      authorization: 'private-command-token',
      connection: 'private-command-token',
      body: 'private-command-token',
      ip: 'private-command-token',
      bytes: Infinity,
      wait_ms: -1,
      queue_depth: 4,
    } as unknown as OperationAttributes;
    await expect(
      withOperationTracing(tracing, () =>
        traceOperation('mcp.tool', unsafe, () => {
          throw new Error('private-command-token');
        }),
      ),
    ).rejects.toThrow('private-command-token');
    expect(records[0]?.attributes).toMatchObject({ 'ok.queue_depth': 4, 'ok.outcome': 'error' });
    expect(records[0]?.attributes).not.toHaveProperty('ok.bytes');
    expect(records[0]?.attributes).not.toHaveProperty('ok.wait_ms');
    expect(records[0]?.attributes).not.toHaveProperty('ok.index_generation');
    expect(records[0]?.exceptions).toEqual([{ name: 'OperationError' }]);
    expect(JSON.stringify(records)).not.toContain('private-command-token');
    expect(records[0]?.ended).toBe(1);
  });

  test('a failed span carries its transport, connection presence, duration and error kind', async () => {
    const { tracing, records } = recordingOperations();
    await expect(
      withOperationTracing(tracing, () =>
        traceOperation(
          'mcp.request',
          { transport: 'durable-object', connection_present: true },
          () => {
            throw new TypeError('private-command-token');
          },
        ),
      ),
    ).rejects.toThrow(TypeError);
    expect(records[0]?.attributes).toMatchObject({
      'ok.transport': 'durable-object',
      'ok.connection_present': true,
      'ok.outcome': 'error',
      'ok.error_kind': 'type',
    });
    expect(records[0]?.attributes['ok.duration_ms']).toBeTypeOf('number');
  });

  test('keeps two queued requests under their own parent and measures waiting separately', async () => {
    const { tracing, records } = recordingOperations();
    const queue = new ExecQueue(1);
    const gate = Promise.withResolvers<void>();
    const first = withOperationTracing(tracing, () =>
      traceOperation('mcp.tool', {}, () =>
        queue.enter(async () => {
          await gate.promise;
          return traceOperation('exec.execute', {}, () => 'first');
        }),
      ),
    );
    const second = withOperationTracing(tracing, () =>
      traceOperation('mcp.tool', {}, () =>
        queue.enter(() => traceOperation('exec.execute', {}, () => 'second')),
      ),
    );
    const third = withOperationTracing(tracing, () =>
      traceOperation('mcp.tool', {}, () => queue.enter(async () => 'never')),
    );
    await expect(third).resolves.toBeUndefined();
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    const roots = records.filter((r) => r.name === 'mcp.tool');
    const executions = records.filter((r) => r.name === 'exec.execute');
    expect(executions.map((r) => r.parent)).toEqual(roots.slice(0, 2));
    expect(
      records.filter((r) => r.name === 'exec.queue').map((r) => r.attributes['ok.outcome']),
    ).toEqual(['ok', 'ok', 'refused']);
    expect(records.every((r) => r.ended === 1)).toBe(true);
  });

  test('an asset change keeps only its closed origin, operation and refusal values and its counts', () => {
    const { tracing, records } = recordingOperations();
    const leaky = {
      origin: 'img/logo.png',
      asset_op: 'private-command-token',
      refusal: '/img/secret.png',
      affected: -1,
      rewrites: Number.NaN,
    } as unknown as OperationAttributes;
    withOperationTracing(tracing, () => {
      startOperation('catalog.asset', {
        origin: 'exec',
        asset_op: 'rename',
        outcome: 'refused',
        refusal: 'asset-rename-too-many-references',
        affected: 2,
        rewrites: 501,
      }).end();
      startOperation('catalog.asset', leaky).end();
    });
    const [kept, dropped] = records.map(({ attributes }) => {
      const { 'ok.duration_ms': duration, ...rest } = attributes;
      expect(typeof duration).toBe('number');
      return rest;
    });
    expect(kept).toEqual({
      'ok.origin': 'exec',
      'ok.asset_op': 'rename',
      'ok.outcome': 'refused',
      'ok.refusal': 'asset-rename-too-many-references',
      'ok.affected': 2,
      'ok.rewrites': 501,
    });
    expect(dropped).toEqual({ 'ok.outcome': 'ok' });
  });

  test('every exec refusal code can be reported on the exec call that was refused', async () => {
    const { tracing, records } = recordingOperations();
    for (const { code } of EXEC_REFUSAL_CODES)
      await withOperationTracing(tracing, () =>
        traceOperation('exec.call', {}, (span) => span.set({ outcome: 'refused', refusal: code })),
      );
    expect(EXEC_REFUSAL_CODES.length).toBeGreaterThan(0);
    expect(records.map((record) => record.attributes['ok.refusal'])).toEqual(
      EXEC_REFUSAL_CODES.map(({ code }) => code),
    );
  });
});
