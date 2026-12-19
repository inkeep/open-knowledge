import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CLI_IDENTITIES } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type CloudCredentialStore,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
  createNativeAccountAuth,
  type StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  cloudTokenSocketPath,
  openKnowledgeUserHomeDir,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { cloudApiToolDefinitions } from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import {
  type dispatchFederatedTool,
  resolveFederated,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { mcpClientOutdated } from '@inkeep/openknowledge-server/brain-mcp-transport-error';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createLocalFolderBrain } from '../background-host/testing/local-folder-brain.test-helper.ts';
import { CliAuthBusyError } from '../commands/cli-auth.ts';
import { cloudOpenCommand } from '../commands/open-in-app.ts';
import { createAppCloudBrains, standaloneCliSignIn } from './cloud.ts';
import {
  blockedConnectionMessage,
  COMMANDS_THAT_KEEP_ASKING,
  sandboxRemedyCommands,
} from './connection-errors.ts';
import { createBrainCommand } from './generator/index.ts';
import { ossInstall } from './oss-install.test-helper.ts';

const tokenOverride = vi.hoisted(
  (): { kind: string | undefined; deadlineTimers: number | undefined } => ({
    kind: undefined,
    deadlineTimers: undefined,
  }),
);
vi.mock('@inkeep/openknowledge-core/cloud-token-client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@inkeep/openknowledge-core/cloud-token-client')>();
  const requestWithDeadlineOnStoppedClock = (
    ...args: Parameters<typeof actual.requestCloudTokenResult>
  ) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = actual.requestCloudTokenResult(...args);
      tokenOverride.deadlineTimers = vi.getTimerCount();
      return result;
    } finally {
      vi.useRealTimers();
    }
  };
  return {
    ...actual,
    requestCloudTokenResult: (...args: Parameters<typeof actual.requestCloudTokenResult>) =>
      tokenOverride.kind === undefined
        ? requestWithDeadlineOnStoppedClock(...args)
        : Promise.resolve({ kind: tokenOverride.kind }),
  };
});
afterEach(() => {
  tokenOverride.kind = undefined;
  tokenOverride.deadlineTimers = undefined;
});

import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import {
  createBrainDispatcher,
  createBrainRouting,
  resolveBrainOpenTarget,
  resolveCloudBrain,
} from './routing.ts';
import { writeSyncedFolderRegistry } from './synced-folder-registry.test-helper.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const TOKEN = `header.${Buffer.from(JSON.stringify({ sub: 'user-synthetic' })).toString('base64url')}.synthetic-US007-access-secret`;
const BODY = 'synthetic-US007-private-error-body';
const call = (args: Record<string, unknown> = {}) => ({
  tool: 'exec',
  arguments: { command: 'pwd', ...args },
  client: { name: 'routing-test' },
  signal: new AbortController().signal,
});
const content = (result: Awaited<ReturnType<typeof dispatchFederatedTool>>) =>
  result.structuredContent as {
    error?: { code: string; message: string; retryable?: boolean };
    brains?: unknown[];
    stdout?: string;
  };

async function fixture(
  readApi?: (
    url: URL,
    authorization?: string,
    requestBody?: unknown,
  ) => { status: number; body: unknown } | undefined,
) {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const requests: {
    name: string;
    arguments: Record<string, unknown>;
    authorization?: string;
    agentName?: string;
    connectionId?: string;
  }[] = [];
  let status = 200;
  let apiStatus: number | undefined;
  let errorCode: string | undefined;
  let brains: unknown[] = [];
  let invalidList = false;
  let listError: Record<string, unknown> | undefined;
  let callRefusal: Response | undefined;
  const answers = new Map<string, Record<string, unknown>>();
  const served = new Map<string, { readonly body: Uint8Array; readonly etag: string }>();
  const downloads: { url?: string; authorization?: string }[] = [];
  let onList: (() => void) | undefined;
  const apiRequests: { method?: string; url?: string; authorization?: string; body?: unknown }[] =
    [];
  const identities: {
    door: 'mcp' | 'api';
    type?: string | string[];
    sessionId?: string | string[];
    sessionName?: string | string[];
  }[] = [];
  const server = createHttpServer(async (request, response) => {
    if (request.method !== 'GET' || request.url?.includes('/v1/'))
      identities.push({
        door: request.url?.includes('/v1/') ? 'api' : 'mcp',
        type: request.headers['openknowledge-connection-type'],
        sessionId: request.headers['openknowledge-session-id'],
        sessionName: request.headers['openknowledge-session-name'],
      });
    const bytes = request.method === 'GET' ? served.get(request.url ?? '') : undefined;
    if (bytes !== undefined) {
      downloads.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.body.byteLength),
        etag: bytes.etag,
      });
      response.end(bytes.body);
      return;
    }
    if (request.url?.includes('/v1/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      const requestBody: unknown = text === '' ? undefined : JSON.parse(text);
      apiRequests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        ...(requestBody === undefined ? {} : { body: requestBody }),
      });
      const read = readApi?.(
        new URL(request.url, 'http://localhost'),
        request.headers.authorization,
        requestBody,
      );
      response.writeHead(read?.status ?? apiStatus ?? (request.method === 'GET' ? 200 : 201), {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(read?.body ?? { answeredBy: 'cloud-api' }));
      return;
    }
    if (request.method === 'GET') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({
      ...body.params,
      authorization: request.headers.authorization,
      agentName: request.headers['openknowledge-session-name'],
      connectionId: request.headers['openknowledge-session-id'],
    });
    if (body.params.name === 'brains') onList?.();
    if (callRefusal !== undefined) {
      response.writeHead(callRefusal.status, Object.fromEntries(callRefusal.headers));
      response.end(await callRefusal.clone().text());
      return;
    }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        status === 200
          ? {
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [{ type: 'text', text: 'served' }],
                structuredContent:
                  body.params.name === 'brains'
                    ? listError
                      ? { error: listError }
                      : invalidList
                        ? { wrong: [] }
                        : { brains }
                    : (answers.get(body.params.name) ?? {
                        stdout: String(body.params.arguments.cwd ?? '/'),
                      }),
                _meta: { ignored: true },
                resultType: 'ignored',
              },
            }
          : {
              jsonrpc: '2.0',
              id: 1,
              error: {
                message: BODY + TOKEN,
                ...(errorCode
                  ? { data: { code: errorCode, retryable: true, appliedNothing: true } }
                  : {}),
              },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TCP listener missing');
  const resource = `http://127.0.0.1:${address.port}/mcp`;
  writeFederatedMcpPointer(home, {
    resource,
    issuer: 'https://issuer.invalid',
    keyringService: 'synthetic-keyring',
  });
  const options = { home, startupCwd: home, env: {} };
  const serveToken = async (
    kind:
      | 'token'
      | 'signed-out'
      | 'renewal-failed'
      | 'timeout'
      | 'unavailable'
      | 'bad-request' = 'token',
  ) => {
    const socket = await serveCloudTokens(home, async () =>
      kind === 'token'
        ? { kind, token: { token: TOKEN, expiresAt: Date.now() + 600_000 } }
        : { kind },
    );
    cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  };
  const signInCli = async (pointer = { resource, issuer: 'https://issuer.invalid' }) => {
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'account.json'),
      JSON.stringify({ ...pointer, keyringService: 'synthetic-keyring' }),
    );
  };
  return {
    home,
    options,
    resource,
    requests,
    apiRequests,
    identities,
    downloads,
    serveToken,
    signInCli,
    response(value: number, code?: string) {
      status = value;
      errorCode = code;
    },
    apiResponse(value: number) {
      apiStatus = value;
    },
    projects(value: unknown[]) {
      brains = value;
    },
    invalidList() {
      invalidList = true;
    },
    refuseList(error: Record<string, unknown>) {
      listError = error;
    },
    refuseCalls(response: Response) {
      callRefusal = response;
    },
    answer(tool: string, structuredContent: Record<string, unknown>) {
      answers.set(tool, structuredContent);
    },
    serve(url: string, body: Uint8Array, etag: string) {
      served.set(url, { body, etag });
    },
    whenListed(hook: () => void) {
      onList = hook;
    },
  };
}

