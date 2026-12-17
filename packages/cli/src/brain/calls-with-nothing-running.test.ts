// @vitest-environment node

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  openKnowledgeUserHomeDir,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { changeLocalAlias } from '@inkeep/openknowledge-local-brain';
import type {
  CallToolResult,
  FederatedBrain,
  ForwardedToolCall,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { createGatewayClient, type LiveGateway } from '../background-host/host/gateway-client.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../background-host/testing/local-folder-brain.test-helper.ts';
import { cloudOpenCommand } from '../commands/open-in-app.ts';
import { writeBrainIndex } from '../integrations/discovery-skill-index.ts';
import { cloudTestToken } from '../mcp/brain/cloud-token.test-helper.ts';
import { type CloudPipe, createCloudPipe } from '../mcp/brain/pipe.ts';
import { createSqliteBrains } from '../mcp/brain/sqlite-bridge/brains.ts';
import { type CloudBrainsOptions, createCloudBrains } from '../mcp/brain/sqlite-bridge/cloud.ts';
import { createGatewayRoute } from './gateway-route.ts';
import { createBrainDispatcher, resolveBrainOpenTarget } from './routing.ts';
import { catalogAccount } from './token-subject.ts';

const ORIGIN = 'https://cloud.example.com';
const POINTER = {
  resource: `${ORIGIN}/mcp`,
  issuer: `${ORIGIN}/auth`,
  keyringService: 'synthetic',
};
const TERMINAL_TOKEN = cloudTestToken('terminal-user');
const APP_TOKEN = cloudTestToken('synthetic-user');
const CLOUD_BRAINS = ['acme/wine'];
const CLOUD_WORKSPACE = { id: 'ws-synthetic', alias: 'acme', name: 'Synthetic workspace' };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Census {
  starts: number;
  signInOpens: number;
  appOpens: number;
  links: string[];
  cloudAuthorizations: string[];
}

interface Signed {
  readonly app?: boolean;
  readonly terminal?: boolean;
  readonly saved?: readonly string[];
}

async function computer(signed: Signed) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-nothing-running-')));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const stateRoot = join(home, DESKTOP_PRODUCTS.stable.userHomeDirName);
  const brainsRoot = join(stateRoot, 'brains');
  const notes = await createLocalFolderBrain('notes', { stateRoot, channel: 'stable' });
  if (signed.app) writeFederatedMcpPointer(home, POINTER);
  if (signed.terminal) {
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'account.json'), JSON.stringify(POINTER));
  }
  if (signed.saved)
    writeBrainIndex(
      home,
      {
        kind: 'complete',
        account: catalogAccount(POINTER, 'synthetic-user'),
        projects: signed.saved.map((qualifiedName) => ({
          id: `id-${qualifiedName.replace('/', '-')}`,
          name: qualifiedName.slice(qualifiedName.indexOf('/') + 1),
          qualifiedName,
        })),
      },
      DESKTOP_PRODUCTS.stable,
    );
  const census: Census = {
    starts: 0,
    signInOpens: 0,
    appOpens: 0,
    links: [],
    cloudAuthorizations: [],
  };
  const serve = await loadFederatedMcpFetch('0.0.0');
  const cloudBrains = [...CLOUD_BRAINS];
  const cloudFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    census.cloudAuthorizations.push(request.headers.get('authorization') ?? '');
    if (request.method === 'GET' && /^\/v1\/brains\/[^/]+$/.test(new URL(request.url).pathname)) {
      const notFound = publicApiErrorEnvelope('NOT_FOUND', 'Brain not found');
      return new Response(notFound.body, notFound);
    }
    return serve(request, await request.clone().json(), {
      list: async () =>
        cloudBrains.map((qualifiedName) => {
          const [scope = '', name = ''] = qualifiedName.split('/');
          return { id: `id-${scope}-${name}`, scope, name } satisfies FederatedBrain;
        }),
      call: async (brain) => ({
        content: [{ type: 'text', text: `ran in ${brain.scope}/${brain.name}` }],
        structuredContent: { stdout: `ran in ${brain.scope}/${brain.name}` },
      }),
      callApi: async () => ({ data: [CLOUD_WORKSPACE], nextCursor: null }),
    });
  }) as typeof fetch;
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.stable, home);
  const launch = () => {
    census.starts++;
    return undefined;
  };
  return {
    home,
    projectsRoot: brainsRoot,
    notes,
    census,
    cloudBrains,
    cloudFetch,
    paths,
    launch,
    signed,
  };
}

