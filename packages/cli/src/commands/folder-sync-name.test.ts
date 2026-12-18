import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import * as tokenClient from '@inkeep/openknowledge-core/cloud-token-client';
import {
  brainCapabilities,
  createPublicApiClient,
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import {
  backgroundHostPaths,
  type ControlConnection,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createHostRegistry, type HostSync, startHostSync } from '../background-host/sync/sync.ts';
import { appTokenRefusal, createAppCloudBrains } from '../brain/cloud.ts';
import { catalogAccount, tokenSubject } from '../brain/token-subject.ts';
import { runBrainCli } from '../brain-cli.ts';
import { cachedDiscoveryCatalog, writeBrainIndex } from '../integrations/discovery-skill-index.ts';
import * as hostControl from './host-control.ts';

vi.mock('@inkeep/openknowledge-native-config', () => ({}));

const origin = 'https://cloud.example';
const principal = 'test-principal';
const qualified = 'lab/notes';
const firstId = '44444444-4444-4444-8444-444444444444';
const secondId = '55555555-5555-4555-8555-555555555555';
const firstUrl = `${origin}/brains/${firstId}`;
const secondUrl = `${origin}/brains/${secondId}`;

function cloud(home: string, accountOrigin: string) {
  let holder = secondId;
  let online = true;
  let currentAlias = 'notes';
  let brainAnswer: (() => Promise<Response>) | undefined;
  let pagedWorkspaces = false;
  const workspace = {
    id: 'workspace-lab',
    name: 'Lab',
    alias: 'lab',
    description: '',
    role: 'member',
    kind: 'team',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    plan: {
      id: 'plan_01m7p56r9weft8yde54cbnjwyb',
      name: 'plan_01m7p56r9weft8yde54cbnjwyb',
      workspaceKind: 'team',
      paid: true,
      perSeat: true,
      limits: [],
      prices: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
        }),
      ).capabilities,
      leave: { allowed: true, reasons: [] },
    },
  } satisfies PublicApiOutputs['workspaces']['list']['items'][number];
  const pointer = {
    resource: `${accountOrigin}/mcp`,
    issuer: accountOrigin,
    keyringService: 'synthetic',
  };
  const otherWorkspace = {
    ...workspace,
    workspaceId: 'workspace-other',
    name: 'Other',
    alias: 'other',
  };
  const detail = () =>
    ({
      id: holder,
      workspaceId: workspace.id,
      alias: currentAlias,
      description: '',
      name: 'Notes',
      audience: 'team',
      status: 'ready',
      url: null,
      collabUrl: null,
      origin: `${origin}/brains/${holder}`,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
    }) satisfies PublicApiOutputs['workspaces']['brains']['get'];
  writeFederatedMcpPointer(home, pointer);
  vi.spyOn(tokenClient, 'requestCloudTokenResult').mockResolvedValue({
    kind: 'token',
    token: `fixture.${Buffer.from(JSON.stringify({ sub: principal })).toString('base64url')}.fixture`,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!online) throw new TypeError('Cloud unavailable');
    if (url.origin === accountOrigin && url.pathname === '/v1/workspaces') {
      const cursor = url.searchParams.get('cursor');
      if (!pagedWorkspaces && cursor === null)
        return Response.json({ items: [workspace], nextCursor: null });
      if (pagedWorkspaces && cursor === null)
        return Response.json({ items: [otherWorkspace], nextCursor: 'page-2' });
      if (pagedWorkspaces && cursor === 'page-2')
        return Response.json({ items: [{ ...workspace, kind: 'organization' }], nextCursor: null });
    }
    const brainPath = /^\/v1\/(?:workspaces\/(lab|workspace-lab)\/)?brains\/([^/]+)$/.exec(
      url.pathname,
    );
    if (url.origin === accountOrigin && brainPath !== null) {
      const [, scope, brain] = brainPath;
      if (scope === undefined ? brain !== holder : brain !== 'notes') {
        const { status, headers, body } = publicApiErrorEnvelope('NOT_FOUND', 'No such brain.');
        return new Response(body, { status, headers });
      }
      if (brainAnswer !== undefined) return brainAnswer();
      return Response.json(detail());
    }
    throw new Error(`Unexpected Cloud request to ${url.pathname}`);
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: accountOrigin,
    validation: 'full',
  });
  const lookup = () => api.workspaces.brains.get({ workspaceId: 'lab', brainId: 'notes' });
  return {
    lookup,
    detail,
    pageWorkspaces() {
      pagedWorkspaces = true;
    },
    async rename() {
      currentAlias = 'renamed-notes';
      expect(await lookup()).toMatchObject({ id: secondId, alias: currentAlias });
    },
    disconnect() {
      online = false;
    },
    answerBrain(answer: () => Promise<Response>) {
      brainAnswer = answer;
    },
    async reassign() {
      holder = firstId;
      const before = await lookup();
      expect(before.id).toBe(firstId);
      const signedIn = await createAppCloudBrains({ home, env: {} }).credential();
      const subject = tokenSubject(signedIn.token);
      expect(subject).toBe(principal);
      const account = catalogAccount(pointer, subject);
      writeBrainIndex(home, {
        kind: 'complete',
        account,
        projects: [
          {
            id: before.id,
            name: before.name,
            qualifiedName: qualified,
          },
        ],
      });
      holder = secondId;
      expect((await lookup()).id).toBe(secondId);
      writeBrainIndex(home, { kind: 'incomplete', account });
      expect(cachedDiscoveryCatalog(home)).toMatchObject({
        kind: 'complete',
        account,
        projects: [{ id: firstId, qualifiedName: qualified }],
      });
    },
  };
}