describe('openknowledge open', () => {
  const brain = 'inkeep/mcp-design';
  const brainId = '1cbe628a-1f8f-40f8-b20b-c8ab656f3066';
  async function openPage(home: string, path: string, selected: string, qualified = selected) {
    const output: string[] = [];
    const opened: string[] = [];
    const command = cloudOpenCommand({
      cwd: home,
      home,
      env: {},
      out: (text) => output.push(text),
      err: vi.fn(),
      launch: (url) => {
        opened.push(url);
        return true;
      },
    }).exitOverride();
    await command.parseAsync([path, '--brain', selected, '--json'], { from: 'user' });
    expect(JSON.parse(output.join(''))).toEqual({
      opened: true,
      brain: qualified,
      kind: 'doc',
      path,
    });
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0] ?? '');
    expect(url).toMatchObject({ protocol: 'openknowledge-cloud:', host: 'open' });
    return Object.fromEntries(url.searchParams);
  }

  async function expectCloudOpen(path: string) {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const f = await fixture();
    await f.serveToken();
    f.projects([{ id: brainId, qualifiedName: brain }]);
    const query = await openPage(f.home, path, brain);
    expect(query).toEqual({
      brain: `${new URL(f.resource).origin}/brains/${brainId}`,
      path,
    });
    return f;
  }

  test.each([
    'Guide/Day One.md',
    'Logbook.mdx',
    'notes/beta.md.md',
    'Unwritten.md',
    'script.py',
    'script.py.md',
    'Logbook.mdx.mdx',
  ])('opens the Cloud file %s at the path typed', async (path) => {
    await expectCloudOpen(path);
  });

  test.each([
    { selector: 'mcp-design', form: 'bare' },
    { selector: brain, form: 'qualified' },
  ])(
    'a sign-in that changes deployment while open lists its brain by a $form name opens the brain it listed and asks no other deployment for it',
    async ({ selector }) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const f = await fixture();
      await f.serveToken();
      f.projects([{ id: brainId, qualifiedName: brain }]);
      const reachedOther: string[] = [];
      const other = createHttpServer((request, response) => {
        reachedOther.push(request.url ?? '');
        response.writeHead(404).end();
      });
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            other.close(() => resolve());
            other.closeAllConnections();
          }),
      );
      await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
      const address = other.address();
      if (address === null || typeof address === 'string') throw new Error('TCP listener missing');
      let switched = false;
      f.whenListed(() => {
        writeFederatedMcpPointer(f.home, {
          resource: `http://127.0.0.1:${address.port}/mcp`,
          issuer: 'https://issuer.invalid',
          keyringService: 'synthetic-keyring',
        });
        switched = true;
      });

      const query = await openPage(f.home, 'Guide/Day One.md', selector, brain);

      expect(switched, 'the sign-in moved while the brain list was answered').toBe(true);
      expect(query.path).toBe('Guide/Day One.md');
      expect(new URL(query.brain ?? '').pathname).toBe(`/brains/${brainId}`);
      expect(reachedOther.filter((url) => url.includes('/v1/'))).toEqual([]);
    },
  );

  test('keeps the open destination for a device brain', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const f = await fixture();
    const local = await createLocalFolderBrain('device', {
      stateRoot: join(f.home, '.openknowledge-cloud'),
      channel: 'cloud',
      files: { 'Device.md': '# Local page' },
    });
    expect(await openPage(f.home, 'Device.md', 'projects/device', 'this-device/device')).toEqual({
      brain: local.contentRoot,
      path: 'Device.md',
    });
  });
});

test('qualified Cloud forwarding obtains a real app socket token and sends no brains request', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({
    ...f.options,
    brain: 'acme/notes',
    env: { OK_BRAIN: 'projects/other' },
  });
  const result = await dispatch(call({ cwd: '/remote', brain: 'acme/wrong' }));
  expect(tokenOverride.deadlineTimers, 'token deadline timers on the fake clock').toBe(1);
  expect(content(result).stdout).toBe('/remote');
  expect(f.requests).toMatchObject([
    {
      name: 'exec',
      arguments: { brain: 'acme/notes', cwd: '/remote' },
      authorization: `Bearer ${TOKEN}`,
    },
  ]);
  expect(result).not.toHaveProperty('_meta');
  expect(result).not.toHaveProperty('resultType');
});

for (const kind of [
  'signed-out',
  'renewal-failed',
  'timeout',
  'unavailable',
  'bad-request',
  'no-app',
] as const) {
  test(`real socket ${kind} stays typed in dispatch and listing`, async () => {
    const f = await fixture();
    if (kind !== 'no-app') await f.serveToken(kind);
    const dispatch = createBrainDispatcher(f.options);
    const expected = `cloud-token-${kind}`;
    expect(content(await dispatch(call({ brain: 'acme/notes' }))).error?.code).toBe(expected);
    expect(content(await dispatch({ ...call(), tool: 'brains' })).error?.code).toBe(expected);
    expect(f.requests).toEqual([]);
  });
}

test('with the app signed in and not running, a Cloud call that cannot start it says so and does not use the terminal sign-in', async () => {
  const f = await fixture();
  await f.signInCli();
  let tokenCalls = 0;
  const auth = {
    token: async () => {
      tokenCalls++;
      return { token: TOKEN, expiresAt: Date.now() + 600_000 };
    },
  };
  const dispatch = createBrainDispatcher({ ...f.options, cliAuth: auth });
  expect(content(await dispatch(call({ brain: 'acme/notes' }))).error).toEqual({
    code: 'cloud-token-no-app',
    message:
      "OpenKnowledge is not running, so the app's sign-in on this computer could not be used, and nothing ran.",
    retryable: true,
  });
  expect(tokenCalls).toBe(0);
  expect(f.requests).toEqual([]);
});

test('OSS lists and calls a signed-in Cloud brain without a vendor download', async () => {
  ossInstall();
  const f = await fixture();
  vi.stubEnv('OK_CLOUD_ORIGIN', new URL(f.resource).origin);
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const dispatch = createBrainDispatcher(f.options);
  const listed = await dispatch({ ...call(), tool: 'brains', readOnly: true });
  const result = await dispatch({
    ...call({ brain: 'acme/notes', cwd: '/remote' }),
    readOnly: true,
  });
  expect(content(listed).brains).toEqual([
    expect.objectContaining({ id: 'cloud-id', qualifiedName: 'acme/notes' }),
  ]);
  expect(content(result).stdout).toBe('/remote');
  expect(f.requests.map(({ name }) => name)).toEqual(['brains', 'exec']);
});

test('a standalone CLI sign-in reaches Cloud without a desktop account pointer', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  await f.signInCli();
  const dispatch = createBrainDispatcher({
    ...f.options,
    cliAuth: { token: async () => ({ token: TOKEN, expiresAt: Date.now() + 600_000 }) },
  });
  expect(content(await dispatch(call({ brain: 'acme/notes' }))).stdout).toBe('/');
  expect(f.requests).toMatchObject([{ authorization: `Bearer ${TOKEN}` }]);
});

test('healthy empty listing differs from malformed listing and preserves transport failures', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher(f.options);
  expect(content(await dispatch({ ...call(), tool: 'brains' }))).toEqual({ brains: [] });
  f.invalidList();
  expect(content(await dispatch({ ...call(), tool: 'brains' })).error?.code).toBe('api-unreadable');
  f.response(503);
  expect(content(await dispatch({ ...call(), tool: 'brains' })).error).toMatchObject({
    code: 'brain-unavailable',
    retryable: true,
  });
});

for (const [status, code] of [
  [401, 'cloud-sign-in-refused'],
  [404, 'unknown-brain'],
  [503, 'brain-unavailable'],
] as const) {
  test(`HTTP ${status} has a bounded typed outcome without response bodies or credentials`, async () => {
    const f = await fixture();
    await f.serveToken();
    f.response(status);
    const result = await createBrainDispatcher(f.options)(call({ brain: 'acme/notes' }));
    expect(content(result).error?.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain(BODY);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(f.requests.map((request) => request.name)).toEqual(['exec']);
  });
}

test('Cloud refusing the brain list and a brain call from a too-old app gives the running app’s update command and download page', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => vi.unstubAllEnvs());
  const f = await fixture();
  await f.serveToken();
  const hosted = mcpClientOutdated(
    new Request(f.resource, { headers: { [CLOUD_REQUEST_HEADER.appVersion]: '0.80.0-cloud.1' } }),
    { jsonrpc: '2.0', id: 1, method: 'tools/call' },
    '0.90.0',
  );
  if (hosted === undefined) throw new Error('Cloud admitted an app below its floor');
  f.refuseCalls(Response.json(await hosted.json()));
  const dispatch = createBrainDispatcher(f.options);
  const refusal = {
    code: 'client-outdated',
    retryable: false,
    message: expect.stringContaining(
      'This OpenKnowledge app (0.80.0-cloud.1) is older than this Cloud brain supports (0.90.0 or newer), so nothing ran. Update the app (run `openknowledge-cloud update`, or download it from https://openknowledge.ai/download/cloud)',
    ),
  };
  expect(content(await dispatch({ ...call(), tool: 'brains' })).error).toMatchObject(refusal);
  expect(content(await dispatch(call({ brain: 'acme/notes' }))).error).toMatchObject(refusal);
  expect(f.requests.map((request) => request.name)).toEqual(['brains', 'exec']);
});