type Computer = Awaited<ReturnType<typeof computer>>;

async function agent(
  at: Computer,
  pinned?: string,
  cloud: Pick<CloudBrainsOptions, 'readToken' | 'listReuseMs'> = {},
) {
  const deviceSettings = deviceSettingsTool();
  const pin = pinned === undefined ? {} : { pinned };
  const pipe: CloudPipe = createCloudPipe({
    ...pin,
    startupCwd: at.home,
    paths: at.paths,
    cliEntry: join(at.home, 'cli', 'cli.mjs'),
    launch: at.launch,
    waitMs: 200,
    pollMs: 60_000,
    deviceSettings,
    createFallback: () =>
      createSqliteBrains({
        ...pin,
        startupCwd: at.home,
        brainsRoot: at.projectsRoot,
        startFolder: async (entry) => {
          const started = await startFolderBrainHost(entry, {
            stateRoot: join(at.home, DESKTOP_PRODUCTS.stable.userHomeDirName),
          });
          cleanups.push(() => started.close());
          return started.url;
        },
        cloud: createCloudBrains({
          ...cloud,
          home: at.home,
          fetch: at.cloudFetch,
          openSignIn: async () => {
            at.census.signInOpens++;
            return true;
          },
          cliSignIn: async () =>
            at.signed.terminal ? { pointer: POINTER, token: TERMINAL_TOKEN } : undefined,
        }),
      }),
  });
  cleanups.push(() => pipe.brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://pipe.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), pipe.brains, {
        relay: pipe.relay,
        deviceSettings,
      });
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  return {
    call: async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as CallToolResult,
    relay: pipe.relay,
  };
}

function terminal(at: Computer, brain?: string) {
  const deviceSettings = deviceSettingsTool();
  const client = createGatewayClient({
    paths: at.paths,
    productName: DESKTOP_PRODUCTS.stable.productName,
    version: 'test',
    client: 'cli',
    launch: at.launch,
    waitMs: 200,
  });
  const dispatch = createBrainDispatcher({
    startupCwd: at.home,
    home: at.home,
    env: {},
    fetch: at.cloudFetch,
    tokenTimeoutMs: 200,
    deviceSettings,
    openSignIn: async () => {
      at.census.signInOpens++;
      return true;
    },
    ...(brain === undefined ? {} : { brain }),
    cliAuth: {
      token: async () =>
        at.signed.terminal ? { token: TERMINAL_TOKEN, expiresAt: Date.now() + 600_000 } : undefined,
      pointer: async () => (at.signed.terminal ? POINTER : undefined),
    },
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: at.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
        deviceSettings,
      }),
  });
  return (tool: string, args: Record<string, unknown>) =>
    dispatch({
      tool,
      arguments: args,
      client: undefined,
      readOnly: true,
      signal: AbortSignal.timeout(30_000),
    } satisfies ForwardedToolCall);
}

async function open(at: Computer, argv: string[]) {
  const command = cloudOpenCommand({
    cwd: at.home,
    home: at.home,
    env: {},
    out: () => undefined,
    err: () => undefined,
    launch: (url) => {
      at.census.links.push(url);
      return true;
    },
    openApp: async () => {
      at.census.appOpens++;
      return true;
    },
    resolve: (options) =>
      resolveBrainOpenTarget({ ...options, fetch: at.cloudFetch, tokenTimeoutMs: 200 }),
    start: async () => {
      at.census.starts++;
      return { kind: 'failed', code: 'not-started', cause: 'A test stand-in started nothing.' };
    },
  }).exitOverride();
  return command.parseAsync(argv, { from: 'user' }).then(
    () => 0,
    (error: { exitCode?: number }) => error.exitCode ?? -1,
  );
}

const error = (result: CallToolResult) =>
  (result.structuredContent as { error?: { code?: string; message?: string } } | undefined)?.error;

type Path = 'direct' | 'process' | 'refused at once';

