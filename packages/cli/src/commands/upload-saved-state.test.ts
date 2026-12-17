import { createHash } from 'node:crypto';
import { chmod, type FileHandle, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  answeringBrainServer,
  listingCloudBrains,
  readyCloudBrain,
} from '../brain/brain-server.test-helper.ts';
import { runCloudUpload } from './upload.ts';

const CLOUD_ORIGIN = 'https://cloud.test';
const BRAIN_ID = '0b6f3c1e-5d2a-4c8b-9e7f-1a2b3c4d5e6f';
const UPLOAD_ID = '9f8e7d6c-1234-4234-8234-123456789012';
const RESERVED_PATH = 'shots/saved.png';
const FILE_BYTES = Buffer.from('synthetic bytes that are not a page');
const FILE_SHA256 = createHash('sha256').update(FILE_BYTES).digest('hex');
const ETAG = `"sha256-${FILE_SHA256}"`;

const AGENT_MARKERS = [
  'OK_AGENT_NAME',
  'OK_CONNECTION_ID',
  'CODEX_THREAD_ID',
  'CURSOR_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'COPILOT_AGENT_SESSION_ID',
  'PI_SESSION_ID',
  'GEMINI_CLI',
  'CURSOR_AGENT',
  'OPENCODE_SESSION_ID',
  'OPENCODE',
  'OPENCLAW_SHELL',
  'ANTIGRAVITY_AGENT',
  'AI_AGENT',
];

let scratch: string;
let file: string;
let page: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ok-cu-saved-'));
  file = join(scratch, 'saved.bin');
  page = join(scratch, 'plan.md');
  await writeFile(file, FILE_BYTES);
  await writeFile(page, '# Plan\n');
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

const UPLOADING = {
  id: UPLOAD_ID,
  brainId: BRAIN_ID,
  status: 'uploading',
  reason: null,
  path: RESERVED_PATH,
  name: 'saved.png',
  size: FILE_BYTES.byteLength,
  mode: 'single',
  partSize: FILE_BYTES.byteLength,
  partCount: 1,
  partsReceived: [],
  maxConcurrentParts: 1,
  expiresAt,
  requestId: null,
  createdBy: { id: 'usr-cli', name: '', image: null, email: '' },
  createdAt: expiresAt,
  result: null,
};

const STORED_ASSET = {
  kind: 'asset',
  id: 'ast_saved',
  brainId: BRAIN_ID,
  path: RESERVED_PATH,
  createdAt: expiresAt,
  updatedAt: expiresAt,
  size: FILE_BYTES.byteLength,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  sha256: FILE_SHA256,
  etag: ETAG,
  executable: false,
  status: 'complete',
  assetReason: null,
};

const LANDED = {
  ...UPLOADING,
  status: 'complete',
  partsReceived: [1],
  result: {
    kind: 'asset',
    asset: STORED_ASSET,
    digest: { kind: 'sha256', value: FILE_SHA256 },
    storedEtag: ETAG,
    deduped: false,
    storedAssetReason: null,
  },
};

const lost = () =>
  Response.json(
    { code: 'SOMETHING_NEW', message: 'x' },
    { status: 503, headers: { 'retry-after': '0' } },
  );

const discardRefusedAsComplete = () =>
  Response.json(
    {
      code: 'UPLOAD_STATE_CONFLICT',
      message: 'The upload is not in a state that allows this request.',
      data: { state: 'complete' },
    },
    { status: 409 },
  );

interface Replies {
  readonly part?: () => Response;
  readonly complete: (request: Request) => Promise<Response>;
  readonly status: () => Response;
  readonly discard: () => Response;
}