test.each([
  [403, 'forbidden', 65],
  [400, 'invalid-request', 64],
])(
  'a brain list Cloud refused with HTTP %i (%s) keeps that status and exits %i from brains --brain and a Cloud API command',
  async (status, code, exit) => {
    for (const [brain, run] of [
      ['notes', ['brains', '--brain', 'notes']],
      [
        'acme/notes',
        [
          'skills',
          '--brain',
          'acme/notes',
          '--args',
          JSON.stringify({ op: { kind: 'import', source: 'acme/normal' } }),
        ],
      ],
    ] as const) {
      const f = await fixture();
      await f.serveToken();
      f.refuseList({ code, status, message: 'Refused.', retryable: false });
      const dispatch = createBrainDispatcher({ ...f.options, brain });
      const results: Awaited<ReturnType<typeof dispatch>>[] = [];
      const output: string[] = [];
      const cli = createBrainCommand({
        name: 'test-ok',
        version: '1.2.3',
        cwd: f.options.startupCwd,
        dispatch: async (forwarded) => {
          const result = await dispatch(forwarded);
          results.push(result);
          return result;
        },
        local: async () => undefined,
        io: { out: (line) => output.push(line), err: (line) => output.push(line) },
      });
      expect(await cli.run([...run]), [run[0], ...output].join('\n')).toBe(exit);
      expect(results.map((result) => content(result).error)).toMatchObject([{ code, status }]);
      expect(f.apiRequests).toEqual([]);
    }
  },
);

test.each([
  [403, 'forbidden'],
  [400, 'invalid-request'],
])(
  'a brain list Cloud refused with HTTP %i (%s) keeps that status when open or upload chooses the brain',
  async (status, code) => {
    const f = await fixture();
    await f.serveToken();
    f.refuseList({ code, status, message: 'Refused.', retryable: false });
    expect(await resolveBrainOpenTarget({ ...f.options, brain: 'notes' })).toMatchObject({
      ok: false,
      error: { code, status },
    });
    expect(await resolveCloudBrain({ ...f.options, brain: 'notes' })).toMatchObject({
      ok: false,
      code,
      status,
    });
  },
);

test('opening a Cloud brain whose background process start was refused answers gateway-unavailable that is not retryable', async () => {
  const f = await fixture();
  await f.serveToken();
  const cause =
    "OpenKnowledge Cloud couldn't start because your account isn't logged in at this Mac's desktop. It can start once your account is logged in there.";
  expect(
    await resolveBrainOpenTarget({
      ...f.options,
      brain: 'notes',
      start: async () => ({ kind: 'failed', code: 'refused', cause }),
    }),
  ).toEqual({
    ok: false,
    error: { code: 'gateway-unavailable', message: cause, retryable: false },
  });
});

test('opening a Cloud brain through a background process older than this CLI answers server-outdated that is not retryable', async () => {
  const f = await fixture();
  await f.serveToken();
  const cause =
    'The OpenKnowledge Cloud background process (pid 4242) is older than this CLI, so nothing ran.';
  expect(
    await resolveBrainOpenTarget({
      ...f.options,
      brain: 'notes',
      start: async () => ({ kind: 'failed', code: 'older', cause }),
    }),
  ).toEqual({
    ok: false,
    error: { code: 'server-outdated', message: cause, retryable: false },
  });
});

test('reaching Cloud while the app is not running, through a background process older than this CLI, answers server-outdated that is not retryable', async () => {
  const f = await fixture();
  const cause =
    'The OpenKnowledge Cloud background process (pid 4242) is older than this CLI, so nothing ran.';
  await expect(
    createAppCloudBrains({
      home: f.home,
      tokenTimeoutMs: 40,
      start: async () => ({ kind: 'failed', code: 'older', cause }),
    }).list({ fresh: true }),
  ).rejects.toMatchObject({
    detail: { code: 'server-outdated', message: cause, retryable: false },
  });
});

test('a short name that is both a local and a Cloud brain asks which, naming both; unknown names refresh once', async () => {
  const f = await fixture();
  await f.serveToken();
  await createLocalFolderBrain('notes', {
    stateRoot: join(f.home, '.openknowledge'),
    channel: 'stable',
  });
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const brains = createBrainRouting(f.options);
  expect(await resolveFederated(brains, 'notes')).toMatchObject({
    ok: false,
    error: {
      code: 'ambiguous-brain',
      message:
        '`notes` names both a local brain and an OpenKnowledge Cloud brain, so nothing ran. It could be acme/notes or this-device/notes.',
    },
  });
  f.requests.length = 0;
  expect(await resolveFederated(brains, 'unknown')).toMatchObject({
    ok: false,
    error: {
      code: 'unknown-brain',
      message: 'No reachable brain is named `unknown`. Use one of: acme/notes, this-device/notes.',
    },
  });
  expect(f.requests.map((request) => request.name)).toEqual(['brains']);
});

test('Cloud ID and synced-folder pins retain their qualified identity and listing annotations', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const byId = createBrainRouting({ ...f.options, env: { OK_BRAIN_ID: 'cloud-id' } });
  expect(await resolveFederated(byId, undefined)).toMatchObject({
    ok: true,
    project: { name: 'notes' },
  });
  const folder = join(f.home, 'synced');
  await mkdir(join(folder, 'nested'), { recursive: true });
  writeSyncedFolderRegistry(join(f.home, '.openknowledge'), [
    { folder, projectUrl: 'https://cloud.invalid/projects/cloud-id' },
  ]);
  const dispatch = createBrainDispatcher({ ...f.options, startupCwd: join(folder, 'nested') });
  expect(content(await dispatch({ ...call(), tool: 'brains' })).brains).toEqual([
    {
      id: 'cloud-id',
      name: 'notes',
      displayName: 'notes',
      qualifiedName: 'acme/notes',
      pinned: true,
      folder: realpathSync(folder),
    },
  ]);
});

test('an unpinned terminal resolves a synced folder from its cwd, nested or spelled in another case', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const folder = join(f.home, 'Synced');
  const nested = join(folder, 'Deep', 'Notes');
  await mkdir(nested, { recursive: true });
  const unbound = join(f.home, 'Synced-elsewhere');
  await mkdir(unbound);
  writeSyncedFolderRegistry(join(f.home, '.openknowledge'), [
    { folder, projectUrl: 'https://cloud.invalid/projects/cloud-id' },
  ]);
  const resolved = (startupCwd: string) =>
    resolveFederated(createBrainRouting({ ...f.options, startupCwd, env: {} }), undefined);
  expect(await resolved(nested)).toMatchObject({
    ok: true,
    project: { name: 'notes', folder: realpathSync.native(folder) },
  });
  const respelled = join(f.home, 'SYNCED', 'deep', 'notes');
  if (existsSync(respelled))
    expect(await resolved(respelled)).toMatchObject({ ok: true, project: { name: 'notes' } });
  expect(await resolved(unbound)).toMatchObject({ ok: false });
  expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
});

test("a terminal the app pinned to a Cloud brain acts on that brain inside another brain's synced folder and in a folder of no brain, and the brain list says which", async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([
    { id: 'cloud-pinned', qualifiedName: 'acme/pinned' },
    { id: 'cloud-synced', qualifiedName: 'acme/synced' },
  ]);
  const synced = join(f.home, 'Synced');
  const noBrain = join(f.home, 'Downloads');
  await mkdir(synced);
  await mkdir(noBrain);
  writeSyncedFolderRegistry(join(f.home, '.openknowledge'), [
    { folder: synced, projectUrl: 'https://cloud.invalid/projects/cloud-synced' },
  ]);
  const pinned = { OK_BRAIN_ID: 'cloud-pinned' };
  const resolved = (startupCwd: string, env: Record<string, string>) =>
    resolveFederated(createBrainRouting({ ...f.options, startupCwd, env }), undefined);

  expect(await resolved(synced, pinned)).toMatchObject({ ok: true, project: { name: 'pinned' } });
  expect(await resolved(noBrain, pinned)).toMatchObject({ ok: true, project: { name: 'pinned' } });
  expect(await resolved(synced, {})).toMatchObject({ ok: true, project: { name: 'synced' } });
  expect(await resolved(noBrain, {})).toMatchObject({
    ok: false,
    error: { code: 'brain-required' },
  });

  const listed = content(
    await createBrainDispatcher({ ...f.options, startupCwd: synced, env: pinned })({
      ...call(),
      tool: 'brains',
    }),
  ).brains;
  expect(listed).toEqual([
    expect.objectContaining({ qualifiedName: 'acme/pinned', pinned: true }),
    expect.not.objectContaining({ pinned: true }),
  ]);
});