interface Row {
  readonly caller: 'AI tool' | 'terminal' | 'command';
  readonly call: string;
  readonly signed: Signed;
  readonly path: Path;
  readonly account: string;
  readonly opens?: number;
  readonly run: (at: Computer) => Promise<unknown>;
  readonly check?: (answer: unknown, at: Computer) => void;
}

const startedNothing = (answer: unknown) =>
  expect(error(answer as CallToolResult)).toMatchObject({ code: 'gateway-unavailable' });
const ranHere = (answer: unknown) => {
  expect(error(answer as CallToolResult), JSON.stringify(answer)).toBeUndefined();
};
const pagingNeedsWorkspace = (answer: unknown) =>
  expect(error(answer as CallToolResult)).toEqual({
    code: 'invalid-request',
    message: '`limit` page the brains of one workspace: pass `workspaceId` too.',
    retryable: false,
  });
const ASK_WHICH =
  '`notes` names both a local brain and an OpenKnowledge Cloud brain, so nothing ran. It could be acme/notes or this-device/notes.';
const NO_WINE = 'No reachable brain is named `wine`. Use one of: this-device/notes. ';
const NOT_SIGNED_IN_HINT =
  'Not signed in to OpenKnowledge on this computer. The app, or `openknowledge login` in a terminal, signs this computer in.';
const unknownWineSignedOut = (answer: unknown) =>
  expect(error(answer as CallToolResult)).toMatchObject({
    code: 'unknown-brain',
    message: `${NO_WINE}${NOT_SIGNED_IN_HINT}`,
  });