function cloudAnswering(replies: Replies) {
  const sent: string[] = [];
  let completeSent = false;
  const fetchWith = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const short = path.replace(/^\/brains\/[^/]+\/v1\/brains\/[^/]+\/uploads/, '/v1/uploads');
    sent.push(`${request.method} ${short.replace(UPLOAD_ID, ':id')}`);
    if (request.method === 'POST' && short === '/v1/uploads')
      return Response.json({ ...UPLOADING, kind: 'upload', pageUrl: null }, { status: 201 });
    if (request.method === 'PUT' && short === `/v1/uploads/${UPLOAD_ID}/parts/1`)
      return (
        replies.part?.() ??
        Response.json({ partNumber: 1, size: (await request.arrayBuffer()).byteLength })
      );
    if (request.method === 'GET' && short === `/v1/uploads/${UPLOAD_ID}`)
      return completeSent ? replies.status() : Response.json(UPLOADING);
    if (request.method === 'POST' && short === `/v1/uploads/${UPLOAD_ID}/complete`) {
      completeSent = true;
      return replies.complete(request);
    }
    if (request.method === 'DELETE' && short === `/v1/uploads/${UPLOAD_ID}`)
      return replies.discard();
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchWith, sent };
}

async function upload(
  path: string,
  fetchWith: typeof fetch,
  flags: readonly string[] = [],
  signal?: AbortSignal,
) {
  for (const marker of AGENT_MARKERS) vi.stubEnv(marker, undefined);
  const out: string[] = [];
  const err: string[] = [];
  const exit = await runCloudUpload([path, '--brain', BRAIN_ID, ...flags], {
    home: scratch,
    fetch: listingCloudBrains(answeringBrainServer(fetchWith), [
      { id: BRAIN_ID, scope: 'acme', name: 'wine' },
    ]),
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    sleep: async () => undefined,
    ...(signal === undefined ? {} : { signal }),
    auth: {
      pointer: () => ({ resource: `${CLOUD_ORIGIN}/v1/mcp` }),
      token: async () => ({ token: 'cloud-token', expiresAt: Date.now() + 3_600_000 }),
    },
  });
  return { exit, out, err: err.filter((line) => !line.startsWith('sent part ')) };
}

function failedWith(
  flags: readonly string[],
  error: { readonly code: string; readonly message: string; readonly shown?: string },
) {
  return flags.includes('--json')
    ? {
        out: [
          JSON.stringify({ error: { code: error.code, message: error.message, retryable: false } }),
        ],
        err: [],
      }
    : {
        out: [],
        err: [`error: ${error.message}${error.shown === undefined ? '' : ` [${error.shown}]`}`],
      };
}

const mayHaveSaved = () => ({
  code: 'write-outcome-unknown',
  shown: 'write-outcome-unknown',
  message: `OpenKnowledge Cloud did not confirm whether it stored ${file}, so it may already be in the brain at ${RESERVED_PATH}. Check the brain before uploading it again.`,
});

describe('an asset upload whose every reply after the completion was sent is lost', () => {
  test.each([{ flags: [] }, { flags: ['--json'] }])(
    'says it may already be in the brain and exits 1, not as a retry, with $flags',
    async ({ flags }) => {
      const cloud = cloudAnswering({ complete: async () => lost(), status: lost, discard: lost });

      const run = await upload(file, cloud.fetch, flags);

      expect(cloud.sent).toContain('POST /v1/uploads/:id/complete');
      expect(run).toEqual({ exit: 1, ...failedWith(flags, mayHaveSaved()) });
    },
  );

  test('an upload whose part never arrived and whose discard is lost still exits as a retry, since no completion was sent', async () => {
    const cloud = cloudAnswering({
      part: lost,
      complete: async () => lost(),
      status: lost,
      discard: lost,
    });

    const run = await upload(file, cloud.fetch);

    expect(cloud.sent).not.toContain('POST /v1/uploads/:id/complete');
    expect(run).toEqual({
      exit: 75,
      out: [],
      err: [
        'error: OpenKnowledge Cloud answered HTTP 503.',
        'warning: OpenKnowledge Cloud did not confirm the upload was discarded, so it may show as uploading until 30 minutes pass with no part arriving, when it is discarded.',
      ],
    });
  });
});