test.skipIf(process.platform === 'win32')(
  'invalid responses and insecure endpoint permissions are typed at the actual Unix socket boundary',
  async () => {
    const f = await fixture();
    const path = cloudTokenSocketPath(f.home);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const socket = createSocketServer((connection) =>
      connection.once('data', () => connection.end('not-json\n')),
    );
    await new Promise<void>((resolve) => socket.listen({ path }, resolve));
    await chmod(path, 0o600);
    cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
    const dispatch = createBrainDispatcher(f.options);
    expect(content(await dispatch(call({ brain: 'acme/notes' }))).error?.code).toBe(
      'cloud-token-invalid-response',
    );
    await chmod(path, 0o666);
    const unsafe = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    expect(unsafe).toMatchObject({ code: 'cloud-token-permission-denied', retryable: false });
    expect(unsafe?.message).toContain('safety check');
    expect(unsafe?.message).toContain('Report this');
    expect(unsafe?.message).toContain('permissions');
    expect(unsafe?.message).not.toMatch(/sandbox|sign in|signed in|reopen|restart|retry/i);
    await chmod(path, 0o600);
    await chmod(dirname(path), 0o770);
    const sharedFolder = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    await chmod(dirname(path), 0o700);
    expect(sharedFolder).toEqual(unsafe);
  },
);

test('malformed Cloud brain entries cannot masquerade as a healthy empty account', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ qualifiedName: 'acme/' }]);
  expect(
    content(await createBrainDispatcher(f.options)({ ...call(), tool: 'brains' })).error?.code,
  ).toBe('api-unreadable');
});

test.for([
  ['plain', 'brain-unavailable'],
  ['json', 'brain-unavailable'],
  ['plain', 'api-blocked'],
  ['json', 'api-blocked'],
])(
  'a refused save reports the HTTP status without assigning a responder in %s output (%s)',
  async ([format, code], { signal }) => {
    const f = await fixture();
    writeFederatedMcpPointer(f.home, null);
    await f.signInCli();
    const cfRay = '0123456789abcdef-SJC';
    const blocked = code === 'api-blocked';
    f.refuseCalls(
      blocked
        ? new Response('<p>private page</p>', {
            status: 403,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cf-ray': cfRay },
          })
        : Response.json('Request refused', { status: 403 }),
    );
    const out: string[] = [];
    const err: string[] = [];
    const cli = createBrainCommand({
      name: 'openknowledge-cloud',
      version: '1.0.0',
      cwd: f.home,
      signal,
      env: {},
      dispatch: createBrainDispatcher({
        ...f.options,
        cliAuth: { token: async () => ({ token: TOKEN, expiresAt: Date.now() + 600_000 }) },
      }),
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    });
    const command = 'cat > notes.md';
    const stdin = 'Weekly planning notes.';
    const flags = format === 'json' ? ['--json'] : [];
    const exit = await cli.run([
      'exec',
      '--brain',
      'acme/notes',
      ...flags,
      '--args',
      JSON.stringify({ stdin }),
      command,
    ]);
    expect(f.requests.map(({ name, arguments: args }) => ({ name, args }))).toMatchObject([
      { name: 'exec', args: { command, stdin } },
    ]);
    expect(exit).toBe(69);
    const diagnostic = err.join('').trim();
    if (format === 'json') {
      const { error } = JSON.parse(out.join(''));
      expect(error).toMatchObject({
        code,
        retryable: false,
        data: { appliedNothing: false, ...(blocked ? { cfRay } : {}) },
      });
      expect(diagnostic).toBe(`${code}: ${error.message}`);
    } else {
      expect(out.join('')).toBe('');
    }
    expect(diagnostic).toContain('read the current state before trying again');
    expect(diagnostic).toContain(`${code}: The request returned HTTP 403.`);
    if (blocked) {
      expect(diagnostic).toContain(cfRay);
      expect(diagnostic).not.toContain('private page');
    }
  },
);

test('lost Cloud responses remain uncertain and are never replayed', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({
    ...f.options,
    fetch: async (request) => {
      const response = await fetch(request);
      await response.text();
      throw new Error('response lost after execution');
    },
  });
  const result = await dispatch(call({ brain: 'acme/notes' }));
  expect(content(result).error).toMatchObject({
    code: 'cloud-request-interrupted',
    retryable: false,
    message: expect.stringContaining('may have run'),
  });
  expect(f.requests.map((request) => request.name)).toEqual(['exec']);
});

test.each([
  [{ CLAUDECODE: '1' }, '"openknowledge exec:*"'],
  [{ CODEX_THREAD_ID: 'thread-1' }, 'prefix_rule(pattern = ["openknowledge", ['],
  [{ CURSOR_AGENT: '1' }, 'In Cursor, approve running it outside the sandbox'],
  [{ OK_AGENT_NAME: 'codex' }, 'add prefix_rule('],
])(
  'a blocked sign-in names the setting for the agent that ran the command (%o)',
  async (env, remedy) => {
    const f = await fixture();
    await f.serveToken();
    tokenOverride.kind = 'blocked';
    const dispatch = createBrainDispatcher({ ...f.options, env });
    const blocked = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    expect(blocked?.code).toBe('local-connection-blocked');
    expect(blocked?.message).toContain("Allow this command to run outside the agent's sandbox");
    expect(blocked?.message).toContain(remedy);
  },
);

test('in a Claude chat the app started, a blocked connection first says to reopen the chat', () => {
  const message = blockedConnectionMessage({ CLAUDECODE: '1', OK_LOOPBACK_VIA_SANDBOX_PROXY: '1' });
  expect(message.indexOf('reopen it first')).toBeGreaterThan(-1);
  expect(message.indexOf('reopen it first')).toBeLessThan(
    message.indexOf('sandbox.excludedCommands'),
  );
  expect(blockedConnectionMessage({ CLAUDECODE: '1' })).not.toContain('reopen');
  expect(
    blockedConnectionMessage({ CLAUDECODE: '1', OK_LOOPBACK_VIA_SANDBOX_PROXY: '1' }, 'cloud'),
  ).not.toContain('reopen');
  expect(
    blockedConnectionMessage({ CODEX_THREAD_ID: 't', OK_LOOPBACK_VIA_SANDBOX_PROXY: 'codex' }),
  ).not.toContain('reopen');
});

test('a blocked connection from an unrecognized agent keeps the general advice only', async () => {
  const f = await fixture();
  await f.serveToken();
  tokenOverride.kind = 'blocked';
  const blocked = content(
    await createBrainDispatcher({ ...f.options, env: { GEMINI_CLI: '1' } })(
      call({ brain: 'acme/notes' }),
    ),
  ).error;
  expect(blocked?.message).not.toMatch(/excludedCommands|prefix_rule|In Cursor/);
});

test('a sandbox proxy that refuses the Cloud host is a blocked connection, and nothing ran', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({
    ...f.options,
    fetch: async () => {
      const refused = Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
        name: 'AbortError',
        code: 'UND_ERR_ABORTED',
      });
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('Request was cancelled.', { cause: refused }), { code: 0 }),
      });
    },
  });
  const result = await dispatch(call({ brain: 'acme/notes' }));
  expect(content(result).error).toMatchObject({
    code: 'local-connection-blocked',
    retryable: false,
    message: expect.stringContaining('nothing ran'),
  });
  expect(content(await dispatch({ ...call(), tool: 'brains' })).error).toMatchObject({
    code: 'local-connection-blocked',
    retryable: false,
    message: expect.stringContaining('nothing ran'),
  });
});

test('the sandbox remedy names every registered brain command except the ones that must keep asking', () => {
  const registered = brainToolDefinitions().map(({ name }) => name);
  expect(sandboxRemedyCommands()).toEqual(
    registered.filter((name) => !COMMANDS_THAT_KEEP_ASKING.includes(name)),
  );
  expect(COMMANDS_THAT_KEEP_ASKING).toEqual(['skills']);
  const claude = blockedConnectionMessage({ CLAUDECODE: '1' });
  const codex = blockedConnectionMessage({ CODEX_THREAD_ID: 'thread-1' });
  for (const name of sandboxRemedyCommands()) {
    expect(claude).toContain(`"${CLI_IDENTITIES.stable.commandName} ${name}:*"`);
    expect(codex).toContain(`"${name}"`);
  }
  for (const name of [
    ...COMMANDS_THAT_KEEP_ASKING,
    ...cloudApiToolDefinitions().map(({ name }) => name),
  ]) {
    expect(claude).not.toContain(` ${name}:*"`);
    expect(codex).not.toContain(`"${name}"`);
  }
});