function fixture(
  workerAvailable = true,
  accountOrigin = origin,
  secondLinks: readonly { folder: string; owner: string }[] = [
    { folder: 'Second', owner: principal },
  ],
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-name-')));
  let host: HostSync | undefined;
  onTestFinished(async () => {
    try {
      await host?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const remote = cloud(home, accountOrigin);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const first = join(home, 'First');
  const second = join(home, 'Second');
  const registry = createHostRegistry(paths, () => {});
  for (const { folder, brainUrl, owner } of [
    { folder: first, brainUrl: firstUrl, owner: principal },
    ...secondLinks.map((link) => ({
      folder: join(home, link.folder),
      brainUrl: secondUrl,
      owner: link.owner,
    })),
  ]) {
    mkdirSync(folder);
    registry.bind({ projectUrl: brainUrl, folder, principalId: owner });
  }
  const sync = startHostSync({
    paths,
    cliEntry: '',
    logFd: 'ignore',
    log: () => {},
    publish: () => {},
    appConnection: () => undefined,
    credentials: {
      currentCredential: () => null,
      currentPrincipal: () => principal,
      apiOrigin: () => origin,
      onAuthState: () => () => {},
      ensure: async () => {},
      rejected: () => {},
      close: () => {},
      refreshFailed: () => false,
      brainDeleted: () => {},
      onBrainDeleted: () => () => {},
    },
  });
  host = sync;
  const connection: ControlConnection = {
    client: 'cli',
    id: 1,
    topics: new Set(),
    ask: async () => {
      throw new Error('No app connected');
    },
  };
  vi.spyOn(hostControl, 'loadFolderSyncControl').mockResolvedValue({
    running: async () => true,
    folders: async () =>
      hostControl.readFolderListing(await sync.handlers['folder-states']({}, connection, () => {})),
    call: async (method, args) => {
      const url = args[0];
      if (url !== firstUrl && url !== secondUrl) throw new Error('Unrecognized bound brain');
      if (!workerAvailable)
        return { unavailable: 'stopping', message: `Worker for ${url} is stopping.` };
      if (method === 'safetyStatus')
        return {
          value: {
            ok: true,
            status: {
              bindingId: url === firstUrl ? 'first' : 'second',
              generation: 7,
              phase: 'ready',
              holds: [],
              rescanRequired: false,
            },
          },
        };
      if (method === 'unbind') return { value: await sync.manager.unbind(url) };
      if (method === 'retiredFolders') return { value: await sync.manager.retiredFolders(url) };
      throw new Error(`Unexpected folder operation: ${method}`);
    },
  });
  async function run(argv: string[]) {
    let out = '';
    let err = '';
    const code = await runBrainCli(argv, {
      cwd: first,
      home,
      env: {},
      io: {
        out: (text) => {
          out += text;
        },
        err: (text) => {
          err += text;
        },
      },
    });
    return { code, out, err };
  }
  async function invoke(argv: string[]) {
    const { code, out, err } = await run(argv);
    return { code, body: JSON.parse(out), err };
  }
  function cli(args: string[], selector: string) {
    return invoke(['folder-sync', ...args, '--brain', selector, '--json']);
  }
  function text(args: string[], selector: string) {
    return run(['folder-sync', ...args, '--brain', selector]);
  }
  const turnOff = (url: string) => sync.manager.unbind(url);
  return { first, second, remote, cli, invoke, text, turnOff };
}

test('status reads the saved folder by scoped name', async () => {
  const { cli, second } = fixture();
  const byUrl = await cli(['status'], secondUrl);
  expect(byUrl).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: second, sync: 'on' },
  });
  expect(await cli(['status'], qualified)).toEqual(byUrl);
});