const ROWS: readonly Row[] = [
  {
    caller: 'AI tool',
    call: 'exec on a local brain by its qualified name',
    signed: {},
    path: 'direct',
    account: 'none: the local brain',
    run: async (at) =>
      (await agent(at)).call('exec', { brain: 'this-device/notes', command: 'ls' }),
    check: ranHere,
  },
  {
    caller: 'AI tool',
    call: 'brains get_usage on a local brain by its qualified name',
    signed: {},
    path: 'direct',
    account: 'none: the local brain',
    run: async (at) =>
      (await agent(at)).call('brains', { brain: 'this-device/notes', op: { kind: 'get_usage' } }),
    check: ranHere,
  },
  {
    caller: 'AI tool',
    call: 'exec on a local brain by its short name, app signed in with saved Cloud names',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at)).call('exec', { brain: 'notes', command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'exec on a local brain by its short name, app signed in, no saved Cloud list',
    signed: { app: true },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at)).call('exec', { brain: 'notes', command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'exec under a Cloud brain pin, app signed in, no saved Cloud list',
    signed: { app: true },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at, 'acme/wine')).call('exec', { command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'exec on a name both local and in the saved Cloud list',
    signed: { app: true, saved: [...CLOUD_BRAINS, 'acme/notes'] },
    path: 'refused at once',
    account: 'none',
    run: async (at) => (await agent(at)).call('exec', { brain: 'notes', command: 'ls' }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toEqual({
        code: 'ambiguous-brain',
        message: ASK_WHICH,
      }),
  },
  {
    caller: 'AI tool',
    call: 'exec on a name both local and in a Cloud list kept from before going offline',
    signed: { app: true },
    path: 'refused at once',
    account: 'none',
    run: async (at) => {
      await createLocalFolderBrain('drafts', {
        stateRoot: join(at.home, DESKTOP_PRODUCTS.stable.userHomeDirName),
        channel: 'stable',
      });
      at.cloudBrains.push('acme/notes');
      let online = true;
      const tool = await agent(at, undefined, {
        listReuseMs: 0,
        readToken: async () => {
          if (online) return APP_TOKEN;
          throw Object.assign(new Error('Cloud is unreachable.'), { code: 'cloud-unreachable' });
        },
      });
      ranHere(await tool.call('exec', { brain: 'drafts', command: 'ls' }));
      online = false;
      return tool.call('exec', { brain: 'notes', command: 'ls' });
    },
    check: (answer, at) => {
      expect(at.census.cloudAuthorizations).toContain(`Bearer ${APP_TOKEN}`);
      expect(error(answer as CallToolResult)).toEqual({
        code: 'ambiguous-brain',
        message: ASK_WHICH,
      });
    },
  },
  {
    caller: 'AI tool',
    call: 'exec on a Cloud brain, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at)).call('exec', { brain: 'acme/wine', command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'exec on a Cloud brain, only the terminal signed in',
    signed: { terminal: true },
    path: 'direct',
    account: 'the terminal',
    run: async (at) => (await agent(at)).call('exec', { brain: 'acme/wine', command: 'ls' }),
    check: (answer, at) => {
      ranHere(answer);
      expect(at.census.cloudAuthorizations).toContain(`Bearer ${TERMINAL_TOKEN}`);
    },
  },
  {
    caller: 'AI tool',
    call: 'upload by path to a Cloud brain, only the terminal signed in',
    signed: { terminal: true },
    path: 'process',
    account: 'as the process has it',
    run: async (at) =>
      (await agent(at)).call('upload', { brain: 'acme/wine', path: join(at.home, 'a.md') }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'upload by path to a local brain, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none: the local brain',
    run: async (at) =>
      (await agent(at)).call('upload', { brain: 'this-device/notes', path: join(at.home, 'a.md') }),
    check: (answer) => {
      const [first] = (answer as CallToolResult).content as { text: string }[];
      expect(JSON.parse(first?.text ?? '{}')).toMatchObject({
        error: { code: 'local-path-unavailable' },
      });
    },
  },
  {
    caller: 'AI tool',
    call: 'list brains, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    opens: 1,
    run: async (at) => (await agent(at)).call('brains', {}),
    check: ranHere,
  },
  {
    caller: 'AI tool',
    call: 'list brains, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at)).call('brains', {}),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'list brains with a page field, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'refused at once',
    account: 'none',
    run: async (at) => (await agent(at)).call('brains', { op: { kind: 'list', limit: 5 } }),
    check: (answer) => {
      expect((answer as CallToolResult).isError).toBe(true);
      const message = JSON.stringify((answer as CallToolResult).content);
      expect(message).toContain('limit');
      expect(message).not.toContain('workspaceId');
    },
  },
  {
    caller: 'AI tool',
    call: 'a Cloud account brains operation, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'direct',
    account: 'the app',
    run: async (at) =>
      (await agent(at)).call('brains', {
        op: { kind: 'create', alias: 'x', workspaceId: 'w', name: 'x' },
      }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({
        code: 'cloud-unavailable',
        message: 'OpenKnowledge is not running. Open the app and retry.',
      }),
  },
  {
    caller: 'AI tool',
    call: 'read the settings kept on this computer',
    signed: {},
    path: 'process',
    account: 'none',
    run: async (at) => (await agent(at)).call('settings', { op: { kind: 'get_device' } }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'exec on a brain name that is nowhere, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    run: async (at) => (await agent(at)).call('exec', { brain: 'wine', command: 'ls' }),
    check: unknownWineSignedOut,
  },
  {
    caller: 'AI tool',
    call: 'exec on a name in neither list, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: async (at) => (await agent(at)).call('exec', { brain: 'cheese', command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'AI tool',
    call: 'a call no row lists',
    signed: {},
    path: 'process',
    account: 'none',
    run: async (at) =>
      (await agent(at)).relay.call({
        tool: 'a-call-no-row-lists',
        arguments: {},
        client: undefined,
        readOnly: true,
        signal: AbortSignal.timeout(30_000),
      }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'exec on a local brain whose server is not running',
    signed: {},
    path: 'process',
    account: 'none: the local brain',
    run: (at) => terminal(at, 'this-device/notes')('exec', { command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'brains get_usage on a local brain whose server is not running',
    signed: {},
    path: 'process',
    account: 'none: the local brain',
    run: (at) => terminal(at, 'this-device/notes')('brains', { op: { kind: 'get_usage' } }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'a Cloud API command on a local brain',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'refused at once',
    account: 'none',
    run: (at) => terminal(at, 'this-device/notes')('members', { op: { kind: 'list' } }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({ code: 'cloud-brain-required' }),
  },
  {
    caller: 'terminal',
    call: 'exec on a Cloud brain, only the terminal signed in',
    signed: { terminal: true },
    path: 'direct',
    account: 'the terminal',
    run: (at) => terminal(at, 'acme/wine')('exec', { command: 'ls' }),
    check: (answer, at) => {
      ranHere(answer);
      expect(at.census.cloudAuthorizations).toContain(`Bearer ${TERMINAL_TOKEN}`);
    },
  },
  {
    caller: 'terminal',
    call: 'exec on a Cloud brain, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: (at) => terminal(at, 'acme/wine')('exec', { command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'a Cloud account command, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: (at) => terminal(at)('workspaces', { op: { kind: 'list' } }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'a Cloud account command, only the terminal signed in',
    signed: { terminal: true },
    path: 'direct',
    account: 'the terminal',
    run: (at) => terminal(at)('workspaces', { op: { kind: 'list' } }),
    check: (answer, at) => {
      expect((answer as CallToolResult).structuredContent, JSON.stringify(answer)).toMatchObject({
        data: [CLOUD_WORKSPACE],
      });
      expect(at.census.cloudAuthorizations).toContain(`Bearer ${TERMINAL_TOKEN}`);
    },
  },
  {
    caller: 'terminal',
    call: 'exec on a name both local and in the saved Cloud list',
    signed: { app: true, saved: [...CLOUD_BRAINS, 'acme/notes'] },
    path: 'refused at once',
    account: 'none',
    run: (at) => terminal(at, 'notes')('exec', { command: 'ls' }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toEqual({
        code: 'ambiguous-brain',
        message: ASK_WHICH,
      }),
  },
  {
    caller: 'terminal',
    call: 'exec on a brain name that is not a name, app signed in',
    signed: { app: true },
    path: 'refused at once',
    account: 'none',
    run: (at) => terminal(at, '../notes')('exec', { command: 'ls' }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({ code: 'invalid-brain' }),
  },
  {
    caller: 'terminal',
    call: 'exec with no brain named, app signed in',
    signed: { app: true },
    path: 'refused at once',
    account: 'none',
    run: (at) => terminal(at)('exec', { command: 'ls' }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({ code: 'brain-required' }),
  },
  {
    caller: 'terminal',
    call: 'create a Cloud brain, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    opens: 1,
    run: (at) =>
      terminal(at)('brains', { op: { kind: 'create', alias: 'x', workspaceId: 'w', name: 'x' } }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({
        code: 'cloud-sign-in-required',
        message: expect.stringMatching(/asked to open its sign-in.*retry the same command/),
      }),
  },
  {
    caller: 'terminal',
    call: 'exec on a named Cloud brain, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    opens: 1,
    run: (at) => terminal(at, 'acme/wine')('exec', { command: 'ls' }),
    check: (answer) =>
      expect(error(answer as CallToolResult)).toMatchObject({
        code: 'cloud-sign-in-required',
        message: expect.stringMatching(/asked to open its sign-in.*retry the same command/),
      }),
  },
  {
    caller: 'terminal',
    call: 'exec on a brain name that is nowhere, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    run: (at) => terminal(at, 'wine')('exec', { command: 'ls' }),
    check: unknownWineSignedOut,
  },
  {
    caller: 'terminal',
    call: 'a Cloud API command on a brain name that is nowhere, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    run: (at) => terminal(at, 'wine')('members', { op: { kind: 'list' } }),
    check: unknownWineSignedOut,
  },
  {
    caller: 'terminal',
    call: "exec on a renamed local brain's former alias, nothing signed in",
    signed: {},
    path: 'process',
    account: 'none: the local brain',
    run: async (at) => {
      expect(
        await changeLocalAlias({
          projectsRoot: at.projectsRoot,
          projectId: at.notes.projectId,
          alias: 'handbook',
        }),
      ).toEqual({ kind: 'changed', alias: 'handbook' });
      return terminal(at, 'notes')('exec', { command: 'ls' });
    },
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'exec on a misspelled brain name, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: (at) => terminal(at, 'wyne')('exec', { command: 'ls' }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'create a brain on this computer, nothing signed in',
    signed: {},
    path: 'process',
    account: 'none',
    run: (at) =>
      terminal(at)('brains', {
        op: { kind: 'create_local', source: 'new', folder: join(at.home, 'new-brain') },
      }),
    check: startedNothing,
  },
  {
    caller: 'terminal',
    call: 'list brains, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    run: (at) => terminal(at)('brains', {}),
    check: ranHere,
  },
  {
    caller: 'terminal',
    call: 'list brains with the list operation named, nothing signed in',
    signed: {},
    path: 'direct',
    account: 'none',
    run: (at) => terminal(at)('brains', { op: { kind: 'list' } }),
    check: (answer) => {
      ranHere(answer);
      expect((answer as CallToolResult).structuredContent).toMatchObject({
        brains: [{ qualifiedName: 'this-device/notes' }],
      });
    },
  },
  {
    caller: 'terminal',
    call: 'list brains with a page field and no workspace, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'refused at once',
    account: 'none',
    run: (at) => terminal(at)('brains', { op: { kind: 'list', limit: 5 } }),
    check: (answer) => pagingNeedsWorkspace(answer),
  },
  {
    caller: 'command',
    call: '`open` with no brain that resolves and no path',
    signed: {},
    path: 'direct',
    account: 'none',
    run: (at) => open(at, []),
    check: (code, at) => {
      expect(code).toBe(0);
      expect(at.census.appOpens).toBe(1);
      expect(at.census.links).toEqual([]);
    },
  },
  {
    caller: 'command',
    call: '`open --brain this-device/notes`',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'direct',
    account: 'none',
    run: (at) => open(at, ['--brain', 'this-device/notes']),
    check: (code, at) => {
      expect(code).toBe(0);
      expect(at.census.links).toHaveLength(1);
      expect(at.census.appOpens).toBe(0);
    },
  },
  {
    caller: 'command',
    call: '`open --brain acme/wine`, app signed in',
    signed: { app: true, saved: CLOUD_BRAINS },
    path: 'process',
    account: 'the app (through the process)',
    run: (at) => open(at, ['--brain', 'acme/wine']),
    check: (code, at) => {
      expect(code).toBe(69);
      expect(at.census.links).toEqual([]);
    },
  },
];

test.each(ROWS)(
  'with nothing running, $caller: $call goes $path as $account',
  async (row) => {
    const at = await computer(row.signed);
    const answer = await row.run(at);
    row.check?.(answer, at);
    expect(at.census.starts).toBe(row.path === 'process' ? 1 : 0);
    expect(at.census.signInOpens).toBe(row.opens ?? 0);
  },
  60_000,
);

const liveProcess: LiveGateway = {
  url: 'http://127.0.0.1:1',
  token: 't',
  version: undefined,
  host: 'cli',
};

function terminalWithProcess(at: Computer, brain: string) {
  return createBrainDispatcher({
    startupCwd: at.home,
    home: at.home,
    env: {},
    fetch: at.cloudFetch,
    tokenTimeoutMs: 200,
    openSignIn: async () => {
      at.census.signInOpens++;
      return true;
    },
    brain,
    gateway: async () => ({
      live: async () => liveProcess,
      start: async () => ({ kind: 'live', gateway: liveProcess }),
      send: async (_gateway, call, routed) => ({
        kind: 'answered',
        result: await (await agent(at)).call(call.tool, {
          ...call.arguments,
          ...(routed === undefined ? {} : { brain: routed }),
        }),
      }),
    }),
  });
}

const forwarded = (tool: string, args: Record<string, unknown>): ForwardedToolCall => ({
  tool,
  arguments: args,
  client: undefined,
  readOnly: true,
  signal: AbortSignal.timeout(30_000),
});

test.each([
  { call: 'exec', run: forwarded('exec', { command: 'ls' }) },
  { call: 'brains get_usage', run: forwarded('brains', { op: { kind: 'get_usage' } }) },
  { call: 'members', run: forwarded('members', { op: { kind: 'list' } }) },
])(
  'with the background process running and nothing signed in, $call on a brain name that is nowhere opens no sign-in and answers like the direct path',
  async ({ run }) => {
    const at = await computer({});
    const answer = await terminalWithProcess(at, 'wine')(run);
    unknownWineSignedOut(answer);
    expect(at.census.signInOpens).toBe(0);
  },
  60_000,
);