test('an unreachable Cloud is cloud-offline, retryable and nothing is sent', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({
    ...f.options,
    fetch: async (request) => {
      const closed = createSocketServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const address = closed.address();
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      if (address === null || typeof address === 'string') throw new Error('no port');
      return fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: request.method,
        body: await request.text(),
      });
    },
  });
  const result = await dispatch(call({ brain: 'acme/notes' }));
  expect(content(result).error).toMatchObject({ code: 'cloud-offline', retryable: true });
  expect(f.requests).toEqual([]);
});

test('a workspace command reaches Cloud with its own arguments and no brain pin', async () => {
  const f = await fixture();
  await f.serveToken();
  const user = { id: 'usr_7km2xp9qa4ls', name: 'Ada', email: 'ada@example.com', image: null };
  const page = { items: [{ user, role: 'member', status: 'active' }], nextCursor: null };
  f.answer('members', page);
  const dispatch = createBrainDispatcher(f.options);
  const result = await dispatch({
    ...call(),
    tool: 'members',
    arguments: { op: { kind: 'list_workspace', workspaceId: 'acme' } },
    readOnly: true,
  });
  expect(content(result).error).toBeUndefined();
  expect(result.structuredContent).toEqual(page);
  expect(f.requests).toMatchObject([
    { name: 'members', arguments: { op: { kind: 'list_workspace', workspaceId: 'acme' } } },
  ]);
  expect(f.requests[0]?.arguments).not.toHaveProperty('project');
});

test('brains list with a workspaceId reaches Cloud as an account call, even with a brain pinned', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({ ...f.options, brain: 'acme/notes' });
  const result = await dispatch({
    ...call(),
    tool: 'brains',
    arguments: { op: { kind: 'list', workspaceId: 'acme' } },
    readOnly: true,
  });
  expect(content(result).error).toBeUndefined();
  expect(f.requests).toMatchObject([
    { name: 'brains', arguments: { op: { kind: 'list', workspaceId: 'acme' } } },
  ]);
  expect(f.requests).toHaveLength(1);
});

test('brains list page fields without a workspaceId are refused with a brain pinned, and nothing reaches Cloud', async () => {
  const f = await fixture();
  await f.serveToken();
  const dispatch = createBrainDispatcher({ ...f.options, brain: 'acme/notes' });
  const result = await dispatch({
    ...call(),
    tool: 'brains',
    arguments: { op: { kind: 'list', limit: 5, includeTotalCount: true } },
    readOnly: true,
  });
  expect(content(result).error).toMatchObject({ code: 'invalid-request', retryable: false });
  expect(f.requests).toEqual([]);
});

test('a bug report with no brain reaches Cloud once as an account call without a brain', async () => {
  const f = await fixture();
  await f.serveToken();
  const receipt = { reference: 'PRD-1234', reportId: '33333333-3333-4333-8333-333333333333' };
  f.answer('bug_report', receipt);
  const report = {
    summary: 'exec timed out reading a large page',
    details: 'exec cat guides/setup.md answered timeout after 30 seconds.',
    approval: 'asked',
  };
  const dispatch = createBrainDispatcher(f.options);
  const result = await dispatch({ ...call(), tool: 'bug_report', arguments: report });
  expect(content(result).error).toBeUndefined();
  expect(result.structuredContent).toMatchObject(receipt);
  expect(f.requests).toMatchObject([{ name: 'bug_report', arguments: report }]);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]?.arguments).not.toHaveProperty('brain');
  expect(f.requests[0]?.arguments).not.toHaveProperty('project');
  expect(f.apiRequests).toEqual([]);
});

test('a workspace command without a Cloud sign-in says how to sign in and sends nothing', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  const dispatch = createBrainDispatcher(f.options);
  const result = await dispatch({
    ...call(),
    tool: 'workspaces',
    arguments: { op: { kind: 'list' } },
    readOnly: true,
  });
  expect(content(result).error?.code).toBe('cloud-sign-in-required');
  expect(content(result).error?.message).toBe(
    'Not signed in to OpenKnowledge on this computer. The app, or `openknowledge login` in a terminal, signs this computer in.',
  );
  expect(f.requests).toEqual([]);
});

test('a Cloud command keeps the sign-in advice when the app sign-in cannot be opened, and tries opening it once', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  let opens = 0;
  const dispatch = createBrainDispatcher({
    ...f.options,
    openSignIn: async () => {
      opens++;
      return false;
    },
  });
  const create = () =>
    dispatch({
      ...call(),
      tool: 'brains',
      arguments: { op: { kind: 'create', alias: 'x', workspaceId: 'w', name: 'x' } },
    });
  for (const result of [await create(), await create()])
    expect(content(result).error).toMatchObject({
      code: 'cloud-sign-in-required',
      message:
        'Not signed in to OpenKnowledge on this computer. The app, or `openknowledge login` in a terminal, signs this computer in.',
    });
  expect(opens).toBe(1);
  expect(f.requests).toEqual([]);
});

test('a CLI sign-in held by a pending login says to wait for it, not to start another login', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  await f.signInCli();
  const dispatch = createBrainDispatcher({
    ...f.options,
    cliAuth: {
      token: async () => {
        throw new CliAuthBusyError();
      },
    },
  });
  const error = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(error?.code).toBe('cloud-cli-auth-unavailable');
  expect(error?.message).toContain('Another CLI sign-in is still waiting for a browser');
  expect(error?.message).not.toContain('openknowledge login');
  expect(f.requests).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a CLI sign-in whose state folder is not writable names that folder and the cause, and is not retryable',
  async () => {
    const f = await fixture();
    writeFederatedMcpPointer(f.home, null);
    await f.signInCli();
    const directory = join(openKnowledgeUserHomeDir(f.home), 'cloud-cli');
    await chmod(directory, 0o500);
    cleanups.push(() => chmod(directory, 0o700));
    const { createCliCloudAuth } = await import('../commands/cli-auth.ts');
    const dispatch = createBrainDispatcher({ ...f.options, cliAuth: createCliCloudAuth(f.home) });
    const error = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    expect(error).toMatchObject({ code: 'cloud-cli-auth-unavailable', retryable: false });
    expect(error?.message).toContain(directory);
    expect(error?.message).toContain('Cause: unable to open database file');
    expect(outsideTempDir(error?.message)).not.toContain('Sign in in the OpenKnowledge app');
    expect(f.requests).toEqual([]);
  },
);

test.each([
  {
    cause: Object.assign(
      new Error("EPERM: operation not permitted, chmod '/synthetic/cloud-cli/owner.sqlite'"),
      { code: 'EPERM' },
    ),
    retryable: false,
    advises: 'is not writable',
  },
  {
    cause: new Error('A default keychain could not be found.'),
    retryable: false,
    advises: 'system credential store',
  },
  {
    cause: new Error('synthetic unexpected failure'),
    retryable: true,
    advises: 'Sign in in the OpenKnowledge app',
  },
])(
  'a CLI sign-in that fails with "$cause.message" keeps that cause and says retryable: $retryable',
  async ({ cause, retryable, advises }) => {
    const f = await fixture();
    writeFederatedMcpPointer(f.home, null);
    await f.signInCli();
    const dispatch = createBrainDispatcher({
      ...f.options,
      cliAuth: {
        token: async () => {
          throw cause;
        },
      },
    });
    const error = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    expect(error).toMatchObject({ code: 'cloud-cli-auth-unavailable', retryable });
    expect(error?.message).toContain(advises);
    expect(error?.message).toContain(`Cause: ${cause.message}`);
    expect(f.requests).toEqual([]);
  },
);

const REFRESHABLE: StoredCloudCredential = {
  clientId: 'cli-client',
  refreshToken: 'synthetic-refresh',
  accessToken: null,
  session: null,
  accountId: 'usr_synthetic001',
  accountEmail: null,
};