test('status by scoped name reads a Cloud that answers the brain by brainId alone', async () => {
  const f = fixture();
  f.remote.answerBrain(async () => {
    const { id, ...detail } = f.remote.detail();
    return Response.json({ ...detail, brainId: id });
  });
  expect(await f.cli(['status'], qualified)).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: f.second, sync: 'on' },
  });
});

test('status by scoped name reports a folder turned off while Cloud answered as off, as its URL does', async () => {
  const f = fixture();
  const served = vi.fn(async () => {
    await f.turnOff(secondUrl);
    return Response.json(f.remote.detail());
  });
  f.remote.answerBrain(served);
  const named = await f.cli(['status'], qualified);
  expect(served).toHaveBeenCalled();
  expect(named).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: null, sync: 'off' },
  });
  expect(await f.cli(['status'], secondUrl)).toEqual(named);
});

test('a local brain name in any scope spelling is not a Cloud binding, and is refused without asking Cloud', async () => {
  const { cli, remote } = fixture();
  remote.disconnect();
  for (const selector of ['this-device/notes', 'brains/notes', 'projects/notes'])
    expect(await cli(['status'], selector)).toMatchObject({
      code: 64,
      body: { error: { code: 'brain-not-found' } },
    });
});

test('status by URL and ID works with Cloud unavailable', async () => {
  const { cli, second, remote } = fixture();
  remote.disconnect();
  for (const selector of [secondUrl, secondId])
    expect(await cli(['status'], selector)).toMatchObject({
      code: 0,
      body: { brainUrl: secondUrl, folder: second, sync: 'on' },
    });
});

async function expectOnlySecondTurnedOff(f: ReturnType<typeof fixture>, selector: string) {
  const result = await f.cli(['off'], selector);
  expect(result).toMatchObject({ code: 0, body: { brainUrl: secondUrl, sync: 'off' } });
  expect(await f.cli(['status'], secondUrl)).toMatchObject({
    code: 0,
    body: { folder: null, sync: 'off', retired: [{ folder: f.second, cause: 'turned-off' }] },
  });
  expect(await f.cli(['status'], firstUrl)).toMatchObject({
    code: 0,
    body: { folder: f.first, sync: 'on', retired: [] },
  });
}

test('off by URL changes the saved binding while Cloud is unavailable', async () => {
  const f = fixture();
  f.remote.disconnect();
  await expectOnlySecondTurnedOff(f, secondUrl);
});

test('off by reassigned name turns off only the current holder', async () => {
  const f = fixture();
  await f.remote.reassign();
  await expectOnlySecondTurnedOff(f, qualified);
});

async function expectBothStillOn(f: ReturnType<typeof fixture>) {
  for (const [selector, folder] of [
    [firstUrl, f.first],
    [secondUrl, f.second],
  ] as const)
    expect(await f.cli(['status'], selector)).toMatchObject({
      code: 0,
      body: { folder, sync: 'on', retired: [] },
    });
}

test('off reports a folder another account linked as still linked', async () => {
  const f = fixture(true, origin, [{ folder: 'Second', owner: 'another-principal' }]);
  expect(await f.cli(['off'], secondUrl)).toMatchObject({
    code: 65,
    body: { error: { code: 'already-bound', message: expect.stringContaining(f.second) } },
  });
  await expectBothStillOn(f);
});

