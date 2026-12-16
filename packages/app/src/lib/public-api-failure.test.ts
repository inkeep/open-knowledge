import {
  classifyPublicApiError,
  createPublicApiClient,
  listPublicApiProcedures,
  type PublicApiClient,
  publicApiCallNotSent,
  publicApiContract,
  publicApiScopeEnded,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test, vi } from 'vitest';
import {
  describePublicApiFailure,
  publicApiCall,
  publicApiFailureReason,
  publicApiWriteDidNotApply,
  subscribeUnreadablePublicApiAnswers,
  thrownAsLostConnection,
  thrownWriteMayHaveApplied,
  warnUnreadablePublicApiResponse,
} from './public-api-failure';

function selectPath(path: readonly string[]): (api: PublicApiClient) => unknown {
  return (api) => path.reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], api);
}

const procedures = listPublicApiProcedures(publicApiContract).map((entry) => ({
  name: entry.path.join('.'),
  select: selectPath(entry.path),
  effect: entry.meta.effect,
}));

describe('a public API call takes its effect from the contract', () => {
  test.each(procedures.filter((entry) => entry.effect !== 'read'))(
    'treats $name ($effect) as a write, so an answer that may have applied is unconfirmed',
    ({ name, select }) => {
      const call = publicApiCall(select);

      expect(call.procedure).toBe(name);
      expect(call.effect).toBe('write');
      expect(
        publicApiFailureReason({ source: 'transport', kind: 'timeout' }, new Map(), call),
      ).toBe('unconfirmed');
      expect(publicApiFailureReason({ source: 'api', kind: 'internal' }, new Map(), call)).toBe(
        'unconfirmed',
      );
    },
  );

  test.each(procedures.filter((entry) => entry.effect === 'read'))(
    'treats $name as a read, so a timeout is a failure to reach the API',
    ({ name, select }) => {
      const call = publicApiCall(select);

      expect(call.procedure).toBe(name);
      expect(call.effect).toBe('read');
      expect(
        publicApiFailureReason({ source: 'transport', kind: 'timeout' }, new Map(), call),
      ).toBe('unreachable');
    },
  );
});

describe('a public API call runs the procedure it names', () => {
  test('hands the caller the procedure its descriptor was built from, and nothing else', () => {
    const update = publicApiCall((api) => api.me.settings.update);
    const get = async () => 'read';
    const write = async () => 'written';
    const client = { me: { settings: { get, update: write } } } as unknown as PublicApiClient;

    expect(update.effect).toBe('write');
    expect(update.select(client)).toBe(write);
  });

  test('refuses a selector that does not name a procedure of the contract', () => {
    expect(() => publicApiCall((api) => api.me.settings)).toThrow(
      'A public API call must name one contract procedure.',
    );
  });
});

describe('publicApiFailureReason', () => {
  const update = publicApiCall((api) => api.me.settings.update);

  test('never reads a failure the client raised before sending as possibly applied', () => {
    expect(publicApiFailureReason({ source: 'client', kind: 'internal' }, new Map(), update)).toBe(
      'request-failed',
    );
  });

  test('reads a gateway answer as a gateway failure, never as an API verdict', () => {
    const read = publicApiCall((api) => api.me.settings.get);

    expect(publicApiFailureReason({ source: 'gateway', kind: 'timeout' }, new Map(), read)).toBe(
      'gateway',
    );
  });
});