test.each([
  {
    name: 'Cloud cannot be reached during discovery',
    read: async () => REFRESHABLE,
    unreachable: 'discovery',
    retryable: true,
    advises: 'Retry once Cloud can be reached',
    cause: 'Could not reach',
    withholds: 'Sign in in the OpenKnowledge app',
  },
  {
    name: 'the credential store cannot read the saved sign-in',
    read: async () => {
      throw new CloudKeyringUnavailableError(new Error('synthetic store refusal'), true);
    },
    unreachable: 'nothing',
    retryable: false,
    advises: 'system credential store',
    cause: 'synthetic store refusal',
    withholds: 'Retry once Cloud can be reached',
  },
  {
    name: 'the credential store fails while reading the saved sign-in',
    read: async () => {
      throw new CloudKeyringReadError(new Error('synthetic read failure'), true);
    },
    unreachable: 'nothing',
    retryable: false,
    advises: 'system credential store',
    cause: 'synthetic read failure',
    withholds: 'Retry once Cloud can be reached',
  },
  {
    name: 'the token endpoint cannot be reached during a refresh',
    read: async () => REFRESHABLE,
    unreachable: 'token',
    retryable: true,
    advises: 'Retry',
    cause: 'Cause: Token endpoint unreachable: fetch failed',
    withholds: 'Sign in in the OpenKnowledge app',
  },
])(
  'a CLI sign-in read through the real token path when $name keeps that cause and says retryable: $retryable',
  async ({ read, unreachable, retryable, advises, cause, withholds }) => {
    const f = await fixture();
    writeFederatedMcpPointer(f.home, null);
    const origin = new URL(f.resource).origin;
    const issuer = origin;
    await f.signInCli({ resource: f.resource, issuer });
    const store: CloudCredentialStore = {
      backend: async () => 'keyring',
      read,
      write: async () => 'durable' as const,
      clear: async () => {},
      list: async () => [],
    };
    const { createCliCloudAuth } = await import('../commands/cli-auth.ts');
    const cliAuth = createCliCloudAuth(f.home, {
      store,
      createAuth: (deps) =>
        createNativeAccountAuth({
          ...deps,
          env: { OK_CLOUD_ISSUER: issuer },
          fetchImpl: async (url) => {
            if (unreachable === 'discovery') throw new TypeError('fetch failed');
            if (url === `${origin}/.well-known/oauth-protected-resource/mcp`)
              return Response.json({ resource: `${origin}/mcp`, authorization_servers: [issuer] });
            if (url === `${issuer}/.well-known/openid-configuration`)
              return Response.json({
                issuer,
                authorization_endpoint: `${issuer}/authorize`,
                token_endpoint: `${issuer}/token`,
                registration_endpoint: `${issuer}/register`,
                code_challenge_methods_supported: ['S256'],
              });
            if (url === `${issuer}/token` && unreachable === 'token')
              throw new TypeError('fetch failed');
            throw new Error(`Unexpected request: ${url}`);
          },
        }),
    });
    const dispatch = createBrainDispatcher({ ...f.options, cliAuth });
    const error = content(await dispatch(call({ brain: 'acme/notes' }))).error;
    expect(error).toMatchObject({ code: 'cloud-cli-auth-unavailable', retryable });
    expect(error?.message).toContain(advises);
    expect(error?.message).toContain(cause);
    expect(error?.message).not.toContain(withholds);
    expect(f.requests).toEqual([]);
  },
);

test('a signed-in CLI gets its renewed access token through the real token path', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  const origin = new URL(f.resource).origin;
  const issuer = origin;
  await f.signInCli({ resource: f.resource, issuer });
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async () => REFRESHABLE,
    write: async () => 'durable' as const,
    clear: async () => {},
    list: async () => [],
  };
  const { createCliCloudAuth } = await import('../commands/cli-auth.ts');
  const cliAuth = createCliCloudAuth(f.home, {
    store,
    createAuth: (deps) =>
      createNativeAccountAuth({
        ...deps,
        env: { OK_CLOUD_ISSUER: issuer },
        fetchImpl: async (url) => {
          if (url === `${origin}/.well-known/oauth-protected-resource/mcp`)
            return Response.json({ resource: `${origin}/mcp`, authorization_servers: [issuer] });
          if (url === `${issuer}/.well-known/openid-configuration`)
            return Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              registration_endpoint: `${issuer}/register`,
              code_challenge_methods_supported: ['S256'],
            });
          if (url === `${issuer}/token`)
            return Response.json({
              access_token: 'synthetic-access',
              refresh_token: 'synthetic-refresh-2',
              expires_in: 600,
            });
          throw new Error(`Unexpected request: ${url}`);
        },
      }),
  });
  const before = Date.now();
  const token = await cliAuth.token(f.resource);
  expect(token?.token).toBe('synthetic-access');
  expect(token?.expiresAt).toBeGreaterThan(before + 500_000);
});

test.each(['timeout', 'unavailable', 'invalid-response'] as const)(
  'an app that does not answer the token request (%s) is reported as the app not answering, not as a missing sign-in',
  async (kind) => {
    const f = await fixture();
    tokenOverride.kind = kind;
    const error = content(
      await createBrainDispatcher(f.options)(call({ brain: 'acme/notes' })),
    ).error;
    expect(error).toMatchObject({ code: `cloud-token-${kind}`, retryable: true });
    expect(error?.message).toContain('openknowledge ps');
    expect(error?.message).not.toContain('sign in, then retry');
    expect(f.requests).toEqual([]);
  },
);

test.each([
  { kind: 'renewal-failed', retryable: true, advises: 'sign in again in the app' },
  { kind: 'bad-request', retryable: false, advises: 'will not help' },
] as const)(
  'an app that answers the token request with $kind gives the remedy for $kind, not the app-not-answering advice',
  async ({ kind, retryable, advises }) => {
    const f = await fixture();
    tokenOverride.kind = kind;
    const error = content(
      await createBrainDispatcher(f.options)(call({ brain: 'acme/notes' })),
    ).error;
    expect(error).toMatchObject({ code: `cloud-token-${kind}`, retryable });
    expect(error?.message).toContain(advises);
    expect(error?.message).not.toContain('openknowledge ps');
    expect(f.requests).toEqual([]);
  },
);

test('the standalone CLI sign-in is used only while it has over five seconds left', async () => {
  const f = await fixture();
  const audiences: string[] = [];
  let expiresIn = 600_000;
  const auth = async () => ({
    token: async (audience: string) => {
      audiences.push(audience);
      return { token: TOKEN, expiresAt: Date.now() + expiresIn };
    },
  });
  expect(await standaloneCliSignIn(f.home, auth)).toBeUndefined();
  await f.signInCli();
  expect(
    await standaloneCliSignIn(f.home, auth, { audience: 'https://audience.invalid' }),
  ).toMatchObject({
    pointer: { resource: f.resource },
    token: TOKEN,
  });
  expect(audiences).toEqual(['https://audience.invalid']);
  expect(await standaloneCliSignIn(f.home, auth)).toMatchObject({ token: TOKEN });
  expiresIn = 4_000;
  expect(await standaloneCliSignIn(f.home, auth)).toBeUndefined();
  await expect(
    standaloneCliSignIn(f.home, async () => {
      throw new Error('keyring locked');
    }),
  ).rejects.toThrow('keyring locked');
});

test('an unreadable CLI sign-in reads as no sign-in and is reported to a caller that asks', async () => {
  const f = await fixture();
  const directory = join(openKnowledgeUserHomeDir(f.home), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'account.json'), '{not json');
  const auth = async () => ({
    token: async () => ({ token: TOKEN, expiresAt: Date.now() + 600_000 }),
  });
  expect(await standaloneCliSignIn(f.home, auth)).toBeUndefined();
  const unreadable: unknown[] = [];
  expect(
    await standaloneCliSignIn(f.home, auth, {
      onUnreadable: (error) => unreadable.push(error),
    }),
  ).toBeUndefined();
  expect(unreadable).toEqual([expect.any(SyntaxError)]);
});

const runningGateway = {
  url: 'http://127.0.0.1:1',
  token: 't',
  version: undefined,
  host: 'app' as const,
};