describe('an asset upload where any completion attempt may have committed, then whose discard is lost', () => {
  const internal = () =>
    Response.json(
      { code: 'INTERNAL_SERVER_ERROR', message: 'The upload failed unexpectedly.', data: {} },
      { status: 500 },
    );
  const brainBusy = () =>
    Response.json(
      {
        code: 'BRAIN_BUSY',
        message: 'This brain is busy with other requests.',
        data: { retryAfterSeconds: 0 },
      },
      { status: 503 },
    );
  const lostThen = (later: () => Response) => {
    let attempts = 0;
    return async () => {
      if (++attempts === 1) throw new TypeError('fetch failed');
      return later();
    };
  };

  test.each([
    {
      history: 'a lost reply, then a 401 on the retry',
      complete: lostThen(() => new Response(null, { status: 401 })),
    },
    { history: 'a lost reply, then brain-busy on every retry', complete: lostThen(brainBusy) },
    { history: 'an internal 500 problem on every attempt', complete: async () => internal() },
    {
      history: 'a 200 whose body cannot be read',
      complete: async () => Response.json({ unreadable: true }),
    },
  ])('says it may already be in the brain after $history', async ({ complete }) => {
    const cloud = cloudAnswering({ complete, status: lost, discard: lost });

    const run = await upload(file, cloud.fetch);

    expect(run).toEqual({ exit: 1, ...failedWith([], mayHaveSaved()) });
  });
});

describe('an asset upload whose completion Cloud refused outright, then whose discard is lost', () => {
  const UNCONFIRMED =
    'warning: OpenKnowledge Cloud did not confirm the upload was discarded, so it may show as uploading until 30 minutes pass with no part arriving, when it is discarded.';

  test('keeps the sign-in refusal when the completion is answered 401', async () => {
    const cloud = cloudAnswering({
      complete: async () => new Response(null, { status: 401 }),
      status: lost,
      discard: lost,
    });

    const run = await upload(file, cloud.fetch);

    expect(run.exit).toBe(69);
    expect(run.err).toEqual([
      expect.stringContaining('error: OpenKnowledge Cloud did not accept the sign-in'),
      UNCONFIRMED,
    ]);
  });

  test('keeps the changed-file refusal when the completion is answered content-mismatch', async () => {
    const cloud = cloudAnswering({
      complete: async () =>
        Response.json(
          {
            code: 'CONTENT_MISMATCH',
            message: 'The bytes do not match the declared digest.',
            data: {},
          },
          { status: 422 },
        ),
      status: lost,
      discard: lost,
    });

    const run = await upload(file, cloud.fetch);

    expect(run.exit).toBe(75);
    expect(run.err).toEqual([
      expect.stringContaining('changed while it was sent, so it was not uploaded'),
      UNCONFIRMED,
    ]);
  });

  test('keeps the part refusal when the completion asked for a part again and that part was then refused', async () => {
    let parts = 0;
    const cloud = cloudAnswering({
      part: () =>
        ++parts === 1 ? Response.json({ partNumber: 1, size: FILE_BYTES.byteLength }) : lost(),
      complete: async () =>
        Response.json(
          {
            code: 'UPLOAD_STATE_CONFLICT',
            message: 'The upload is not in a state that allows this request.',
            data: { missingParts: [1] },
          },
          { status: 409 },
        ),
      status: lost,
      discard: lost,
    });

    const run = await upload(file, cloud.fetch);

    expect(cloud.sent).toContain('POST /v1/uploads/:id/complete');
    expect(run).toEqual({
      exit: 75,
      out: [],
      err: ['error: OpenKnowledge Cloud answered HTTP 503.', UNCONFIRMED],
    });
  });
});