describe('answers this build cannot read', () => {
  test('each one reaches the subscribers until they unsubscribe', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const heard = vi.fn();
      const unsubscribe = subscribeUnreadablePublicApiAnswers(heard);

      warnUnreadablePublicApiResponse('file-tree', 'documents.list', 200, ['items']);
      unsubscribe();
      warnUnreadablePublicApiResponse('file-tree', 'documents.list', 200, ['items']);

      expect(heard).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

test('an API request body over the server limit is refused before the operation runs', () => {
  expect(
    publicApiWriteDidNotApply({
      source: 'api',
      kind: 'payload-too-large',
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
      defined: false,
      data: undefined,
    }),
  ).toBe(true);
});

test.each([
  ['TIMEOUT', 408, 'timeout', false],
  ['BAD_GATEWAY', 502, 'unavailable', false],
  ['SERVICE_UNAVAILABLE', 503, 'unavailable', true],
  ['GATEWAY_TIMEOUT', 504, 'timeout', false],
] as const)('checks whether %s rules out a committed write', (code, status, kind, refused) => {
  expect(
    publicApiWriteDidNotApply({
      source: 'api',
      kind,
      code,
      status,
      defined: true,
      data: undefined,
    }),
  ).toBe(refused);
});

describe('a write that threw before any answer', () => {
  test('only a confirmed unsent write lets a retry discard its key', () => {
    expect(
      publicApiWriteDidNotApply(classifyPublicApiError(publicApiCallNotSent(new Error('offline')))),
    ).toBe(true);
    expect(publicApiWriteDidNotApply(classifyPublicApiError(new Error('unexpected')))).toBe(false);
    expect(
      publicApiWriteDidNotApply(classifyPublicApiError(new TypeError('Failed to fetch'))),
    ).toBe(false);
  });

  test('may have applied when the request could have reached the server', () => {
    expect(thrownWriteMayHaveApplied(new TypeError('Failed to fetch'))).toBe(true);
    expect(thrownWriteMayHaveApplied(new DOMException('timed out', 'TimeoutError'))).toBe(true);
  });

  test('did not apply when it was never sent', () => {
    expect(thrownWriteMayHaveApplied(publicApiCallNotSent(new Error('offline')))).toBe(false);
    expect(thrownWriteMayHaveApplied(publicApiCallNotSent(new TypeError('Failed to fetch')))).toBe(
      false,
    );
  });

  test('is a failure, not an unknown outcome, for an error that is not a lost connection or a timeout', () => {
    expect(thrownWriteMayHaveApplied(new Error('Internal Server Error'))).toBe(false);
  });
});

describe('a write that threw because the connection was lost', () => {
  test('is a failed fetch', () => {
    expect(thrownAsLostConnection(new TypeError('Failed to fetch'))).toBe(true);
  });

  test('is not a request the brain change cut, a timeout, an abort or another error', () => {
    expect(thrownAsLostConnection(publicApiScopeEnded(new DOMException('cut', 'AbortError')))).toBe(
      false,
    );
    expect(thrownAsLostConnection(new DOMException('timed out', 'TimeoutError'))).toBe(false);
    expect(thrownAsLostConnection(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(thrownAsLostConnection(new Error('Internal Server Error'))).toBe(false);
  });
});

describe('a failed public API read described for a log line', () => {
  function answering(answer: () => Response | Promise<Response>) {
    return createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: async () => answer(),
    });
  }

  async function workspaceListFailure(answer: () => Response | Promise<Response>) {
    return answering(answer)
      .workspaces.list({})
      .then(
        () => expect.unreachable('the read should fail'),
        (error: unknown) => error,
      );
  }

  test('names the status, code, message and problem type of an authorization outage', async () => {
    const error = await workspaceListFailure(() =>
      Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Authorization is unavailable',
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        { status: 503, headers: { 'retry-after': '2' } },
      ),
    );

    const described = describePublicApiFailure(error);

    expect(described).toEqual({
      kind: 'unavailable',
      source: 'api',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      problemType: 'urn:openknowledge:error:api-unavailable',
      reason: null,
      error: {
        name: 'ORPCError',
        message: 'Authorization is unavailable',
        stack: expect.stringContaining('Authorization is unavailable'),
      },
    });
    expect(JSON.parse(JSON.stringify(described))).toEqual(described);
  });

  test('names the reason a refusal gives, even one the contract does not declare', async () => {
    const error = await workspaceListFailure(() =>
      Response.json(
        {
          code: 'CONFLICT',
          message: 'This request was made for a different account.',
          data: { reason: 'principal_mismatch', type: 'urn:openknowledge:error:conflict' },
        },
        { status: 409 },
      ),
    );

    expect(describePublicApiFailure(error)).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      problemType: 'urn:openknowledge:error:conflict',
      reason: 'principal_mismatch',
    });
  });

  test('leaves out a reason or problem type that is free text rather than a short token', async () => {
    const error = await workspaceListFailure(() =>
      Response.json(
        {
          code: 'CONFLICT',
          message: 'Refused',
          data: { reason: 'refused for notes/private plan.md', type: 'x'.repeat(65) },
        },
        { status: 409 },
      ),
    );

    expect(describePublicApiFailure(error)).toMatchObject({
      status: 409,
      problemType: null,
      reason: null,
    });
  });

  test('describes a read that got no answer as a transport failure with no status', async () => {
    const error = await workspaceListFailure(() => {
      throw new TypeError('Failed to fetch');
    });

    expect(describePublicApiFailure(error)).toEqual({
      kind: 'network',
      source: 'transport',
      status: null,
      code: null,
      problemType: null,
      reason: null,
      error: { name: 'TypeError', message: 'Failed to fetch', stack: expect.any(String) },
    });
  });
});

describe('a change answered 503 under a code this build does not know', () => {
  async function laterOutage(): Promise<unknown> {
    return createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://app.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json(
          { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
          { status: 503 },
        ),
    })
      .brains.files.import({
        brainId: 'brain-one',
        path: 'notes/plan.md',
        base64: 'IyBQbGFu',
        idempotencyKey: '4ce02547-1d9b-4f47-8e8c-002c3b2e31fd',
      })
      .then(
        () => expect.unreachable('the change should fail'),
        (error: unknown) => error,
      );
  }

  test('may have applied, so a recovery import does not resend it under a new key', async () => {
    const error = await laterOutage();
    expect(publicApiWriteDidNotApply(classifyPublicApiError(error))).toBe(false);
    expect(thrownWriteMayHaveApplied(error)).toBe(true);
    expect(
      publicApiFailureReason(
        classifyPublicApiError(error),
        new Map(),
        publicApiCall((api) => api.brains.files.import),
      ),
    ).toBe('unconfirmed');
  });
});