test('with the background app answering, account and brain API commands and hosted brains ops on a Cloud brain reach Cloud directly as this sign-in', async () => {
  for (const signIn of ['app', 'cli'] as const) {
    const f = await fixture();
    if (signIn === 'app') await f.serveToken();
    else {
      writeFederatedMcpPointer(f.home, null);
      await f.signInCli();
    }
    const gatewayCalls: string[] = [];
    const dispatch = createBrainDispatcher({
      ...f.options,
      cliAuth: { token: async () => ({ token: TOKEN, expiresAt: Date.now() + 600_000 }) },
      gateway: async () => ({
        live: async () => runningGateway,
        start: async () => ({ kind: 'live', gateway: runningGateway }),
        send: async (_gateway, forwarded) => {
          gatewayCalls.push(forwarded.tool);
          return {
            kind: 'answered',
            result: {
              content: [{ type: 'text', text: 'unknown tool' }],
              structuredContent: { error: { code: 'unknown-tool', message: 'unknown tool' } },
              isError: true,
            },
          };
        },
      }),
    });
    const account = await dispatch({
      ...call(),
      tool: 'workspaces',
      arguments: { op: { kind: 'list' } },
      readOnly: true,
    });
    const workspaceBrains = await dispatch({
      ...call(),
      tool: 'brains',
      arguments: { op: { kind: 'list', workspaceId: 'acme' } },
      readOnly: true,
    });
    const scoped = await dispatch({
      ...call(),
      tool: 'members',
      arguments: { brain: 'acme/notes', op: { kind: 'list' } },
      readOnly: true,
    });
    const hosted = [];
    for (const op of [{ kind: 'get', includeUsage: true }, { kind: 'get' }])
      hosted.push(
        await dispatch({
          ...call(),
          tool: 'brains',
          arguments: { brain: 'acme/notes', op },
          readOnly: true,
        }),
      );
    expect(content(account).error).toBeUndefined();
    expect(content(workspaceBrains).error).toBeUndefined();
    expect(content(scoped).error).toBeUndefined();
    expect(hosted.map((result) => content(result).error)).toEqual([undefined, undefined]);
    expect(gatewayCalls).toEqual([]);
    expect(f.requests).toMatchObject([
      { name: 'workspaces', authorization: `Bearer ${TOKEN}` },
      {
        name: 'brains',
        arguments: { op: { kind: 'list', workspaceId: 'acme' } },
        authorization: `Bearer ${TOKEN}`,
      },
      {
        name: 'members',
        arguments: { brain: 'acme/notes', op: { kind: 'list' } },
        authorization: `Bearer ${TOKEN}`,
      },
      {
        name: 'brains',
        arguments: { brain: 'acme/notes', op: { kind: 'get', includeUsage: true } },
        authorization: `Bearer ${TOKEN}`,
      },
      {
        name: 'brains',
        arguments: { brain: 'acme/notes', op: { kind: 'get' } },
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  }
});

test('skill import and the skill registry, which the Cloud MCP does not offer, reach the Cloud API directly as this sign-in', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const dispatch = createBrainDispatcher(f.options);
  const imported = await dispatch({
    ...call(),
    tool: 'skills',
    arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
    readOnly: false,
  });
  const searched = await dispatch({
    ...call(),
    tool: 'skill_registry',
    arguments: { op: { kind: 'search', query: 'review' } },
    readOnly: true,
  });
  expect(imported.structuredContent).toEqual({ answeredBy: 'cloud-api' });
  expect(searched.structuredContent).toEqual({ answeredBy: 'cloud-api' });
  expect(f.apiRequests).toEqual([
    {
      method: 'POST',
      url: '/brains/cloud-id/v1/brains/cloud-id/skills/import',
      authorization: `Bearer ${TOKEN}`,
      body: { source: 'acme/normal' },
    },
    {
      method: 'GET',
      url: '/v1/skill-registry/search?query=review',
      authorization: `Bearer ${TOKEN}`,
    },
  ]);
  expect(f.requests.map(({ name }) => name)).not.toContain('skills');
  expect(f.requests.map(({ name }) => name)).not.toContain('skill_registry');
});

test.each([
  [{}, { type: 'cli' }],
  [
    { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'claude-7' },
    { type: 'cli', sessionId: 'claude-7', sessionName: 'claude-code' },
  ],
  [{ CLAUDECODE: '1' }, { type: 'cli', sessionName: 'claude-code' }],
  [
    { OPENKNOWLEDGE_HOSTED_AGENT: '1', OK_CONNECTION_ID: 'thread-7', OK_AGENT_NAME: 'claude-code' },
    { type: 'desktop_acp_cli', sessionId: 'thread-7', sessionName: 'claude-code' },
  ],
])(
  'a CLI command with no background process sends its connection type and session to Cloud MCP and the Cloud API (%j)',
  async (env, expected) => {
    const f = await fixture();
    await f.serveToken();
    f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
    const dispatch = createBrainDispatcher({ ...f.options, env });
    await dispatch(call({ brain: 'acme/notes' }));
    await dispatch({
      ...call(),
      tool: 'skills',
      arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
      readOnly: false,
    });
    expect(f.requests.map(({ name }) => name)).toEqual(expect.arrayContaining(['brains', 'exec']));
    const mcp = f.identities.filter(({ door }) => door === 'mcp');
    expect(mcp).toHaveLength(f.requests.length);
    expect(new Set(mcp.map((identity) => JSON.stringify(identity)))).toEqual(
      new Set([JSON.stringify({ door: 'mcp', ...expected })]),
    );
    expect(f.identities.filter(({ door }) => door === 'api')).toEqual([
      { door: 'api', ...expected },
    ]);
  },
);

test('a Cloud API sign-in refusal on skill import and the skill registry gives the answer the Cloud MCP gives', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const dispatch = createBrainDispatcher(f.options);
  f.apiResponse(401);
  const imported = await dispatch({
    ...call(),
    tool: 'skills',
    arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
    readOnly: false,
  });
  const searched = await dispatch({
    ...call(),
    tool: 'skill_registry',
    arguments: { op: { kind: 'search', query: 'review' } },
    readOnly: true,
  });
  f.response(401);
  const forwarded = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(forwarded).toMatchObject({ code: 'cloud-sign-in-refused', retryable: true });
  expect(content(imported).error).toEqual(forwarded);
  expect(content(searched).error).toEqual(forwarded);
});

test('with only a CLI sign-in, skill import uses the brain token, the skill registry the API token, and a refusal asks for a CLI sign-in', async () => {
  const f = await fixture();
  writeFederatedMcpPointer(f.home, null);
  await f.signInCli();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const dispatch = createBrainDispatcher({
    ...f.options,
    cliAuth: {
      token: async (audience: string) => ({
        token: audience === 'https://issuer.invalid/v1' ? 'api-audience-token' : 'project-token',
        expiresAt: Date.now() + 600_000,
      }),
    },
  });
  const registry = {
    ...call(),
    tool: 'skill_registry',
    arguments: { op: { kind: 'search', query: 'review' } },
    readOnly: true,
  };
  await dispatch({
    ...call(),
    tool: 'skills',
    arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
    readOnly: false,
  });
  await dispatch(registry);
  expect(f.apiRequests.map(({ url, authorization }) => ({ url, authorization }))).toEqual([
    {
      url: '/brains/cloud-id/v1/brains/cloud-id/skills/import',
      authorization: 'Bearer project-token',
    },
    { url: '/v1/skill-registry/search?query=review', authorization: 'Bearer api-audience-token' },
  ]);
  f.apiResponse(401);
  expect(content(await dispatch(registry)).error).toMatchObject({
    code: 'cloud-sign-in-refused',
    retryable: true,
    message: expect.stringContaining('Cloud refused this CLI sign-in (HTTP 401).'),
  });
});

test('a sandbox proxy that refuses the Cloud API host on skill import and the skill registry is a blocked connection', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  let blocked = false;
  const dispatch = createBrainDispatcher({
    ...f.options,
    fetch: async (input, init) => {
      if (!blocked) return fetch(input, init);
      const refused = Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
        name: 'AbortError',
        code: 'UND_ERR_ABORTED',
      });
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('Request was cancelled.', { cause: refused }), { code: 0 }),
      });
    },
  });
  await dispatch({ ...call(), tool: 'brains' });
  blocked = true;
  const imported = await dispatch({
    ...call(),
    tool: 'skills',
    arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
    readOnly: false,
  });
  const searched = await dispatch({
    ...call(),
    tool: 'skill_registry',
    arguments: { op: { kind: 'search', query: 'review' } },
    readOnly: true,
  });
  const forwarded = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(forwarded).toMatchObject({ code: 'local-connection-blocked', retryable: false });
  expect(content(imported).error).toEqual(forwarded);
  expect(content(searched).error).toEqual(forwarded);
  expect(f.apiRequests).toEqual([]);
});

test('a skill import or registry search that never reached the Cloud API gives the offline answer a forwarded call gives', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  let unreachable = false;
  const dispatch = createBrainDispatcher({
    ...f.options,
    fetch: async (input, init) => {
      if (!unreachable) return fetch(input, init);
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    },
  });
  await dispatch({ ...call(), tool: 'brains' });
  unreachable = true;
  const imported = await dispatch({
    ...call(),
    tool: 'skills',
    arguments: { brain: 'acme/notes', op: { kind: 'import', source: 'acme/normal' } },
    readOnly: false,
  });
  const searched = await dispatch({
    ...call(),
    tool: 'skill_registry',
    arguments: { op: { kind: 'search', query: 'review' } },
    readOnly: true,
  });
  const forwarded = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(forwarded).toMatchObject({ code: 'cloud-offline', retryable: true });
  expect(content(imported).error).toEqual(forwarded);
  expect(content(searched).error).toMatchObject({
    code: 'cloud-offline',
    retryable: true,
    message: expect.stringContaining('nothing ran'),
  });
  expect(f.apiRequests).toEqual([]);
});

test('an app chat whose sign-in file has not arrived yet is told to retry, not to leave its sandbox', async () => {
  const f = await fixture();
  await f.serveToken();
  tokenOverride.kind = 'blocked';
  const dispatch = createBrainDispatcher({
    ...f.options,
    env: { CLAUDECODE: '1', OK_CLOUD_SIGN_IN_FILE: join(f.home, 'pending', 'sign-in.json') },
  });
  const pending = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(pending).toMatchObject({
    code: 'cloud-token-unavailable',
    retryable: true,
    message: expect.stringMatching(/nothing ran.*retry the same command/),
  });
  expect(pending?.message).not.toContain('sandbox');
  expect(f.requests).toEqual([]);
});