describe('an asset upload whose status read is lost but whose discard says it completed', () => {
  test.each([{ flags: [] }, { flags: ['--json'] }])(
    'reports the save without a retry and exits 1 when the path is unknown, with $flags',
    async ({ flags }) => {
      const cloud = cloudAnswering({
        complete: async () => lost(),
        status: lost,
        discard: discardRefusedAsComplete,
      });

      const run = await upload(file, cloud.fetch, flags);

      expect(run).toEqual({
        exit: 1,
        ...failedWith(flags, {
          code: 'api-unreadable',
          message: `OpenKnowledge Cloud stored ${file}, but did not return its path or version tag (etag). It is saved, so it does not need uploading again; look for it at ${RESERVED_PATH}, where it was reserved.`,
        }),
      });
    },
  );
});

describe('an asset upload whose status says it completed without the stored file', () => {
  const statusWithoutResult = () => Response.json({ ...LANDED, result: null });

  test.each([
    {
      output: 'the plain path',
      flags: [],
      expected: {
        exit: 0,
        out: [RESERVED_PATH],
        err: [
          `warning: OpenKnowledge Cloud stored ${'FILE'} at ${RESERVED_PATH}, but did not return its version tag (etag).`,
        ],
      },
    },
  ])('reports the save with $output and never offers a retry', async ({ flags, expected }) => {
    const cloud = cloudAnswering({
      complete: async () => lost(),
      status: statusWithoutResult,
      discard: discardRefusedAsComplete,
    });

    const run = await upload(file, cloud.fetch, flags);

    expect(run).toEqual({
      ...expected,
      err: expected.err.map((line) => line.replace('FILE', file)),
    });
  });

  test('reports the save as one error object with --json, never offered as a retry', async () => {
    const cloud = cloudAnswering({
      complete: async () => lost(),
      status: statusWithoutResult,
      discard: discardRefusedAsComplete,
    });

    const run = await upload(file, cloud.fetch, ['--json']);

    expect(run).toEqual({
      exit: 1,
      ...failedWith(['--json'], {
        code: 'api-unreadable',
        message: `OpenKnowledge Cloud stored ${file} at ${RESERVED_PATH}, but did not return its version tag (etag). It is saved, so it does not need uploading again.`,
      }),
    });
  });
});

function interruptedOn(
  matches: (request: Request) => boolean,
  interrupt: AbortController,
  next: (request: Request) => Promise<Response>,
) {
  return async (request: Request): Promise<Response> => {
    if (!matches(request)) return next(request);
    interrupt.abort();
    return new Promise<Response>((_resolve, reject) => {
      if (request.signal.aborted) reject(request.signal.reason);
      request.signal.addEventListener('abort', () => reject(request.signal.reason), {
        once: true,
      });
    });
  };
}

describe('an interrupt after the completion was sent and before its answer arrived', () => {
  test.each([{ flags: [] }, { flags: ['--json'] }])(
    'reports the saved asset and exits 0 when its status shows it landed, with $flags',
    async ({ flags }) => {
      const interrupt = new AbortController();
      const cloud = cloudAnswering({
        complete: interruptedOn(
          () => true,
          interrupt,
          async () => lost(),
        ),
        status: () => Response.json(LANDED),
        discard: lost,
      });

      const run = await upload(file, cloud.fetch, flags, interrupt.signal);

      expect({ exit: run.exit, err: run.err }).toEqual({ exit: 0, err: [] });
      expect(
        flags.length === 0 ? run.out : run.out.map((line) => JSON.parse(line).asset.path),
      ).toEqual([RESERVED_PATH]);
    },
  );

  test.each([{ flags: [] }, { flags: ['--json'] }])(
    'says it may already be in the brain and exits 1 when nothing confirms the outcome, with $flags',
    async ({ flags }) => {
      const interrupt = new AbortController();
      const cloud = cloudAnswering({
        complete: interruptedOn(
          () => true,
          interrupt,
          async () => lost(),
        ),
        status: lost,
        discard: lost,
      });

      const run = await upload(file, cloud.fetch, flags, interrupt.signal);

      expect(run).toEqual({ exit: 1, ...failedWith(flags, mayHaveSaved()) });
    },
  );
});