test("off succeeds once the signed-in account's folder is released, though another account still links the brain", async () => {
  const f = fixture(true, origin, [
    { folder: 'Theirs', owner: 'another-principal' },
    { folder: 'Second', owner: principal },
  ]);
  expect(await f.cli(['off'], secondUrl)).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, sync: 'off', retired: [{ folder: f.second }] },
  });
});

test('off refuses an unresolved name even when discovery and cwd suggest a folder', async () => {
  const f = fixture();
  await f.remote.reassign();
  f.remote.disconnect();
  expect((await f.cli(['off'], qualified)).code).not.toBe(0);
  await expectBothStillOn(f);
});

test('off refuses a name whose Cloud service address names another bound brain', async () => {
  const f = fixture();
  f.remote.answerBrain(async () => Response.json({ ...f.remote.detail(), origin: firstUrl }));
  expect(await f.cli(['off'], qualified)).toMatchObject({
    code: 69,
    body: { error: { code: 'api-unreadable' } },
  });
  await expectBothStillOn(f);
});

test('a scoped name selects its folder even for an unfamiliar workspace on a later page', async () => {
  const f = fixture();
  f.remote.pageWorkspaces();
  expect(await f.cli(['status'], qualified)).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: f.second, sync: 'on' },
  });
});

const signedOut = appTokenRefusal('signed-out');
test.each([
  [
    'Cloud is unreachable',
    (f: ReturnType<typeof fixture>) => f.remote.disconnect(),
    { message: 'Could not reach OpenKnowledge Cloud' },
  ],
  [
    'the app is signed out',
    () => {
      vi.mocked(tokenClient.requestCloudTokenResult).mockResolvedValue({ kind: 'signed-out' });
    },
    { code: signedOut.code, message: signedOut.message },
  ],
] as const)(
  'a name lookup that fails because %s reports that cause',
  async (_cause, arrange, expected) => {
    const f = fixture();
    arrange(f);
    const json = await f.cli(['status'], qualified);
    expect(json.code).toBe(69);
    expect(json.body.error.code).not.toBe('brain-not-found');
    if ('code' in expected) expect(json.body.error.code).toBe(expected.code);
    expect(json.body.error.message).toContain(expected.message);
    const plain = await f.text(['status'], qualified);
    expect(plain.code).toBe(json.code);
    expect(plain.err).toContain(expected.message);
  },
);

async function refusal(code: 'SERVICE_UNAVAILABLE' | 'TOO_MANY_REQUESTS') {
  const { status, headers, body } = publicApiErrorEnvelope(code, 'Cloud is busy.');
  return new Response(body, { status, headers });
}

test.each([
  ['Cloud answers that it is unavailable', () => refusal('SERVICE_UNAVAILABLE')],
  ['Cloud answers that it is rate limiting', () => refusal('TOO_MANY_REQUESTS')],
  [
    'the sent lookup times out',
    () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
  ],
] as const)(
  'a name lookup that fails because %s does not exit as a folder sync change',
  async (_cause, answer) => {
    const f = fixture();
    const served = vi.fn(answer);
    f.remote.answerBrain(served);
    const json = await f.cli(['status'], qualified);
    expect(served).toHaveBeenCalled();
    expect(json.code).toBe(69);
    expect(json.body.error.code).not.toBe('brain-not-found');
  },
);

test('a name lookup that Cloud refuses as too old for this app exits as outdated', async () => {
  const f = fixture();
  const served = vi.fn(async () => {
    const { status, headers, body } = publicApiErrorEnvelope(
      'CONFLICT',
      'Update OpenKnowledge',
      undefined,
      { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' },
    );
    return new Response(body, { status, headers });
  });
  f.remote.answerBrain(served);
  const json = await f.cli(['status'], qualified);
  expect(served).toHaveBeenCalled();
  expect(json.code).toBe(78);
  expect(json.body.error.code).not.toBe('brain-not-found');
  expect((await f.text(['status'], qualified)).code).toBe(78);
});

const review = ['--review', 'review-1', '--revision', 'a'.repeat(64)];
test.each([
  ['reconnect', []],
  ['replace-root', ['--confirm']],
  ['branches', []],
  ['on', []],
  ['review status', []],
  ['review list', []],
  ['review show', ['doc:page']],
  ['review refresh', []],
  ['review approve', review],
  ['review reject', review],
  ['review keep-paused', []],
  ['review resume', review],
  ['conflicts stage', ['page', '--strategy', 'mine']],
  ['conflicts unstage', ['page']],
] as const)('%s selects the same folder by name and URL', async (command, options) => {
  const { cli } = fixture(false);
  const args = [...command.split(' '), ...options];
  const byUrl = await cli(args, secondUrl);
  expect(byUrl).toMatchObject({
    body: { error: { code: 'host-stopping', message: expect.stringContaining(secondUrl) } },
  });
  expect(await cli(args, qualified)).toEqual(byUrl);
});

test('a former brain name at the root selects its bound folder after a rename', async () => {
  const f = fixture();
  await f.remote.rename();
  expect(await f.invoke(['--brain', qualified, 'folder-sync', 'status', '--json'])).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: f.second, sync: 'on' },
  });
});

