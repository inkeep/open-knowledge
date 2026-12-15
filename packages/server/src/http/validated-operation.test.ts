import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { z } from 'zod';
import { createValidatedOperation } from './validated-operation.ts';

const schema = z.object({ value: z.number() });
const contract = {
  request: {},
  responses: { 200: { content: { 'application/json': { schema } } } },
};

function throwsSecret(): never {
  throw new Error('private provider details');
}

describe('validated operation boundary', () => {
  test('uses the operation response schema, including output transforms', async () => {
    const read = createValidatedOperation({
      operation: 'read',
      successStatus: 200,
      contract: {
        request: {},
        responses: {
          200: {
            content: {
              'application/json': {
                schema: schema.transform(({ value }) => ({ value: value * 2 })),
              },
            },
          },
        },
      },
      provide: () => ({ value: 3, ignored: true }),
    });
    expect(await (await read(new Request('https://example.test/read'))).json()).toEqual({
      value: 6,
    });
  });

  test('does not confuse failure-shaped provider data with a classified API failure', async () => {
    const failureShapedSchema = z.object({
      success: z.literal(false),
      problem: z.object({ title: z.string() }),
    });
    const read = createValidatedOperation({
      operation: 'read',
      successStatus: 200,
      contract: {
        request: {},
        responses: { 200: { content: { 'application/json': { schema: failureShapedSchema } } } },
      },
      provide: () => ({ success: false, problem: { title: 'Data, not an API failure' } }),
    });

    const response = await read(new Request('https://example.test/read'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: false,
      problem: { title: 'Data, not an API failure' },
    });
  });

  test.each(['GET', 'HEAD'])(
    '%s reports each failure once and never leaks the cause',
    async (method) => {
      const cases = [
        { provide: throwsSecret, contract },
        { provide: async () => throwsSecret(), contract },
        { provide: () => ({ value: 'invalid' }), contract },
        {
          provide: () => ({ value: 1 }),
          contract: {
            request: {},
            responses: {
              200: {
                content: {
                  'application/json': {
                    schema: schema.transform(throwsSecret),
                  },
                },
              },
            },
          },
        },
        {
          provide: () => ({ toJSON: throwsSecret }),
          contract: {
            request: {},
            responses: {
              200: {
                content: {
                  'application/json': {
                    schema: z.unknown(),
                  },
                },
              },
            },
          },
        },
      ];
      for (const entry of cases) {
        const onProblem = vi.fn(throwsSecret);
        const request = new Request('https://example.test/read', { method });
        const read = createValidatedOperation({
          ...entry,
          operation: 'read',
          successStatus: 200,
          headers: { 'Cache-Control': 'no-store' },
          onProblem,
        });
        const response = await read(request);
        expect(response.status).toBe(500);
        expect(response.headers.get('content-type')).toBe('application/problem+json');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(onProblem).toHaveBeenCalledTimes(1);
        expect(onProblem).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: 'read',
            request,
            cause: expect.anything(),
          }),
        );
        const text = await response.text();
        expect(text).not.toContain('private provider details');
        if (method === 'HEAD') expect(text).toBe('');
        else
          expect(JSON.parse(text)).toMatchObject({ status: 500, title: 'Internal server error.' });
      }
    },
  );

  test('HEAD still evaluates valid output and preserves JSON headers', async () => {
    const provide = vi.fn(() => ({ value: 1 }));
    const read = createValidatedOperation({
      operation: 'read',
      successStatus: 200,
      contract,
      provide,
    });
    const response = await read(new Request('https://example.test/read', { method: 'HEAD' }));
    expect(provide).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.text()).toBe('');
  });
});

