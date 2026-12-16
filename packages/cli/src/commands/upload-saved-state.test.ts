import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  createdBy: { userId: 'usr-cli', name: '', image: null, email: '' },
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

const lost = () => Response.json({ code: 'SOMETHING_NEW', message: 'x' }, { status: 503 });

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

test('a permission refusal says plainly that nothing was uploaded', async () => {
  const fetchWith = (async () =>
    Response.json(
      { type: 'urn:openknowledge:error:forbidden', title: 'Denied', status: 403 },
      { status: 403, headers: { 'content-type': 'application/problem+json' } },
    )) as typeof fetch;

  const run = await upload(file, fetchWith);

  expect(run).toEqual({
    exit: 65,
    out: [],
    err: [
      "error: You don't have permission to do this in OpenKnowledge Cloud, so nothing was uploaded. Ask someone who manages the workspace or brain for access.",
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
