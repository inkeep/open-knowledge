import { ProblemTypeSchema } from '@inkeep/openknowledge-core';
import {
  createPublicApiClient,
  isErrorName,
  listPublicApiProcedures,
  OPERATION_REFUSAL_REASONS,
  PUBLIC_API_ERROR_STATUS_MAP,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { expect, onTestFinished, test, vi } from 'vitest';
import { apiCallFailed } from '../../../../server/src/mcp/brain/federated/relay.ts';
import { printBrainResult } from '../output.ts';
import { EXIT, exitForStatus } from './exit-codes.ts';
import { operationFailure } from './failure.ts';
import { createBrainCommand } from './index.ts';

function reply(
  status: number,
  body: unknown,
  type = 'application/json',
  headers: Record<string, string> = {},
): typeof fetch {
  return (async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': type, ...headers },
    })) as unknown as typeof fetch;
}

function answered(status: number, code: string): typeof fetch {
  return reply(status, { code, message: code });
}

function thrown(error: Error): typeof fetch {
  return (async () => {
    throw error;
  }) as unknown as typeof fetch;
}

async function apiError(
  fetchImpl: typeof fetch,
  name: string,
  input: unknown = { invitationId: 'i1' },
): Promise<unknown> {
  const entry = listPublicApiProcedures(publicApiContract).find(
    (procedure) => procedure.route.operationId === name,
  );
  if (entry === undefined) throw new Error(`no operation ${name}`);
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.test',
    token: async () => 'token',
    validation: 'except-outputs',
    fetch: fetchImpl,
  });
  const target = entry.path.reduce<object>(
    (node, key) => (node as Record<string, object>)[key] as object,
    client,
  ) as (input: unknown) => Promise<unknown>;
  try {
    await target(input);
  } catch (error) {
    return error;
  }
  throw new Error('the call did not fail');
}

function toolExit(error: unknown, read: boolean): number {
  return printBrainResult('projects', apiCallFailed(error, read), 'json', {
    out: () => {},
    err: () => {},
  });
}

const FAILURES: ReadonlyArray<readonly [string, () => typeof fetch, number, number]> = [
  ['unauthorized', () => answered(401, 'UNAUTHORIZED'), 69, 69],
  ['forbidden', () => answered(403, 'FORBIDDEN'), 65, 65],
  ['not found', () => answered(404, 'NOT_FOUND'), 64, 64],
  ['conflict', () => answered(409, 'CONFLICT'), 65, 65],
  ['precondition failed', () => answered(412, 'PRECONDITION_FAILED'), 65, 65],
  ['rate limited', () => answered(429, 'TOO_MANY_REQUESTS'), 75, 75],
  ['unavailable', () => answered(503, 'SERVICE_UNAVAILABLE'), 75, 75],
  ['storage full', () => answered(507, 'INSUFFICIENT_STORAGE'), 65, 65],
  ['internal', () => answered(500, 'INTERNAL_SERVER_ERROR'), 1, 1],
  ['api timeout', () => answered(504, 'GATEWAY_TIMEOUT'), 75, 69],
  ['transport timeout', () => thrown(new DOMException('slow', 'TimeoutError')), 75, 69],
  ['network', () => thrown(new TypeError('fetch failed')), 75, 69],
  ['gateway page', () => reply(200, '<html>sign in</html>', 'text/html'), 69, 69],
  [
    'saved before failing',
    () =>
      reply(503, {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Saved.',
        data: { reason: 'storage_error', committed: true },
      }),
    1,
    1,
  ],
  [
    'not supported',
    () =>
      reply(503, {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Not here.',
        data: { reason: 'not_supported' },
      }),
    65,
    65,
  ],
];

test.each(FAILURES)(
  'a %s failure exits and is coded the same from a tool command and from upload',
  async (_name, fetchImpl, readExit, writeExit) => {
    for (const [name, effect, read, expected] of [
      ['me_invitations_get', 'read', true, readExit],
      ['me_invitations_decline', 'write', false, writeExit],
    ] as const) {
      const error = await apiError(fetchImpl(), name);
      const operation = operationFailure(error, { effect });
      expect(operation.exit, `${effect} upload`).toBe(expected);
      expect(operation.detail?.retryable, `${effect} retryable`).toBe(expected === 75);
      expect(toolExit(error, read), `${effect} tool command`).toBe(expected);
      expect(operation.code, `${effect} code`).toBe(
        apiCallFailed(error, read).structuredContent.error.code,
      );
    }
  },
);

