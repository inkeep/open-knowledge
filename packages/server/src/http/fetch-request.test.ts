import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { z } from 'zod';
import { apiValidationResponses, validateApiRequest } from './fetch-request.ts';

const bodyContract = {
  body: {
    required: true,
    content: { 'application/json': { schema: z.object({ value: z.number() }) } },
  },
} as const;

function jsonRequest(body: BodyInit, headers?: HeadersInit, signal?: AbortSignal) {
  return new Request('https://example.test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal,
    duplex: 'half',
  } as RequestInit);
}

function streamingBody() {
  const cancel = vi.fn();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel,
  });
  return {
    stream,
    cancel,
    enqueue(text: string) {
      controller.enqueue(new TextEncoder().encode(text));
    },
  };
}

describe('API request models', () => {
  test('parses every declared target and preserves transformed output types', async () => {
    const result = await validateApiRequest(
      {
        params: z.object({ id: z.string().transform(Number) }),
        query: z.object({ tag: z.array(z.string()), page: z.coerce.number().default(1) }),
        headers: z.object({ 'x-count': z.string().transform(async (value) => Number(value)) }),
        body: {
          required: true,
          content: {
            'application/json': { schema: z.object({ value: z.string().transform(Number) }) },
          },
        },
      },
      new Request('https://example.test/?tag=one&tag=two', {
        method: 'POST',
        headers: { 'x-count': '4', 'content-type': 'application/json' },
        body: '{"value":"5"}',
      }),
      { id: '3' },
    );
    expect(result.success).toBe(true);
    if (!result.success) throw result.problem;
    expectTypeOf(result.value.params.id).toEqualTypeOf<number>();
    expectTypeOf(result.value.body.value).toEqualTypeOf<number>();
    expectTypeOf(result.value.headers['x-count']).toEqualTypeOf<number>();
    expect(result.value).toEqual({
      params: { id: 3 },
      query: { tag: ['one', 'two'], page: 1 },
      headers: { 'x-count': 4 },
      body: { value: 5 },
    });
  });

  test.each(['params', 'query', 'headers'] as const)(
    'rejects invalid %s without parsing a body',
    async (target) => {
      const result = await validateApiRequest(
        { [target]: z.object({ missing: z.string() }) },
        new Request('https://example.test/'),
        {},
      );
      expect(result).toMatchObject({
        success: false,
        problem: { status: 400, detail: `Request ${target} does not match its schema.` },
      });
    },
  );

  test('retains ignored config query semantics and does not consume undeclared bodies', async () => {
    const request = jsonRequest('{"value":1}');
    const result = await validateApiRequest({ query: z.object({}) }, request, {});
    expect(result).toEqual({ success: true, value: { query: {} } });
    expect(request.bodyUsed).toBe(false);
    await request.body?.cancel();
  });

  test('does not conflate optional absence, required absence, empty JSON and JSON null', async () => {
    const request = () => new Request('https://example.test/', { method: 'POST' });
    const optional = {
      body: { content: { 'application/json': { schema: z.object({ value: z.number() }) } } },
    };
    const parsed = await validateApiRequest(optional, request(), {});
    expect(parsed).toEqual({ success: true, value: {} });
    if (parsed.success)
      expectTypeOf(parsed.value.body).toEqualTypeOf<{ value: number } | undefined>();
    expect(await validateApiRequest(bodyContract, request(), {})).toMatchObject({
      problem: { status: 400 },
    });
    for (const text of ['', 'null', '{"value":"wrong"}', '{']) {
      expect(await validateApiRequest(bodyContract, jsonRequest(text), {})).toMatchObject({
        problem: { status: 400 },
      });
    }
    expect(
      await validateApiRequest(
        { body: { required: true, content: { 'application/json': { schema: z.null() } } } },
        jsonRequest('null'),
        {},
      ),
    ).toMatchObject({ success: true, value: { body: null } });
  });

  test.each(['application/json; charset=utf-8', 'Application/Problem+JSON'])(
    'accepts JSON media type %s',
    async (type) => {
      expect(
        await validateApiRequest(
          bodyContract,
          jsonRequest('{"value":1}', { 'content-type': type }),
          {},
        ),
      ).toMatchObject({ success: true });
    },
  );

  test('rejects invalid UTF-8 instead of silently replacing bytes', async () => {
    expect(
      await validateApiRequest(bodyContract, jsonRequest(new Uint8Array([0xff])), {}),
    ).toMatchObject({ problem: { status: 400 } });
  });

  test.each([
    ['text/plain', undefined, 415],
    ['text/application/json', undefined, 415],
    ['application/json', '100', 413],
  ] as const)('cancels and unlocks rejected body %s %s', async (type, length, status) => {
    const source = streamingBody();
    const request = jsonRequest(source.stream, {
      'content-type': type,
      ...(length ? { 'content-length': length } : {}),
    });
    expect(
      await validateApiRequest(bodyContract, request, {}, { maxBytes: 16, timeoutMs: 1000 }),
    ).toMatchObject({ problem: { status } });
    expect(source.cancel).toHaveBeenCalledTimes(1);
    expect(request.body?.locked).toBe(false);
  });

  test('counts actual chunk bytes even when Content-Length understates the body', async () => {
    const source = streamingBody();
    source.enqueue('{"value":');
    source.enqueue('12345678901234567890');
    const request = jsonRequest(source.stream, { 'content-length': '1' });
    expect(
      await validateApiRequest(bodyContract, request, {}, { maxBytes: 16, timeoutMs: 1000 }),
    ).toMatchObject({ problem: { status: 413 } });
    expect(source.cancel).toHaveBeenCalledTimes(1);
    expect(request.body?.locked).toBe(false);
  });

  test('times out a stalled read, cancels it, unlocks it and clears its timer', async () => {
    vi.useFakeTimers();
    try {
      const source = streamingBody();
      const request = jsonRequest(source.stream);
      const pending = validateApiRequest(
        bodyContract,
        request,
        {},
        { maxBytes: 16, timeoutMs: 30 },
      );
      await vi.advanceTimersByTimeAsync(30);
      expect(await pending).toMatchObject({ problem: { status: 408 } });
      expect(source.cancel).toHaveBeenCalledTimes(1);
      expect(request.body?.locked).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('aborts a pending read without leaking its timer or lock', async () => {
    const source = streamingBody();
    const controller = new AbortController();
    const request = jsonRequest(source.stream, {}, controller.signal);
    const pending = validateApiRequest(
      bodyContract,
      request,
      {},
      { maxBytes: 16, timeoutMs: 1000 },
    );
    controller.abort(new Error('private abort reason'));
    expect(await pending).toMatchObject({ problem: { status: 400 } });
    expect(source.cancel).toHaveBeenCalledTimes(1);
    expect(request.body?.locked).toBe(false);
  });

  test('distinguishes thrown schema bugs from ordinary validation rejection', async () => {
    await expect(
      validateApiRequest(
        {
          query: z.object({}).transform(() => {
            throw new Error('schema bug');
          }),
        },
        new Request('https://example.test/'),
        {},
      ),
    ).rejects.toThrow('schema bug');
  });

  test('derives documented validation failures from the declared body contract', () => {
    expect(Object.keys(apiValidationResponses({}))).toEqual(['400', '500']);
    expect(Object.keys(apiValidationResponses(bodyContract))).toEqual([
      '400',
      '408',
      '413',
      '415',
      '500',
    ]);
  });
});