describe('request and response validation together', () => {
  test('passes parsed async input to the provider and validates async output for 201', async () => {
    const operation = createValidatedOperation({
      operation: 'create',
      successStatus: 201,
      contract: {
        request: {
          query: z.object({ count: z.string().transform(async (value) => Number(value)) }),
        },
        responses: {
          201: {
            content: {
              'application/json': {
                schema: z
                  .object({ count: z.number() })
                  .transform(async (value) => ({ ...value, validated: true })),
              },
            },
          },
        },
      },
      provide(input) {
        expectTypeOf(input.query.count).toEqualTypeOf<number>();
        return { count: input.query.count };
      },
    });
    const response = await operation(new Request('https://example.test/?count=3'));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ count: 3, validated: true });
  });

  test.each(['GET', 'HEAD'])(
    '%s invalid request stops the provider and reports one sanitized 400',
    async (method) => {
      const provide = vi.fn(() => ({ value: 1 }));
      const onProblem = vi.fn(() => {
        throw new Error('observer failed');
      });
      const operation = createValidatedOperation({
        operation: 'read',
        successStatus: 200,
        contract: { ...contract, request: { query: z.object({ value: z.number() }) } },
        provide,
        onProblem,
      });
      const response = await operation(
        new Request('https://example.test/?value=private', { method }),
      );
      expect(response.status).toBe(400);
      expect(provide).not.toHaveBeenCalled();
      expect(onProblem).toHaveBeenCalledTimes(1);
      const text = await response.text();
      expect(text).not.toContain('private');
      if (method === 'HEAD') expect(text).toBe('');
      else expect(JSON.parse(text)).toMatchObject({ status: 400 });
    },
  );

  test('cancels an unread body when query validation rejects first', async () => {
    const cancel = vi.fn();
    const request = new Request('https://example.test/', {
      method: 'POST',
      body: new ReadableStream({ cancel }),
      duplex: 'half',
    } as RequestInit);
    const provide = vi.fn();
    const operation = createValidatedOperation({
      operation: 'create',
      successStatus: 200,
      contract: { ...contract, request: { query: z.object({ missing: z.string() }) } },
      provide,
    });
    expect((await operation(request)).status).toBe(400);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(provide).not.toHaveBeenCalled();
  });

  test.each([
    () => {
      z.string().parse(42);
    },
    () => undefined,
  ])(
    'does not misclassify provider Zod errors or unserializable output as 400',
    async (provide) => {
      const onProblem = vi.fn();
      const operation = createValidatedOperation({
        operation: 'read',
        successStatus: 200,
        contract: {
          request: {},
          responses: { 200: { content: { 'application/json': { schema: z.unknown() } } } },
        },
        provide,
        onProblem,
      });
      const response = await operation(new Request('https://example.test/'));
      expect(response.status).toBe(500);
      expect(onProblem).toHaveBeenCalledTimes(1);
    },
  );

  test('unexpected input-schema exceptions are internal errors, not invalid client input', async () => {
    const provide = vi.fn();
    const operation = createValidatedOperation({
      operation: 'read',
      successStatus: 200,
      contract: {
        ...contract,
        request: {
          query: z.object({}).transform(() => {
            throw new Error('private schema bug');
          }),
        },
      },
      provide,
    });
    const response = await operation(new Request('https://example.test/'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private');
    expect(provide).not.toHaveBeenCalled();
  });
});

test.each([
  ['{', 'application/json', 400],
  ['{}', 'application/json', 400],
  ['{}', 'text/plain', 415],
  ['x'.repeat(17), 'application/json', 413],
] as const)(
  'body failure %s %s stops the provider and reports once',
  async (body, type, status) => {
    const provide = vi.fn();
    const onProblem = vi.fn();
    const operation = createValidatedOperation({
      operation: 'create',
      successStatus: 200,
      contract: {
        ...contract,
        request: {
          body: {
            required: true,
            content: { 'application/json': { schema: z.object({ value: z.number() }) } },
          },
        },
      },
      bodyLimits: { maxBytes: 16, timeoutMs: 1000 },
      provide,
      onProblem,
    });
    const response = await operation(
      new Request('https://example.test/', {
        method: 'POST',
        headers: { 'content-type': type },
        body,
      }),
    );
    expect(response.status).toBe(status);
    expect(provide).not.toHaveBeenCalled();
    expect(onProblem).toHaveBeenCalledTimes(1);
  },
);