test.each([{ flags: [] }, { flags: ['--json'] }])(
  'an interrupt after a page import was sent and before its answer arrived warns only that it may have been applied, and exits 1, with $flags',
  async ({ flags }) => {
    const interrupt = new AbortController();
    const answer = interruptedOn(
      (request) => request.method === 'POST' && request.url.endsWith('/files/import'),
      interrupt,
      async (request) =>
        new URL(request.url).pathname === `/v1/brains/${BRAIN_ID}`
          ? Response.json(readyCloudBrain(BRAIN_ID, 'wine'))
          : new Response(null, { status: 404 }),
    );
    const fetchWith = (async (input: RequestInfo | URL, init?: RequestInit) =>
      answer(new Request(input, init))) as typeof fetch;

    const run = await upload(page, fetchWith, ['--folder', 'notes', ...flags], interrupt.signal);

    expect(run).toEqual({
      exit: 1,
      ...failedWith(flags, {
        code: 'write-outcome-unknown',
        shown: 'upload-interrupted',
        message: `The upload of ${page} was interrupted before OpenKnowledge Cloud answered. The change may already have been applied, so check for notes/plan.md in the brain before running the command again.`,
      }),
    });
  },
);

test.each([
  {
    failure: 'timed out',
    answer: (): Response => {
      throw new DOMException('slow', 'TimeoutError');
    },
    message: 'OpenKnowledge Cloud did not respond in time. Try again.',
  },
  {
    failure: 'was answered by a gateway page',
    answer: () =>
      new Response('<html>proxy</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
    message:
      'Something other than OpenKnowledge Cloud answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
  },
])(
  'a page upload whose attachment folder read $failure sends nothing and says to try again, without warning it may have been applied',
  async ({ answer, message }) => {
    const sent: string[] = [];
    const fetchWith = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      sent.push(`${request.method} ${path}`);
      if (path === `/v1/brains/${BRAIN_ID}`)
        return Response.json(readyCloudBrain(BRAIN_ID, 'wine'));
      if (path.endsWith('/settings')) return answer();
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const run = await upload(page, fetchWith, ['--json']);

    expect(sent.some((line) => line.endsWith('/settings'))).toBe(true);
    expect(sent.some((line) => line.endsWith('/files/import'))).toBe(false);
    expect(run.exit).toBe(75);
    expect(run.out.map((line) => JSON.parse(line).error)).toEqual([
      expect.objectContaining({ message, retryable: true }),
    ]);
  },
);

test('a permission refusal says plainly that nothing was uploaded', async () => {
  const fetchWith = (async () =>
    Response.json({ code: 'FORBIDDEN', message: 'Denied' }, { status: 403 })) as typeof fetch;

  const run = await upload(file, fetchWith);

  expect(run).toEqual({
    exit: 65,
    out: [],
    err: [
      'error: Denied. Ask someone who manages the workspace or brain for access. Nothing was uploaded. [urn:openknowledge:error:forbidden]',
    ],
  });
});

test('a permission refusal of a page import says plainly that nothing was uploaded', async () => {
  const fetchWith = (async (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(new Request(input, init).url).pathname === `/v1/brains/${BRAIN_ID}`
      ? Response.json(readyCloudBrain(BRAIN_ID, 'wine'))
      : Response.json(
          { code: 'FORBIDDEN', message: 'Insufficient role.' },
          { status: 403 },
        )) as typeof fetch;

  const run = await upload(page, fetchWith, ['--folder', 'notes']);

  expect(run).toEqual({
    exit: 65,
    out: [],
    err: [
      "error: You don't have permission to do this in OpenKnowledge Cloud, so nothing was uploaded. Ask someone who manages the workspace or brain for access.",
    ],
  });
});

test.each([
  { answer: 'an older Cloud that does not serve uploads', status: 404, code: 'server-outdated' },
  { answer: 'a bare 403', status: 403, code: 'brain-access-denied' },
  { answer: 'a bare 418', status: 418, code: 'upload-failed' },
  { answer: 'a bare 503', status: 503, code: 'cloud-unavailable' },
])(
  'an upload refused with $answer reports $code with --json, the code the MCP upload tool reports',
  async ({ status, code }) => {
    const fetchWith = (async () =>
      new Response('not an upload answer', { status })) as typeof fetch;

    const run = await upload(file, fetchWith, ['--json']);

    expect(run.out.map((line) => JSON.parse(line).error.code)).toEqual([code]);
  },
);

function pageImportAnswering(answer: (request: Request) => Promise<Response>) {
  const sent: string[] = [];
  const fetchWith = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    sent.push(`${request.method} ${pathname}`);
    return pathname === `/v1/brains/${BRAIN_ID}`
      ? Response.json(readyCloudBrain(BRAIN_ID, 'wine'))
      : answer(request);
  }) as typeof fetch;
  return { fetch: fetchWith, sent };
}

