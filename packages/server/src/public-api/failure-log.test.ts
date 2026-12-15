import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge/hash-util';
import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { type Context, implement, ORPCError } from '@orpc/server';
import { beforeEach, expect, test } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { brainOwnership } from './brain-ownership.ts';
import {
  createPublicApiPolicyHandler,
  logPublicApiFailure,
  publicApiFailureCause,
  publicApiFailureRecord,
  publicApiFaultCause,
} from './handler.ts';

const SENTINEL = 'SENTINEL-failure-log';
const FAIL_SITE = expect.stringMatching(/^fail \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/);
const logged: { level: string; data: unknown }[] = [];

beforeEach(() => {
  logged.length = 0;
  const record = (name: string, level: string) => (data: unknown) => {
    if (name === 'public-api') logged.push({ level, data });
  };
  setRuntimeLoggerFactory((name) => ({
    error: record(name, 'error'),
    warn: record(name, 'warn'),
    info: record(name, 'info'),
    debug: record(name, 'debug'),
  }));
});

function fail(context: Context, code = 'INTERNAL_SERVER_ERROR', status = 500) {
  logPublicApiFailure({
    procedure: 'brains.search',
    code,
    status,
    cause: new Error(SENTINEL),
    context,
  });
}

function requestWithId(requestId: string): Request {
  return new Request('http://127.0.0.1/v1/brains/local/search', {
    headers: { 'x-request-id': requestId },
  });
}

test('logs the request id a host carries in its context ahead of the request header', () => {
  fail({ requestId: 'host-assigned.1', request: requestWithId('inbound-1') });
  expect(logged).toStrictEqual([
    {
      level: 'error',
      data: {
        procedure: 'brains.search',
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
        requestId: 'host-assigned.1',
        cause: { name: 'Error', stack: FAIL_SITE },
      },
    },
  ]);
});

test('a failure without a cause has no cause fields, and one with a cause keeps them', () => {
  for (const cause of [undefined, null, 'refused']) {
    logPublicApiFailure({
      procedure: undefined,
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      cause,
      context: { requestId: 'no-cause-1' },
    });
  }
  expect(logged.map((entry) => entry.data)).toStrictEqual([
    { procedure: undefined, code: 'SERVICE_UNAVAILABLE', status: 503, requestId: 'no-cause-1' },
    {
      procedure: undefined,
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      requestId: 'no-cause-1',
      cause: { name: 'object' },
    },
    {
      procedure: undefined,
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      requestId: 'no-cause-1',
      cause: { name: 'string' },
    },
  ]);
});

test('falls back to the request header when the context id is not a valid request id', () => {
  fail({ requestId: `has spaces ${SENTINEL}`, request: requestWithId('inbound-1') });
  expect(logged.map((entry) => entry.data)).toMatchObject([{ requestId: 'inbound-1' }]);
});