test('a refusal naming another brain exits 64 with its own name, and so does a 421 without its code', async () => {
  for (const [name, effect, read] of [
    ['me_invitations_get', 'read', true],
    ['me_invitations_decline', 'write', false],
  ] as const) {
    const error = await apiError(
      reply(421, {
        code: 'MISDIRECTED_REQUEST',
        message: 'This server serves another brain. Nothing ran.',
      }),
      name,
    );
    const failure = operationFailure(error, { effect });
    expect(failure).toMatchObject({ code: 'brain-mismatch', exit: EXIT.usage });
    expect(failure.detail?.retryable, effect).toBe(false);
    expect(failure.message, effect).not.toMatch(/try again|may already have been applied/i);
    expect(toolExit(error, read), effect).toBe(EXIT.usage);
  }
  expect(exitForStatus(421)).toBe(EXIT.usage);
});

test.each([
  ['a change Cloud saved before a later step failed', { reason: 'storage_error', committed: true }],
  [
    'an asset move that rewrote linking pages before it was refused',
    { reason: 'storage_error', assetPath: 'img/new.png', strandedDocs: ['notes/a'] },
  ],
])('%s exits 1 and never says to try again', async (_name, data) => {
  const message = 'The write was saved. Do not repeat the write.';
  const error = await apiError(
    reply(503, { code: 'SERVICE_UNAVAILABLE', message, data }),
    'me_invitations_decline',
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.exit).toBe(1);
  expect(failure.detail).toMatchObject({ retryable: false, data });
  expect(failure.message).toContain(message);
  expect(failure.message).not.toMatch(/try again/i);
});

test('an unconfirmed unpublish tells CLI and MCP callers to check the page before retrying', async () => {
  const message = 'Unpublish could not be confirmed. Check the page before trying again.';
  const error = await apiError(
    reply(504, { code: 'WRITE_OUTCOME_UNKNOWN', message }),
    'brains_site_pages_unpublish',
    { brainId: '11111111-1111-4111-8111-111111111111', pageId: 'page-1' },
  );
  const failure = operationFailure(error, { effect: 'action' });
  expect(failure).toMatchObject({ exit: 69, detail: { retryable: false, status: 504 } });
  expect(failure.message).toContain('Check the current state before running the command again.');
  expect(apiCallFailed(error, false).structuredContent.error).toMatchObject({
    code: 'write-outcome-unknown',
    message,
    retryable: false,
  });
  expect(toolExit(error, false)).toBe(69);
});

test('a sharing change whose outcome is unknown is not retried and keeps the API guidance to read first', async () => {
  const message =
    'The sharing change may or may not have been applied. Read current access before retrying the change. To leave a file shared with you, retry the leave.';
  const error = await apiError(
    reply(504, { code: 'WRITE_OUTCOME_UNKNOWN', message }),
    'brains_documents_access_add',
    {
      brainId: '11111111-1111-4111-8111-111111111111',
      documentId: '12345678-1234-4234-8234-123456789012',
      grants: [{ userId: 'usr_recipient01', role: 'viewer' }],
    },
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure).toMatchObject({ exit: 69, detail: { retryable: false, status: 504 } });
  expect(failure.message).toContain('Check the current state before running the command again.');
  expect(toolExit(error, false)).toBe(69);
});

test.each([
  ['another operation, which asks for a wait', 75, 'CONCURRENT_OPERATION', { 'retry-after': '2' }],
  ['a read-only workspace', 65, 'WORKSPACE_READ_ONLY', {}],
])(
  'a skill read refused for %s exits %i',
  async (_case, exit, code, headers: Record<string, string>) => {
    const fetchImpl = (async () =>
      Response.json(
        { code, message: 'The skill read was refused.' },
        { status: 409, headers },
      )) as unknown as typeof fetch;
    const error = await apiError(fetchImpl, 'brains_skills_get', {
      brainId: '11111111-1111-4111-8111-111111111111',
      name: 'pdf',
    });
    expect(operationFailure(error, { effect: 'read' }).exit).toBe(exit);
    expect(toolExit(error, true)).toBe(exit);
  },
);