const pageMayHaveSaved = () => ({
  code: 'write-outcome-unknown',
  shown: 'write-outcome-unknown',
  message: `OpenKnowledge Cloud did not confirm whether it took ${page}, so it may already be in the brain at notes/plan.md, or, if a different page already held that name, at a numbered name beside it such as notes/plan-1.md. Check those paths before uploading it again.`,
});

describe('a page upload whose import was sent but whose answer Cloud never confirmed', () => {
  const dropped = async () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
  };

  test.each([
    { history: 'an unknown 5xx', flags: [], answer: async () => lost() },
    { history: 'an unknown 5xx', flags: ['--json'], answer: async () => lost() },
    { history: 'a connection dropped after sending', flags: [], answer: dropped },
    { history: 'a connection dropped after sending', flags: ['--json'], answer: dropped },
  ])(
    'after $history says it may already be in the brain at its path and exits 1, with $flags',
    async ({ flags, answer }) => {
      const cloud = pageImportAnswering(answer);

      const run = await upload(page, cloud.fetch, ['--folder', 'notes', ...flags]);

      expect(cloud.sent.at(-1)).toMatch(/^POST .*\/files\/import$/);
      expect(run).toEqual({ exit: 1, ...failedWith(flags, pageMayHaveSaved()) });
    },
  );

  test('a connection refused before anything was sent still says running it again is safe', async () => {
    const cloud = pageImportAnswering(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    });

    const run = await upload(page, cloud.fetch, ['--folder', 'notes']);

    expect(run.exit).toBe(69);
    expect(run.err).toEqual([expect.stringContaining('running the command again is safe')]);
  });
});

const insufficientRole = () =>
  Response.json(
    {
      code: 'INSUFFICIENT_ROLE',
      status: 403,
      message: 'This action needs edit access. Ask a brain Owner or Editor to grant it.',
      data: { permission: 'can_edit', reasons: ['insufficient_role'] },
    },
    { status: 403 },
  );