test('status by URL, ID or scoped name reports a Cloud brain with no folder on this computer as off, with the step that links one to that brain', async () => {
  const f = fixture();
  expect(await f.remote.lookup()).toMatchObject({ id: secondId });
  expect(await f.cli(['off'], secondUrl)).toMatchObject({ code: 0, body: { sync: 'off' } });
  const byUrl = await f.cli(['status'], secondUrl);
  expect(byUrl).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: null, sync: 'off', retired: [{ folder: f.second }] },
  });
  expect(byUrl.body.next).toContain(`brains bind_folder --brain ${secondId} --op.folder`);
  expect(await f.cli(['status'], secondId)).toEqual(byUrl);
  expect(await f.cli(['status'], qualified)).toEqual(byUrl);
  const text = await f.text(['status'], secondId);
  expect(text.code).toBe(0);
  expect(text.out).toContain(`Folder sync is off for ${secondUrl}.`);
  expect(text.out).toContain(byUrl.body.next);
});

test('a command that acts on a folder refuses a Cloud brain with no folder here as not bound, by ID and scoped name alike', async () => {
  const f = fixture();
  await f.turnOff(secondUrl);
  const byUrl = await f.cli(['on'], secondUrl);
  expect(byUrl).toMatchObject({ code: 65, body: { error: { code: 'not-bound' } } });
  expect(byUrl.body.error.message).toContain(`brains bind_folder --brain ${secondId}`);
  expect(await f.cli(['on'], secondId)).toEqual(byUrl);
  expect(await f.cli(['on'], qualified)).toEqual(byUrl);
});

test('an ID or scoped name Cloud has no brain for is not found', async () => {
  const f = fixture();
  for (const selector of ['66666666-6666-4666-8666-666666666666', 'lab/elsewhere'])
    expect(await f.cli(['status'], selector)).toMatchObject({
      code: 64,
      body: { error: { code: 'brain-not-found' } },
    });
});

test('an ID lookup that cannot finish reports its cause, not a missing brain', async () => {
  const f = fixture();
  await f.turnOff(secondUrl);
  f.remote.answerBrain(async () => Response.json({ ...f.remote.detail(), status: 'pending' }));
  for (const selector of [secondId, qualified])
    expect(await f.cli(['status'], selector)).toMatchObject({
      code: 69,
      body: { error: { code: 'brain-unavailable' } },
    });
  f.remote.disconnect();
  const offline = await f.cli(['status'], secondId);
  expect(offline.code).toBe(69);
  expect(offline.body.error.code).not.toBe('brain-not-found');
  expect(offline.body.error.message).toContain('Could not reach OpenKnowledge Cloud');
});

test('a workspace ID accepted by the API is not a folder-sync name scope', async () => {
  const f = fixture();
  const workspaceId = 'workspace-lab';
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin,
    validation: 'full',
  });
  expect(await api.workspaces.brains.get({ workspaceId, brainId: 'notes' })).toMatchObject({
    workspaceId,
    id: secondId,
  });
  expect(await f.cli(['status'], `${workspaceId}/notes`)).toMatchObject({
    code: 64,
    body: { error: { code: 'brain-not-found' } },
  });
});

test('status selects the bound service address when the account API has another origin', async () => {
  const f = fixture(true, 'https://account.example');
  expect(await f.remote.lookup()).toMatchObject({ id: secondId, origin: secondUrl });
  expect(await f.cli(['status'], qualified)).toMatchObject({
    code: 0,
    body: { brainUrl: secondUrl, folder: f.second, sync: 'on' },
  });
});