test('omits the request id when neither the context nor the request carries a valid one', () => {
  fail({ requestId: 42, request: requestWithId('a'.repeat(129)) });
  expect(logged.map((entry) => entry.data)).toStrictEqual([
    {
      procedure: 'brains.search',
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
      cause: { name: 'Error', stack: FAIL_SITE },
    },
  ]);
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('carries the first errno-style code found under the cause, never a message', () => {
  const settingsWrite = new ORPCError('SERVICE_UNAVAILABLE', {
    cause: { code: 'WRITE_ERROR', detail: `Could not write ${SENTINEL}` },
  });
  const nested = new Error(SENTINEL, {
    cause: new Error(SENTINEL, { cause: Object.assign(new Error(SENTINEL), { code: 'EACCES' }) }),
  });
  const direct = Object.assign(new Error(SENTINEL), { code: 'ENOENT' });
  for (const cause of [settingsWrite, nested, direct]) {
    logPublicApiFailure({
      procedure: 'me.settings.update',
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      cause,
      context: {},
    });
  }
  expect(logged.map((entry) => (entry.data as { cause: unknown }).cause)).toStrictEqual([
    { name: 'ORPCError', code: 'WRITE_ERROR' },
    { name: 'Error', code: 'EACCES' },
    { name: 'Error', code: 'ENOENT' },
  ]);
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('bounds a cause code with core boundedCauseCode, the rule for every client-visible code', () => {
  const codes = [
    'LOCK_TIMEOUT',
    'ERR_HTTP_REQUEST_TIMEOUT',
    'enoent',
    'SqliteBusy',
    `E${'X'.repeat(32)}`,
  ];
  for (const code of codes) {
    logPublicApiFailure({
      procedure: 'brains.search',
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      cause: Object.assign(new Error(SENTINEL), { code }),
      context: {},
    });
  }
  expect(logged.map((entry) => (entry.data as { cause: { code?: string } }).cause.code)).toEqual([
    'LOCK_TIMEOUT',
    'ERR_HTTP_REQUEST_TIMEOUT',
    undefined,
    undefined,
    undefined,
  ]);
});

test('skips codes that are not errno-style and stops on a cause cycle', () => {
  const cyclic: { code: number; cause?: unknown } = { code: 5 };
  cyclic.cause = cyclic;
  const prose = new Error(SENTINEL, {
    cause: Object.assign(new Error(SENTINEL), { code: `failed reading ${SENTINEL}` }),
  });
  const deep = [...Array(12).keys()].reduce<unknown>(
    (cause) => new Error(SENTINEL, { cause }),
    Object.assign(new Error(SENTINEL), { code: 'EDEEP' }),
  );
  for (const cause of [new ORPCError('INTERNAL_SERVER_ERROR'), cyclic, prose, deep]) {
    logPublicApiFailure({
      procedure: 'brains.search',
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
      cause,
      context: {},
    });
  }
  expect(logged.map((entry) => (entry.data as { cause: unknown }).cause)).toStrictEqual([
    { name: 'ORPCError', stack: expect.any(String) },
    { name: 'object' },
    { name: 'Error', stack: expect.any(String) },
    { name: 'Error', stack: expect.any(String) },
  ]);
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('carries the bounded fields a host adds beside the shared record', () => {
  logPublicApiFailure(
    {
      procedure: undefined,
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      cause: Object.assign(new Error(SENTINEL), { status: 503 }),
      context: { requestId: 'host-fields.1' },
    },
    {
      route: '/v1/brains/{brainId}/settings',
      stage: 'output-authorization',
      upstreamStatus: 503,
      error_kind: 'unknown',
    },
  );
  expect(logged).toStrictEqual([
    {
      level: 'error',
      data: {
        procedure: undefined,
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        requestId: 'host-fields.1',
        cause: { name: 'Error' },
        route: '/v1/brains/{brainId}/settings',
        stage: 'output-authorization',
        upstreamStatus: 503,
        error_kind: 'unknown',
      },
    },
  ]);
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('logs a client that closed the request at info', () => {
  fail({ requestId: 'host-assigned.2' }, 'CLIENT_CLOSED_REQUEST', 499);
  expect(logged.map((entry) => entry.level)).toEqual(['info']);
});

function causeStack(cause: unknown, code = 'INTERNAL_SERVER_ERROR'): unknown {
  logged.length = 0;
  logPublicApiFailure({ procedure: 'brains.search', code, status: 500, cause, context: {} });
  const [entry] = logged;
  if (entry === undefined) throw new Error('nothing was logged');
  return (entry.data as { cause: { stack?: unknown } }).cause.stack;
}

function throwAtTheSite(): never {
  throw new Error(`token ${SENTINEL}\n    at leak (/Users/someone/${SENTINEL}.ts:1:1)`);
}

function caught(run: () => never): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
}

test('locates a masked fault by its throw site and never by its message', () => {
  const stack = causeStack(caught(throwAtTheSite));
  expect(stack).toEqual(
    expect.stringMatching(/^throwAtTheSite \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/),
  );
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
  expect(JSON.stringify(logged)).not.toContain('/Users/');
});

test('still locates a fault whose name changed after the throw', () => {
  const error = caught(throwAtTheSite) as Error;
  error.name = 'RenamedError';
  expect(causeStack(error)).toEqual(expect.stringMatching(/^throwAtTheSite \(/));
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('carries no locator when the message changed after the stack was formatted', () => {
  const error = caught(throwAtTheSite) as Error;
  expect(error.stack).toContain(SENTINEL);
  error.message = 'rewritten';
  expect(causeStack(error)).toBeUndefined();
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

function syntheticStack(frames: number, caller: string, directory: string): Error {
  const lines = Array.from(
    { length: frames },
    (_, index) => `    at ${caller}${index} (/srv/${directory}/frame${index}.ts:${index + 1}:7)`,
  );
  return Object.assign(new Error('x'), { stack: ['Error: x', ...lines].join('\n') });
}

test('keeps at most five frames, each reduced to its caller and file:line:column', () => {
  expect(causeStack(syntheticStack(12, 'step', 'app/src'))).toBe(
    [0, 1, 2, 3, 4].map((index) => `step${index} (src/frame${index}.ts:${index + 1}:7)`).join('\n'),
  );
});

test('stops adding frames before the locator passes 512 characters', () => {
  const caller = 'c'.repeat(79);
  const directory = 'd'.repeat(100);
  const frame = (index: number) =>
    `${caller}${index} (${directory}/frame${index}.ts:${index + 1}:7)`;
  const stack = causeStack(syntheticStack(5, caller, directory));
  expect(stack).toBe([0, 1].map(frame).join('\n'));
  expect(String(stack).length).toBeLessThanOrEqual(512);
});

test('carries no locator for a fault that is not an internal error', () => {
  expect(causeStack(caught(throwAtTheSite), 'SERVICE_UNAVAILABLE')).toBeUndefined();
});

function loggedCause(cause: unknown, code = 'INTERNAL_SERVER_ERROR'): unknown {
  logged.length = 0;
  logPublicApiFailure({ procedure: 'brains.get', code, status: 500, cause, context: {} });
  const [entry] = logged;
  if (entry === undefined) throw new Error('nothing was logged');
  return (entry.data as { cause: unknown }).cause;
}

function frameless(message: string): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}`;
  return error;
}

test.each([
  [
    `Cannot perform I/O on behalf of a different request. I/O objects (such as streams, request/response bodies, and others) created in the context of one request handler cannot be accessed from a different request's handler. This is a limitation of Cloudflare Workers which allows us to improve overall performance. (I/O type: ${SENTINEL})`,
    'cross-request-io',
  ],
  ['Network connection lost.', 'network-connection-lost'],
  ['The socket connection is closed or was already taken.', 'socket-closed'],
  [
    "The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response. Refer to: https://developers.cloudflare.com/workers/observability/errors/",
    'request-hung',
  ],
  [`internal error; reference = ${SENTINEL}`, 'cloudflare-internal'],
])(
  'names the runtime failure behind a frameless fault without its message: %s',
  (message, runtime) => {
    expect(loggedCause(frameless(message))).toStrictEqual({ name: 'Error', runtime });
    expect(JSON.stringify(logged)).not.toContain(SENTINEL);
  },
);

test('names the version-skew TypeError workerd raises for a missing RPC method', () => {
  const missing = new TypeError(`The RPC receiver does not implement the method "${SENTINEL}".`);
  missing.stack = `TypeError: ${missing.message}`;
  expect(loggedCause(missing)).toStrictEqual({ name: 'TypeError', runtime: 'rpc-method-missing' });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('names a runtime failure found down the cause chain, on any answer', () => {
  const wrapped = new Error(SENTINEL, { cause: frameless('Network connection lost.') });
  wrapped.name = 'DatabaseAcquisitionError';
  expect(loggedCause(wrapped, 'SERVICE_UNAVAILABLE')).toStrictEqual({
    name: 'DatabaseAcquisitionError',
    runtime: 'network-connection-lost',
  });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('digests the message of an unrecognized frameless fault so recurrences group without the text', () => {
  const first = loggedCause(frameless(`${SENTINEL} on attempt 3 of 5`));
  const sameShape = loggedCause(frameless(`${SENTINEL} on attempt 4 of 5`));
  const other = loggedCause(frameless(`${SENTINEL} elsewhere`));
  expect(first).toStrictEqual({
    name: 'Error',
    messageDigest: expect.stringMatching(/^[0-9a-f]{8}$/),
  });
  expect(sameShape).toStrictEqual(first);
  expect(other).not.toStrictEqual(first);
  expect(first).toHaveProperty('messageDigest', fnv1aDigest(`${SENTINEL} on attempt 0 of 0`));
  expect(loggedCause(frameless(`${SENTINEL} on attempt 12 of 305`))).toStrictEqual(first);
  expect(JSON.stringify([first, sameShape, other])).not.toContain(SENTINEL);
});

test('digests a frameless fault an ORPCError wraps, even when the wrapper itself locates', () => {
  const cause = loggedCause(
    new ORPCError('INTERNAL_SERVER_ERROR', { cause: frameless(`${SENTINEL} under a wrapper`) }),
  );
  expect(cause).toStrictEqual({
    name: 'Error',
    stack: expect.any(String),
    messageDigest: fnv1aDigest(`${SENTINEL} under a wrapper`),
  });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('counts the frames of an empty-message fault that nothing else identifies, and keeps its runtime flags', () => {
  expect(loggedCause(frameless(''))).toStrictEqual({ name: 'Error', frames: 0 });
  expect(
    loggedCause(Object.assign(frameless(''), { retryable: true, remote: false, hint: SENTINEL })),
  ).toStrictEqual({ name: 'Error', frames: 0, retryable: true, remote: false });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
  const unlocatable = Object.assign(new Error(''), {
    stack: 'Error\n    at <anonymous>\n    at async Promise.all (index 0)',
  });
  expect(loggedCause(unlocatable)).toStrictEqual({ name: 'Error', frames: 2 });
  const stackless = new Error('');
  Reflect.deleteProperty(stackless, 'stack');
  expect(loggedCause(stackless)).toStrictEqual({ name: 'Error' });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('digests the first message down the cause chain when the fault itself has none', () => {
  const first = Object.assign(frameless(`${SENTINEL} 42 deep`), {
    cause: frameless(`${SENTINEL} deepest`),
  });
  const wrapper = Object.assign(frameless(''), { cause: { reason: SENTINEL, cause: first } });
  expect(loggedCause(wrapper)).toStrictEqual({
    name: 'Error',
    messageDigest: fnv1aDigest(`${SENTINEL} 0 deep`),
  });
  expect(JSON.stringify(logged)).not.toContain(SENTINEL);
});

test('digests no fault that a throw site or a code already identifies, nor one outside an internal error', () => {
  expect(loggedCause(caught(throwAtTheSite))).not.toHaveProperty('messageDigest');
  expect(loggedCause(Object.assign(frameless(SENTINEL), { code: 'ECONNRESET' }))).toStrictEqual({
    name: 'Error',
    code: 'ECONNRESET',
  });
  expect(loggedCause(frameless(SENTINEL), 'SERVICE_UNAVAILABLE')).toStrictEqual({ name: 'Error' });
});

function busyCause(): Error {
  return new Error(SENTINEL, {
    cause: Object.assign(new Error(SENTINEL), { code: 'SQLITE_BUSY' }),
  });
}

test('publicApiFailureCause gives the cause detail of the record for the code it is given', () => {
  const cause = busyCause();
  expect(publicApiFailureCause(cause, 'INTERNAL_SERVER_ERROR')).toStrictEqual({
    name: 'Error',
    code: 'SQLITE_BUSY',
    stack: expect.stringMatching(/^busyCause \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/),
  });
  for (const code of ['SERVICE_UNAVAILABLE', 'CLIENT_CLOSED_REQUEST', 'BAD_REQUEST'] as const) {
    expect(publicApiFailureCause(cause, code)).toStrictEqual({
      name: 'Error',
      code: 'SQLITE_BUSY',
    });
  }
  expect(publicApiFailureCause('boom', 'INTERNAL_SERVER_ERROR')).toStrictEqual({ name: 'string' });
  for (const [code, status] of [
    ['INTERNAL_SERVER_ERROR', 500],
    ['SERVICE_UNAVAILABLE', 503],
    ['CLIENT_CLOSED_REQUEST', 499],
  ] as const) {
    const record = publicApiFailureRecord({ procedure: 'p', code, status, cause, context: {} });
    expect(record.cause).toStrictEqual(publicApiFailureCause(cause, code));
  }
  expect(JSON.stringify(publicApiFailureCause(cause, 'INTERNAL_SERVER_ERROR'))).not.toContain(
    SENTINEL,
  );
});

const search = implement({ brains: { search: publicApiContract.brains.search } }).$context<{
  requestId: string;
}>();
const searchAuthorization = search.middleware(({ next }) => next());
const failingSearch = search.router({
  brains: {
    search: search
      .use(searchAuthorization)
      .use(brainOwnership({ projectId: 'local' }))
      .brains.search.handler(() => {
        throw new Error(SENTINEL);
      }),
  },
});

function searchRequest(): Request {
  return new Request('http://127.0.0.1/v1/brains/local/search', {
    method: 'QUERY',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'alpha' }),
  });
}

const SEARCH_SITE = expect.stringMatching(
  /^[\w.]+ \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/,
);

const MASKED = {
  status: 500,
  body: {
    defined: true,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal Server Error',
    data: {
      instance: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      type: 'urn:openknowledge:error:internal',
    },
  },
};

async function maskedInstance(response: Response | undefined): Promise<string> {
  const body = (await response?.json()) as { data: { instance: string } };
  expect({ status: response?.status, body }).toEqual(MASKED);
  return body.data.instance;
}

test('a handler given no sink logs its failures through the module logger', async () => {
  const response = await createPublicApiPolicyHandler(failingSearch, {
    authorization: searchAuthorization,
  }).handle(searchRequest(), { requestId: 'default-sink.1' });
  const instance = await maskedInstance(response);
  expect(logged).toStrictEqual([
    {
      level: 'error',
      data: {
        procedure: 'brains.search',
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
        requestId: 'default-sink.1',
        instance,
        cause: { name: 'Error', stack: SEARCH_SITE },
      },
    },
  ]);
});

test.each([
  {
    outcome: 'throws',
    name: 'TypeError',
    onFailure: () => {
      throw new TypeError(SENTINEL);
    },
  },
  {
    outcome: 'rejects',
    name: 'RangeError',
    onFailure: async () => {
      throw new RangeError(SENTINEL);
    },
  },
])(
  'a sink that $outcome keeps the response and logs the failure it dropped',
  async ({ name, onFailure }) => {
    const response = await createPublicApiPolicyHandler(failingSearch, {
      authorization: searchAuthorization,
      onFailure,
    }).handle(searchRequest(), { requestId: 'sink-failure.1' });
    const instance = await maskedInstance(response);
    await expect.poll(() => logged.length).toBe(1);
    expect(logged).toStrictEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.search',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: 'sink-failure.1',
          instance,
          cause: { name: 'Error', stack: SEARCH_SITE },
          sinkError: { name },
        },
      },
    ]);
    expect(JSON.stringify(logged)).not.toContain(SENTINEL);
  },
);

function defectCause(code: string): Error {
  return Object.assign(new Error(SENTINEL), { code });
}

test('publicApiFaultCause locates a fault no errno-style code attributes, and a Node.js ERR_ defect, for a service answer or none', () => {
  const site = expect.stringMatching(
    /^defectCause \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/,
  );
  for (const answered of [undefined, 'SERVICE_UNAVAILABLE', 'CONFLICT'] as const) {
    const label = String(answered);
    expect(publicApiFaultCause(busyCause(), answered), label).toStrictEqual({
      name: 'Error',
      code: 'SQLITE_BUSY',
    });
    expect(publicApiFaultCause(defectCause('ECONNRESET'), answered), label).toStrictEqual({
      name: 'Error',
      code: 'ECONNRESET',
    });
    expect(publicApiFaultCause(defectCause('ERR_INVALID_URL'), answered), label).toStrictEqual({
      name: 'Error',
      code: 'ERR_INVALID_URL',
      stack: site,
    });
    expect(publicApiFaultCause(caught(throwAtTheSite), answered), label).toStrictEqual({
      name: 'Error',
      stack: expect.stringMatching(
        /^throwAtTheSite \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/,
      ),
    });
    expect(publicApiFaultCause('boom', answered), label).toStrictEqual({ name: 'string' });
  }
  expect(
    JSON.stringify(publicApiFaultCause(defectCause('ERR_INVALID_URL'), undefined)),
  ).not.toContain(SENTINEL);
});

test('publicApiFaultCause names a client answer or a deadline expiry only, and always locates an internal error', () => {
  for (const answered of [
    'BAD_REQUEST',
    'PAYLOAD_TOO_LARGE',
    'CLIENT_CLOSED_REQUEST',
    'GATEWAY_TIMEOUT',
  ] as const)
    expect(publicApiFaultCause(caught(throwAtTheSite), answered), answered).toStrictEqual({
      name: 'Error',
    });
  expect(publicApiFaultCause(busyCause(), 'INTERNAL_SERVER_ERROR')).toStrictEqual({
    name: 'Error',
    code: 'SQLITE_BUSY',
    stack: expect.stringMatching(/^busyCause \(public-api\/failure-log\.test\.ts:\d+:\d+\)\n/),
  });
});

test('a failure record takes its cause rule from the host and answers an unregistered code as an internal error', () => {
  const failure = {
    procedure: 'p',
    code: 'SERVICE_UNAVAILABLE',
    status: 503,
    cause: caught(throwAtTheSite),
    context: {},
  };
  expect(publicApiFailureRecord(failure).cause).toStrictEqual({ name: 'Error' });
  expect(publicApiFailureRecord(failure, publicApiFaultCause).cause).toStrictEqual(
    publicApiFaultCause(failure.cause, 'SERVICE_UNAVAILABLE'),
  );
  expect(publicApiFailureRecord(failure, publicApiFaultCause).cause).toHaveProperty('stack');
  const teapot = { ...failure, code: 'TEAPOT', status: 500, cause: busyCause() };
  for (const rule of [publicApiFailureCause, publicApiFaultCause])
    expect(publicApiFailureRecord(teapot, rule).cause).toStrictEqual(
      rule(teapot.cause, 'INTERNAL_SERVER_ERROR'),
    );
  expect(publicApiFailureRecord(teapot).cause).toHaveProperty('stack');
});