describe('upload --json says whether a refusal is worth retrying, as the MCP upload tool does', () => {
  test.each([
    { answer: 'a bare 403', reply: () => new Response(null, { status: 403 }), retryable: false },
    { answer: 'a brain action refusal', reply: insufficientRole, retryable: false },
    { answer: 'a bare 418', reply: () => new Response('x', { status: 418 }), retryable: false },
    {
      answer: 'an older Cloud',
      reply: () => new Response('not an upload answer', { status: 404 }),
      retryable: false,
    },
    { answer: 'a bare 503', reply: () => new Response('x', { status: 503 }), retryable: false },
    {
      answer: 'a bare 503 with Retry-After',
      reply: () => new Response('x', { status: 503, headers: { 'retry-after': '1' } }),
      retryable: true,
    },
  ])(
    'a file upload refused by $answer carries retryable $retryable',
    async ({ reply, retryable }) => {
      const run = await upload(file, (async () => reply()) as typeof fetch, ['--json']);

      expect(run.out.map((line) => JSON.parse(line).error.retryable)).toEqual([retryable]);
    },
  );

  test('a page upload refused with 403 carries retryable false', async () => {
    const cloud = pageImportAnswering(async () =>
      Response.json({ code: 'FORBIDDEN', message: 'Insufficient role.' }, { status: 403 }),
    );

    const run = await upload(page, cloud.fetch, ['--folder', 'notes', '--json']);

    expect(run.out.map((line) => JSON.parse(line).error)).toEqual([
      expect.objectContaining({ code: 'brain-access-denied', retryable: false }),
    ]);
  });

  test('a file the CLI refuses before sending anything carries retryable false', async () => {
    const run = await upload(
      file,
      (async () => new Response(null, { status: 500 })) as typeof fetch,
      ['--json', '--placement', 'nowhere'],
    );

    expect(run.out.map((line) => JSON.parse(line).error)).toEqual([
      expect.objectContaining({ code: 'invalid-arguments', retryable: false }),
    ]);
  });
});

test('a file refused by a brain action refusal says nothing was uploaded, as the MCP upload tool does', async () => {
  const run = await upload(file, (async () => insufficientRole()) as typeof fetch);

  expect(run).toEqual({
    exit: 65,
    out: [],
    err: [
      'error: This action needs edit access. Ask a brain Owner or Editor to grant it. Nothing was uploaded. [urn:openknowledge:error:brain-action-permission]',
    ],
  });
});

describe('upload --json says retryable true only when sending the same upload again can succeed', () => {
  test.each([
    {
      answer: 'a credential refusal Cloud marks not retryable',
      reply: () =>
        Response.json({ code: 'UNAUTHORIZED', message: 'Sign in again.' }, { status: 401 }),
      exit: 69,
      retryable: false,
    },
    {
      answer: 'a bare 429 with Retry-After',
      reply: () => new Response('x', { status: 429, headers: { 'retry-after': '1' } }),
      exit: 75,
      retryable: true,
    },
    {
      answer: 'a bare 507',
      reply: () => new Response('x', { status: 507 }),
      exit: 65,
      retryable: false,
    },
    {
      answer: "a cap held by the member's own agent uploads",
      reply: () =>
        Response.json(
          {
            code: 'TOO_MANY_REQUESTS',
            message:
              'Too many open uploads. Discard an unused upload or wait for a hold to expire.',
            data: { capScope: 'member', agentHolds: 3 },
          },
          { status: 429 },
        ),
      exit: 65,
      retryable: false,
    },
  ])('$answer prints retryable $retryable', async ({ reply, exit, retryable }) => {
    const run = await upload(file, (async () => reply()) as typeof fetch, ['--json']);

    expect({
      exit: run.exit,
      retryable: run.out.map((line) => JSON.parse(line).error.retryable),
    }).toEqual({
      exit,
      retryable: [retryable],
    });
    if (!retryable) {
      for (const line of run.out)
        expect(JSON.parse(line).error.message).not.toContain('Wait a moment');
    }
  });

  test('a file that cannot be read while it is sent prints upload-failed with retryable true, as the MCP path upload does', async () => {
    const target = await stat(file);
    const probe = await open(file, 'r');
    const handles = Object.getPrototypeOf(probe) as {
      read(this: FileHandle, ...args: unknown[]): Promise<unknown>;
    };
    await probe.close();
    const read = handles.read;
    const cloud = cloudAnswering({
      complete: async () => lost(),
      status: lost,
      discard: () => Response.json(UPLOADING),
    });
    let injected = 0;
    vi.spyOn(handles, 'read').mockImplementation(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (cloud.sent.includes('POST /v1/uploads')) {
        const opened = await this.stat();
        if (opened.dev === target.dev && opened.ino === target.ino) {
          injected++;
          throw Object.assign(new Error('EIO: i/o error, read'), {
            code: 'EIO',
            errno: -5,
            syscall: 'read',
          });
        }
      }
      return read.apply(this, args);
    });

    const run = await upload(file, cloud.fetch, ['--json']);

    expect({
      injected: injected > 0,
      partSent: cloud.sent.some((line) => line.startsWith('PUT ')),
      error: run.out.map((line) => JSON.parse(line).error),
    }).toEqual({
      injected: true,
      partSent: false,
      error: [
        expect.objectContaining({
          code: 'upload-failed',
          message: expect.stringContaining('EIO: i/o error, read'),
          retryable: true,
        }),
      ],
    });
  });

  test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'a file that cannot be opened before sign-in prints upload-failed with retryable false',
    async () => {
      const locked = join(scratch, 'locked.bin');
      await writeFile(locked, FILE_BYTES);
      await chmod(locked, 0o000);
      const sent: string[] = [];

      try {
        const run = await upload(
          locked,
          (async (input: RequestInfo | URL) => {
            sent.push(String(input));
            return new Response(null, { status: 500 });
          }) as typeof fetch,
          ['--json'],
        );

        expect({ sent, error: run.out.map((line) => JSON.parse(line).error) }).toEqual({
          sent: [],
          error: [
            expect.objectContaining({
              code: 'upload-failed',
              message: expect.stringContaining('EACCES'),
              retryable: false,
            }),
          ],
        });
      } finally {
        await chmod(locked, 0o600);
      }
    },
  );
});