test("an app chat's account-level Cloud call, which its sign-in file never serves, is still told to leave the sandbox", async () => {
  const f = await fixture();
  await f.serveToken();
  tokenOverride.kind = 'blocked';
  const dispatch = createBrainDispatcher({
    ...f.options,
    env: { CLAUDECODE: '1', OK_CLOUD_SIGN_IN_FILE: join(f.home, 'pending', 'sign-in.json') },
  });
  const searched = content(
    await dispatch({
      ...call(),
      tool: 'skill_registry',
      arguments: { op: { kind: 'search', query: 'review' } },
      readOnly: true,
    }),
  ).error;
  expect(searched).toMatchObject({ code: 'local-connection-blocked', retryable: false });
  expect(searched?.message).toContain("Allow this command to run outside the agent's sandbox");
  expect(f.apiRequests).toEqual([]);
});

test('a Cloud credential built without an env still tells a chat with a pending sign-in file to retry', async () => {
  const f = await fixture();
  tokenOverride.kind = 'blocked';
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', join(f.home, 'pending', 'sign-in.json'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const cloud = createAppCloudBrains({ home: f.home, tokenTimeoutMs: 40 });
  await expect(cloud.credential()).rejects.toMatchObject({
    detail: { code: 'cloud-token-unavailable', retryable: true },
  });
});

test('a sign-in connection the sandbox refused says so, and says nothing ran', async () => {
  const f = await fixture();
  await f.serveToken();
  tokenOverride.kind = 'blocked';
  const dispatch = createBrainDispatcher(f.options);
  const blocked = content(await dispatch(call({ brain: 'acme/notes' }))).error;
  expect(blocked).toMatchObject({ code: 'local-connection-blocked', retryable: false });
  expect(blocked?.message).toContain('sandbox');
  expect(blocked?.message).toContain('nothing ran');
  expect(blocked?.message).toContain("Allow this command to run outside the agent's sandbox");
  expect(f.requests).toEqual([]);
});

async function cloudCommandWithAgentSession(
  cloud: Awaited<ReturnType<typeof fixture>>,
  gateway?: Parameters<typeof createBrainDispatcher>[0]['gateway'],
) {
  await cloud.serveToken();
  const dispatch = createBrainDispatcher({
    ...cloud.options,
    env: { OK_AGENT_NAME: 'review-agent', OK_CONNECTION_ID: 'review-connection' },
    gateway,
  });
  const output: string[] = [];
  const cli = createBrainCommand({
    name: 'test-ok',
    version: '1.2.3',
    cwd: cloud.options.startupCwd,
    dispatch,
    local: async () => undefined,
    io: { out: (line) => output.push(line), err: (line) => output.push(line) },
  });
  return { cli, output };
}

test.each([
  { tool: 'shared_with_me', op: { kind: 'lookup_content', path: 'shared.md' } },
  {
    tool: 'shared_with_me',
    op: {
      kind: 'write_content',
      documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      content: 'hello',
      mode: 'append',
    },
  },
  {
    tool: 'shared_with_me',
    op: {
      kind: 'find_replace_content',
      documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      find: 'old',
      replace: 'new',
    },
  },
])(
  '$tool $op.kind commands forward a file target without brain discovery or app gateway',
  async ({ tool, op }) => {
    const f = await fixture();
    const { cli, output } = await cloudCommandWithAgentSession(f, async () => ({
      live: async () => runningGateway,
      start: async () => ({ kind: 'live', gateway: runningGateway }),
      send: async () => {
        throw new Error('File calls must not be sent through the app gateway');
      },
    }));
    expect(
      await cli.run([
        tool,
        '--brain',
        '11111111-1111-4111-8111-111111111111',
        '--args',
        JSON.stringify({ op }),
      ]),
      output.join('\n'),
    ).toBe(0);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({
      name: tool,
      agentName: 'review-agent',
      connectionId: 'review-connection',
      arguments: {
        brain: '11111111-1111-4111-8111-111111111111',
        op,
      },
    });
  },
);

test.each([
  {
    brainId: '11111111-1111-4111-8111-111111111111',
    op: { kind: 'create_message', threadId: 'thread', body: 'hello' },
  },
  { brainId: 'cloud-brain-id', op: { kind: 'list', documentId: 'document' } },
])(
  'comments $op.kind resolves the Cloud brain ID through the brain list',
  async ({ brainId, op }) => {
    const f = await fixture();
    const qualifiedName = 'acme/notes';
    f.projects([{ id: brainId, qualifiedName }]);
    const { cli, output } = await cloudCommandWithAgentSession(f);

    expect(
      await cli.run(['comments', '--brain', brainId, '--args', JSON.stringify({ op })]),
      output.join('\n'),
    ).toBe(0);
    expect(f.requests).toMatchObject([
      { name: 'brains' },
      {
        name: 'comments',
        agentName: 'review-agent',
        connectionId: 'review-connection',
        arguments: { brain: qualifiedName, op },
      },
    ]);
  },
);

test('read_asset saved with --out and a version writes that version’s bytes, checked against its etag', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const older = Buffer.from('older bytes\n');
  const olderEtag = `"sha256-${createHash('sha256').update(older).digest('hex')}"`;
  f.answer('read_asset', {
    path: 'notes/a.txt',
    assetId: 'a1',
    size: older.byteLength,
    etag: olderEtag,
  });
  f.serve('/brains/cloud-id/v1/brains/cloud-id/assets/a1/versions/v1/download', older, olderEtag);
  const folder = await mkdtemp(join(tmpdir(), 'ok-read-version-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'a-v1.txt');

  const result = await createBrainDispatcher({ ...f.options, saveTo: file })({
    ...call({ path: 'notes/a.txt', version: 'v1', brain: 'acme/notes' }),
    tool: 'read_asset',
  });

  expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
    etag: olderEtag,
    localPath: file,
  });
  expect(await readFile(file)).toEqual(older);
  expect(f.requests.find((request) => request.name === 'read_asset')?.arguments).toMatchObject({
    version: 'v1',
  });
});

test('a sign-in that changes deployment while a read_asset download looks up its brain sends no bearer to the earlier deployment', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const bytes = Buffer.from('current bytes\n');
  const etag = `"sha256-${createHash('sha256').update(bytes).digest('hex')}"`;
  f.answer('read_asset', { path: 'notes/a.txt', assetId: 'a1', size: bytes.byteLength, etag });
  f.serve('/brains/cloud-id/v1/brains/cloud-id/assets/download?path=notes%2Fa.txt', bytes, etag);
  f.whenListed(() =>
    writeFederatedMcpPointer(f.home, {
      resource: 'http://127.0.0.2:9/mcp',
      issuer: 'https://issuer.invalid',
      keyringService: 'synthetic-keyring',
    }),
  );
  const folder = await mkdtemp(join(tmpdir(), 'ok-read-switch-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'a.txt');

  const result = await createBrainDispatcher({ ...f.options, saveTo: file })({
    ...call({ path: 'notes/a.txt', brain: 'acme/notes' }),
    tool: 'read_asset',
  });

  expect(f.requests.map((request) => request.name)).toEqual(['read_asset', 'brains']);
  expect(f.downloads).toEqual([]);
  expect(result.structuredContent, JSON.stringify(result)).not.toHaveProperty('localPath');
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('listing Cloud without the background process reports a complete, failed or signed-out catalog for the Skill', async () => {
  const f = await fixture();
  await f.serveToken();
  f.projects([{ id: 'cloud-id', qualifiedName: 'acme/notes' }]);
  const catalogs: unknown[] = [];
  const cloud = createAppCloudBrains({
    home: f.home,
    tokenTimeoutMs: 40,
    onListed: (catalog) => {
      catalogs.push(catalog);
    },
  });

  await cloud.list({ fresh: true });
  f.response(503);
  await expect(cloud.list({ fresh: true })).rejects.toThrow();

  const account = `https://issuer.invalid|${f.resource}|user-synthetic`;
  expect(catalogs).toEqual([
    {
      kind: 'complete',
      account,
      projects: [{ id: 'cloud-id', name: 'notes', qualifiedName: 'acme/notes' }],
    },
    { kind: 'incomplete', account },
  ]);

  const signedOut: unknown[] = [];
  const empty = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(empty, { recursive: true, force: true }));
  await expect(
    createAppCloudBrains({
      home: empty,
      tokenTimeoutMs: 40,
      onListed: (catalog) => {
        signedOut.push(catalog);
      },
    }).list({ fresh: true }),
  ).rejects.toThrow();
  expect(signedOut).toEqual([{ kind: 'signed-out' }]);
});