test('an unexpected server failure reads as internal with the request ID the server logged it under', async () => {
  const reference = '0e6c4f62-1d2b-4c8e-9a51-7f3d2b6e8a10';
  const error = await apiError(
    reply(
      500,
      { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
      'application/json',
      { 'x-request-id': reference },
    ),
    'me_invitations_decline',
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure).toMatchObject({ code: 'internal', detail: { status: 500, reference } });
  expect(failure.message).toContain(`Reference: ${reference}.`);
});

test('a storage failure that committed nothing stays busy or retryable', async () => {
  const error = await apiError(
    reply(503, {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Storage failed.',
      data: { reason: 'storage_error', committed: false },
    }),
    'me_invitations_decline',
  );
  expect(operationFailure(error, { effect: 'write' })).toMatchObject({
    exit: 75,
    detail: { retryable: true },
  });
});

test('a 503 read with a code this build does not know exits as try again with the status it was answered with', async () => {
  const error = await apiError(
    reply(503, { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' }),
    'me_invitations_get',
  );
  expect(operationFailure(error, { effect: 'read' })).toMatchObject({
    exit: 75,
    detail: { status: 503, retryable: true },
  });
});

test('a 503 write with a code this build does not know exits 1 and warns it may have been applied', async () => {
  const error = await apiError(
    reply(503, { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' }),
    'me_invitations_decline',
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure).toMatchObject({ exit: 1, detail: { status: 503, retryable: false } });
  expect(failure.message).toMatch(/may already have been applied/i);
});

test('a client version refusal exits 78 with upgrade advice and no suggestion that the change ran', async () => {
  const data = { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' };
  const error = await apiError(
    reply(409, { code: 'CONFLICT', message: 'Update OpenKnowledge', data }),
    'me_invitations_decline',
  );

  const failure = operationFailure(error, { effect: 'write' });
  expect(failure).toEqual({
    code: 'client-outdated',
    exit: 78,
    message:
      'OpenKnowledge Cloud requires a newer version of OpenKnowledge, so nothing ran. Run `openknowledge update`, or download the latest version from https://openknowledge.ai/download, then run the command again.',
    detail: { retryable: false, status: 409, data },
  });
  const out: string[] = [];
  const err: string[] = [];
  const tool = printBrainResult('projects', apiCallFailed(error, false), 'json', {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  });
  expect(tool).toBe(78);
  expect(JSON.parse(out.join(''))).toEqual({
    error: {
      code: 'client-outdated',
      status: 409,
      message: failure.message,
      retryable: false,
      data,
    },
  });
  expect(err.join('')).toBe(`client-outdated: ${failure.message}\n`);
});

test('in OSS, a version refusal advises a source rebuild and other Cloud failures keep their own guidance', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const data = { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' };
  const refusal = await apiError(
    reply(409, { code: 'CONFLICT', message: 'Update OpenKnowledge', data }),
    'me_invitations_decline',
  );
  expect(operationFailure(refusal, { effect: 'write' })).toMatchObject({
    code: 'client-outdated',
    exit: 78,
    message:
      'OpenKnowledge Cloud requires a newer version of OpenKnowledge, so nothing ran. Rebuild OpenKnowledge-OSS from source to update it.',
  });
  const unreachable = await apiError(thrown(new TypeError('fetch failed')), 'me_invitations_get');
  expect(operationFailure(unreachable, { effect: 'read' }).message).toContain(
    'Could not reach OpenKnowledge Cloud.',
  );
  const signedOut = await apiError(answered(401, 'UNAUTHORIZED'), 'me_invitations_get');
  expect(operationFailure(signedOut, { effect: 'read' }).message).toContain(
    'OpenKnowledge Cloud did not accept the sign-in this computer used.',
  );
});

test('upload prints neither a gateway body nor data the contract does not declare', async () => {
  const gateway = operationFailure(
    await apiError(reply(502, '<html>upstream-secret</html>', 'text/html'), 'me_invitations_get'),
    { effect: 'read' },
  );
  expect(gateway.message).toContain('Something other than OpenKnowledge Cloud answered.');
  expect(gateway.message).not.toContain('upstream-secret');
  const undeclared = operationFailure(
    await apiError(
      reply(410, { code: 'GONE', message: 'Gone', data: { path: '/srv/secret' } }),
      'me_invitations_get',
    ),
    { effect: 'read' },
  );
  expect(undeclared.message).toContain('Gone');
  expect(undeclared.message).not.toContain('/srv/secret');
});

test('a write whose answer timed out warns that it may already have been applied', async () => {
  const failure = operationFailure(
    await apiError(thrown(new DOMException('slow', 'TimeoutError')), 'me_invitations_decline'),
    { effect: 'write' },
  );
  expect(failure.message).toContain(
    'The change may already have been applied. Check the current state before running the command again.',
  );
});

test.each([
  ['cancelled', new DOMException('stopped', 'AbortError'), 'was cancelled before it finished.'],
  ['timed out', new DOMException('slow', 'TimeoutError'), 'did not respond in time.'],
  ['cut off', new TypeError('fetch failed'), 'Could not reach OpenKnowledge Cloud.'],
])(
  'a write whose request was %s says to check the current state, never to run it again first',
  async (_case, cause, what) => {
    const error = await apiError(thrown(cause), 'me_invitations_decline');
    const failure = operationFailure(error, { effect: 'write' });
    expect(failure.message).toContain(what);
    expect(failure.message).toMatch(
      /The change may already have been applied\. Check the current state before running the command again\.$/,
    );
    expect(failure.message).not.toMatch(/(^|\. )(Run the command again|Try again)\b/);
    expect(failure.message).not.toMatch(/and try again/);
    expect(failure.detail?.retryable).toBe(false);
    const relayed = apiCallFailed(error, false).structuredContent.error;
    expect(relayed.retryable).toBe(false);
    expect(relayed.message).toContain('The change may already have been applied');
  },
);

test('a read whose request was cancelled still says to run the command again', async () => {
  const failure = operationFailure(
    await apiError(thrown(new DOMException('stopped', 'AbortError')), 'me_invitations_get'),
    { effect: 'read' },
  );
  expect(failure.message).toBe(
    'The request to OpenKnowledge Cloud was cancelled before it finished. Run the command again.',
  );
  expect(failure.detail?.retryable).toBe(true);
});

test('an unexpected failure inside a command exits 1, the documented code for an unexpected error', async () => {
  const err: string[] = [];
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: '/invoked',
    dispatch: async () => {
      throw new Error('boom');
    },
    io: { out: () => {}, err: (text) => err.push(text) },
  });
  expect(await cli.run(['exec', 'cat note.md'])).toBe(1);
  expect(err.join('')).toContain('failed unexpectedly');
});

test('a seat billing outage on an accept exits as try again', async () => {
  const error = await apiError(
    reply(503, {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Your seat could not be added because workspace billing is unavailable.',
      data: { reason: 'seat_billing_unavailable', retryable: true },
    }),
    'me_invitations_accept',
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.exit).toBe(75);
  expect(failure.detail).toMatchObject({ retryable: true });
});

test('a full brain exits 65 and asks the user to free space, without sending anyone to support', async () => {
  const capacity = {
    state: 'full',
    usedBytes: 9_600_000_000,
    stopBytes: 9_500_000_000,
    resumeBelowBytes: 9_200_000_000,
    message:
      'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.',
  };
  const error = await apiError(
    reply(507, {
      code: 'STORAGE_FULL',
      message: capacity.message,
      data: { capacity },
    }),
    'brains_comments_create',
    {
      brainId: 'project-1',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'A comment',
      idempotencyKey: '7f3b2c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e',
    },
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.message).toBe(`${capacity.message} Nothing was saved.`);
  expect(failure.exit).toBe(65);
  expect(failure.detail).toMatchObject({
    retryable: false,
    status: 507,
    data: { reason: 'storage_full', capacity },
  });
  expect(JSON.stringify(failure)).not.toContain('support@inkeep.com');
});

const FULL_CAPACITY = {
  state: 'full',
  usedBytes: 9_600_000_000,
  stopBytes: 9_500_000_000,
  resumeBelowBytes: 9_200_000_000,
  message:
    'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.',
};

test.each([
  ['a change Cloud saved before the brain ran out of space', { committed: true }],
  [
    'an asset move that rewrote linking pages before the brain ran out of space',
    { assetPath: 'img/new.png', strandedDocs: ['notes/a'] },
  ],
])('%s exits 1 and never says nothing was saved', async (_name, saved) => {
  const message = 'The write was saved. Do not repeat the write.';
  const data = { ...saved, capacity: FULL_CAPACITY };
  const error = await apiError(
    reply(507, { code: 'STORAGE_FULL', message, data }),
    'brains_comments_create',
    {
      brainId: 'project-1',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'A comment',
      idempotencyKey: '7f3b2c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e',
    },
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.exit).toBe(1);
  expect(failure.detail).toMatchObject({
    retryable: false,
    status: 507,
    data: { ...data, reason: 'storage_full' },
  });
  expect(failure.message).toContain(message);
  expect(failure.message).not.toMatch(/nothing was saved/i);
});

const REWRITE_LINKS = {
  brainId: 'project-1',
  fromPath: 'img/old.png',
  toPath: 'img/new.png',
  documentPaths: ['notes/a', 'notes/b'],
};

const REMOVE_LINKS = {
  brainId: 'project-1',
  paths: ['img/old.png'],
  documentPaths: ['notes/a', 'notes/b'],
};

const STOPPED_FOR_SPACE = { failedDoc: 'notes/b.md', capacity: FULL_CAPACITY };

test.each([
  [
    'an asset link rewrite that changed pages before the brain ran out of space',
    'brains_assetLinks_rewrite',
    REWRITE_LINKS,
    507,
    'STORAGE_FULL',
    { rewrittenDocs: [{ path: 'notes/a.md', rewrites: 1 }], ...STOPPED_FOR_SPACE },
  ],
  [
    'an asset link removal that changed pages before the brain ran out of space',
    'brains_assetLinks_remove',
    REMOVE_LINKS,
    507,
    'STORAGE_FULL',
    { removedDocs: [{ path: 'notes/a.md', rewrites: 1 }], ...STOPPED_FOR_SPACE },
  ],
  [
    'an asset link rewrite 507 that carries a capacity state this client does not know, after pages changed,',
    'brains_assetLinks_rewrite',
    REWRITE_LINKS,
    507,
    'STORAGE_FULL',
    {
      rewrittenDocs: [{ path: 'notes/a', rewrites: 1 }],
      ...STOPPED_FOR_SPACE,
      capacity: { ...FULL_CAPACITY, state: 'readOnly' },
    },
  ],
  [
    'an asset link rewrite that changed pages before a page refused the edit',
    'brains_assetLinks_rewrite',
    REWRITE_LINKS,
    413,
    'PAYLOAD_TOO_LARGE',
    { rewrittenDocs: [{ path: 'notes/a.md', rewrites: 1 }], failedDoc: 'notes/b.md' },
  ],
])(
  '%s formats as exit 1 and never says nothing was saved',
  async (_name, operation, input, status, code, data) => {
    const message = 'Editing stopped after changing some pages.';
    const error = await apiError(reply(status, { code, message, data }), operation, input);
    const failure = operationFailure(error, { effect: 'write' });
    expect(failure.exit).toBe(1);
    expect(failure.detail).toMatchObject({ status, data });
    expect(failure.message).toContain(message);
    expect(failure.message).not.toMatch(/nothing was saved/i);
  },
);

test('an asset link removal stopped for space before changing any page exits 65 and says nothing was saved', async () => {
  const error = await apiError(
    reply(507, {
      code: 'STORAGE_FULL',
      message: FULL_CAPACITY.message,
      data: { removedDocs: [], ...STOPPED_FOR_SPACE },
    }),
    'brains_assetLinks_remove',
    REMOVE_LINKS,
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.exit).toBe(65);
  expect(failure.message).toBe(`${FULL_CAPACITY.message} Nothing was saved.`);
});

test('an upload over the storage quota exits 65 without the full-brain advice', async () => {
  const error = await apiError(
    reply(507, {
      code: 'STORAGE_QUOTA_EXCEEDED',
      message: 'Storage quota exceeded.',
      data: {
        limitBytes: 1000,
        usedBytes: 900,
        requestedBytes: 200,
      },
    }),
    'brains_uploads_create',
    {
      brainId: 'project-1',
      target: { kind: 'new', name: 'photo.png' },
      size: 200,
      contentType: 'image/png',
    },
  );
  const failure = operationFailure(error, { effect: 'write' });
  expect(failure.exit).toBe(65);
  expect(failure.message).toBe(
    'This OpenKnowledge Cloud brain has run out of storage space, so nothing was saved. Contact support@inkeep.com for help before trying again.',
  );
});

test('every error code a generated command prints for a failed API call is on the error name list', async () => {
  const data: readonly (Record<string, unknown> | undefined)[] = [
    undefined,
    ...ProblemTypeSchema.options.map((type) => ({ type })),
    ...OPERATION_REFUSAL_REASONS.map((reason) => ({ reason, retryable: false })),
    { reason: 'unavailable', retryable: true },
    { reason: 'client-outdated', minAppVersion: '1.0.0', appVersion: '0.9.0' },
  ];
  const failures = [
    () => reply(200, '<html>sign in</html>', 'text/html'),
    () => thrown(new DOMException('slow', 'TimeoutError')),
    () => thrown(new TypeError('fetch failed')),
    ...Object.entries(PUBLIC_API_ERROR_STATUS_MAP).flatMap(([code, status]) => [
      () => reply(status, { code, message: `${code} refused.` }),
      ...data.map(
        (each) => () => reply(status, { code, message: 'Refused.', ...(each && { data: each }) }),
      ),
    ]),
  ];
  const codes = new Set<string>();
  for (const failure of failures) {
    const error = await apiError(failure(), 'me_invitations_get');
    for (const effect of ['read', 'update', 'action'] as const)
      codes.add(operationFailure(error, { effect }).code);
  }
  expect([...codes].filter((code) => !isErrorName(code))).toEqual([]);
});