describe('a permission refusal prints the message and remedy Cloud sent, and that nothing was uploaded', () => {
  test('a read-only workspace refusal, a 409 with its remedy in its message as Cloud sends it', async () => {
    const cloud = cloudAnswering({
      part: () =>
        Response.json(
          {
            code: 'WORKSPACE_READ_ONLY',
            message: 'This workspace is read-only. Ask a workspace Owner to subscribe in Billing.',
            data: { permission: 'can_edit' },
          },
          { status: 409 },
        ),
      complete: async () => lost(),
      status: lost,
      discard: () => Response.json(UPLOADING),
    });

    const run = await upload(file, cloud.fetch);

    expect(run).toEqual({
      exit: 65,
      out: [],
      err: [
        'error: This workspace is read-only. Ask a workspace Owner to subscribe in Billing. Nothing was uploaded. [urn:openknowledge:error:brain-action-permission]',
      ],
    });
  });

  test('the membership gate refusal, which sends no remedy, gets the access advice', async () => {
    const run = await upload(file, (async () =>
      Response.json(
        { code: 'FORBIDDEN', message: 'Project access denied' },
        { status: 403 },
      )) as typeof fetch);

    expect(run).toEqual({
      exit: 65,
      out: [],
      err: [
        'error: Project access denied. Ask someone who manages the workspace or brain for access. Nothing was uploaded. [urn:openknowledge:error:forbidden]',
      ],
    });
  });
});

test('a page upload refused at sign-in prints retryable false, as the MCP upload tool does', async () => {
  const cloud = pageImportAnswering(async () =>
    Response.json({ code: 'UNAUTHORIZED', message: 'Sign in again.' }, { status: 401 }),
  );

  const run = await upload(page, cloud.fetch, ['--folder', 'notes', '--json']);

  expect(run.out.map((line) => JSON.parse(line).error.retryable)).toEqual([false]);
});

test('a page upload refused because the brain is reopening prints retryable true, from the registered cause', async () => {
  const cloud = pageImportAnswering(async () =>
    Response.json(
      { code: 'BRAIN_REOPENING', message: 'The brain is reopening.', data: {} },
      { status: 409 },
    ),
  );

  const run = await upload(page, cloud.fetch, ['--folder', 'notes', '--json']);

  expect(run.out.map((line) => JSON.parse(line).error)).toEqual([
    expect.objectContaining({ retryable: true }),
  ]);
});
