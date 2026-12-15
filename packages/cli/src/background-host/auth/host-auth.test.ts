import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS, type DesktopProduct } from '@inkeep/openknowledge-core';
import {
  type CloudCredentialStore,
  createCloudCredentialStore,
  credentialAccount,
  KNOWN_ISSUERS,
  type StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  requestAppUpdate,
  requestCloudTokenResult,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  backgroundHostPaths,
  type ControlConnection,
  credentialPersistence,
  readFederatedMcpPointer,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { LaunchctlPrint } from '../ship-it.ts';
import {
  accountPointerPublisher,
  type HostCloudAuth,
  hostCloudOrigin,
  hostLogLine,
  shipItInstalling,
  startHostCloudAuth,
} from './host-auth.ts';

const osKeychain = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  touched: new Set<string>(),
  locked: false,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly key: string;
    constructor(service: string, account: string) {
      osKeychain.touched.add(service);
      this.key = `${service}\0${account}`;
    }
    getPassword() {
      return osKeychain.vault.get(this.key) ?? null;
    }
    setPassword(password: string) {
      if (osKeychain.locked) throw Object.assign(new Error('keychain locked'), { code: 'EACCES' });
      osKeychain.vault.set(this.key, password);
    }
    deletePassword() {
      return osKeychain.vault.delete(this.key);
    }
  },
  findCredentialsAsync: async (service: string) => {
    osKeychain.touched.add(service);
    return [...osKeychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => ({ account: key.slice(service.length + 1) }));
  },
}));

vi.mock('../../native/native-config-static.ts', () => ({
  listKeyringAccounts: (service: string) => {
    osKeychain.touched.add(service);
    return [...osKeychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => key.slice(service.length + 1));
  },
}));

const record: StoredCloudCredential = {
  clientId: 'client',
  refreshToken: 'refresh',
  session: null,
  accessToken: null,
  accountId: 'usr_test',
  accountEmail: 'me@example.com',
};

let home: string;
let auth: HostCloudAuth | undefined;

const store: CloudCredentialStore = {
  backend: async () => 'memory',
  read: async () => null,
  write: async () => 'durable' as const,
  clear: async () => undefined,
  list: async () => [],
};

const connection = (answer: unknown) =>
  ({ ask: async () => answer }) as unknown as ControlConnection;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-host-auth-')));
  chmodSync(home, 0o700);
});

const clearedRetiredSignIns: string[] = [];

afterEach(async () => {
  clearedRetiredSignIns.length = 0;
  osKeychain.locked = false;
  await auth?.close();
  auth = undefined;
  rmSync(home, { recursive: true, force: true });
});

function start(
  appConnection: () => ControlConnection | undefined = () => undefined,
  updateInstalling: () => Promise<boolean> = async () => false,
  product: DesktopProduct = DESKTOP_PRODUCTS.cloud,
) {
  return startHostCloudAuth({
    home,
    product,
    log: () => undefined,
    appConnection,
    store,
    env: {},
    openExternal: async () => undefined,
    updateInstalling,
    clearRetiredSignIn,
  });
}

async function clearRetiredSignIn(service: string) {
  clearedRetiredSignIns.push(service);
  return { removed: 1 };
}

test('Cloud reads as reachable while its sign-in discovery answers, even with a document it cannot use, and unreachable only when nothing answers', async () => {
  let answer: 'discovery' | 'not-found' = 'discovery';
  const server = createServer((request, response) => {
    if (answer === 'not-found' || request.url !== '/auth/.well-known/openid-configuration') {
      response.writeHead(404, { connection: 'close' }).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(
      JSON.stringify({
        issuer: `${base}/auth`,
        authorization_endpoint: `${base}/auth/authorize`,
        token_endpoint: `${base}/auth/token`,
        code_challenge_methods_supported: ['S256'],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    auth = await startHostCloudAuth({
      home,
      product: DESKTOP_PRODUCTS.cloud,
      log: () => undefined,
      appConnection: () => undefined,
      store,
      env: { OK_CLOUD_ISSUER: `${base}/auth` },
      openExternal: async () => undefined,
    });
    expect(await auth.cloudReachable(base)).toEqual({ reachable: true });
    answer = 'not-found';
    expect(await auth.cloudReachable(base)).toEqual({ reachable: true });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  expect(await auth.cloudReachable(base)).toEqual({
    reachable: false,
    host: new URL(base).host,
    failure: 'ECONNREFUSED',
  });
});

test.each([
  ['the Cloud host', 'origin'],
  ['the issuer host', 'issuer'],
] as const)(
  'for a Cloud with a built-in issuer, the check reads offline and names %s when that host cannot be reached while the other answers',
  async (_, refused) => {
    const [origin, issuer] = Object.entries(KNOWN_ISSUERS)[0] as [string, string];
    auth = await start();
    vi.stubGlobal('fetch', async (input: string) => {
      if (input.startsWith(refused === 'origin' ? origin : issuer))
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      if (input.startsWith(origin)) return new Response('', { status: 404 });
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        code_challenge_methods_supported: ['S256'],
      });
    });
    try {
      expect(await auth.cloudReachable(origin)).toEqual({
        reachable: false,
        host: new URL(refused === 'origin' ? origin : issuer).host,
        failure: 'ECONNREFUSED',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

test('a reach check that breaks for a reason other than the network rejects instead of reading as reachable', async () => {
  auth = await start();
  await expect(auth.cloudReachable('not a url')).rejects.toThrow(TypeError);
});

test('the host owns the desktop Cloud sign-in service and serves the token socket', async () => {
  auth = await start();
  expect(auth.keyringService).toBe('openknowledge-cloud-host');
  expect(auth.tokenSocket).toBeDefined();
  expect(await requestCloudTokenResult(home, 'ftp://not-a-cloud')).toMatchObject({
    kind: 'bad-request',
  });
});

test('the host builds its own sign-in store and never lists, reads, moves or clears the app sign-in items', async () => {
  const issuer = 'https://issuer.example';
  const brainUrl = 'https://cloud.example/mcp';
  const account = credentialAccount(issuer, brainUrl);
  osKeychain.vault.clear();
  osKeychain.touched.clear();
  const appItems = [
    [`open-knowledge-cloud-signin\0${account}`, JSON.stringify(record)],
    [
      `open-knowledge-cloud-app\0${credentialAccount(issuer, 'https://cloud.example/projects/1')}`,
      JSON.stringify(record),
    ],
  ] as const;
  for (const [key, value] of appItems) osKeychain.vault.set(key, value);
  writeFederatedMcpPointer(home, { resource: brainUrl, issuer, keyringService: 'unused' });
  vi.stubGlobal('fetch', async () => {
    throw new Error('network down');
  });
  try {
    auth = await startHostCloudAuth({
      home,
      product: DESKTOP_PRODUCTS.cloud,
      log: () => undefined,
      appConnection: () => undefined,
      env: {},
      openExternal: async () => undefined,
      clearRetiredSignIn,
    });
    expect(auth.keyringService).toBe('openknowledge-cloud-host');
    await auth.frontDoor.resumePendingRevocations().catch(() => undefined);
    await auth.frontDoor.ensure('https://cloud.example', { interactive: false }).catch(() => false);
    await auth.frontDoor.signOut('https://cloud.example').catch(() => undefined);
    expect([...osKeychain.touched]).toEqual(['openknowledge-cloud-host']);
    for (const [key, value] of appItems) expect(osKeychain.vault.get(key)).toBe(value);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an update request from the CLI is answered by the app when one is connected', async () => {
  const report = { current: '1.0.0', available: '1.1.0', action: 'available', channel: 'cloud' };
  auth = await start(() => connection(report));
  expect(await requestAppUpdate(home, false)).toMatchObject({
    kind: 'update',
    report: { current: '1.0.0', available: '1.1.0' },
  });
});

test('with the app closed, an update request says no app is running and to open it and run the same command again', async () => {
  auth = await start(undefined, undefined, DESKTOP_PRODUCTS.stable);
  expect(await requestAppUpdate(home, true)).toMatchObject({
    kind: 'update',
    report: {
      action: 'failed',
      appClosed: true,
      message: `Open OpenKnowledge, then run \`openknowledge update\` again, or download the latest version from https://openknowledge.ai/download.`,
    },
  });
  expect(await requestAppUpdate(home, false)).toMatchObject({
    kind: 'update',
    report: {
      action: 'failed',
      appClosed: true,
      message: `Open OpenKnowledge, then run \`openknowledge update --check\` again, or download the latest version from https://openknowledge.ai/download.`,
    },
  });
});

test('while the closed app is installing an update, the host says so', async () => {
  auth = await start(
    () => undefined,
    async () => true,
    DESKTOP_PRODUCTS.stable,
  );
  for (const install of [false, true]) {
    const answer = await requestAppUpdate(home, install);
    expect(answer).toMatchObject({
      kind: 'update',
      report: {
        action: 'failed',
        message: expect.stringContaining('OpenKnowledge is installing an update'),
      },
    });
    expect(answer).not.toMatchObject({ report: { appClosed: true } });
  }
});

test('a connected app answers the update request even while its ShipIt job runs', async () => {
  const report = { current: '1.0.0', available: '1.1.0', action: 'ready', channel: 'cloud' };
  auth = await start(
    () => connection(report),
    async () => true,
  );
  expect(await requestAppUpdate(home, false)).toMatchObject({
    kind: 'update',
    report: { action: 'ready', available: '1.1.0' },
  });
});

describe('reading whether ShipIt is installing an update', () => {
  const job = (state: string) =>
    `gui/501/com.inkeep.open-knowledge.cloud.ShipIt = {\n\tactive count = 1\n\tpath = (submitted by OpenKnowledge C[36844])\n\ttype = Submitted\n\tstate = ${state}\n\n\tprogram = /Applications/OpenKnowledge Cloud.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt\n\tendpoints = {\n\t\t"com.inkeep.open-knowledge.cloud.ShipIt" = {\n\t\t\tport = 0x0\n\t\t\tactive = 0\n\t\t\tstate = active\n\t\t}\n\t}\n}\n`;

  async function probe(answer: LaunchctlPrint, platform: NodeJS.Platform = 'darwin') {
    const calls: string[][] = [];
    const logged: string[] = [];
    const installing = await shipItInstalling(DESKTOP_PRODUCTS.cloud, (line) => logged.push(line), {
      platform,
      uid: 501,
      launchctl: async (args) => {
        calls.push([...args]);
        return answer;
      },
    });
    return { installing, calls, logged };
  }

  test("asks launchd about the Cloud app's own ShipIt job in the login session", async () => {
    const { calls } = await probe({ code: 0, stdout: job('running'), stderr: '' });
    expect(calls).toEqual([['print', 'gui/501/com.inkeep.open-knowledge.cloud.ShipIt']]);
  });

  test.each(['running', 'spawn scheduled'])('a job that is %s is installing', async (state) => {
    const { installing, logged } = await probe({ code: 0, stdout: job(state), stderr: '' });
    expect(installing).toBe(true);
    expect(logged).toEqual([]);
  });

  test('a stopped job or no job at all is not installing, and is not worth a log line', async () => {
    for (const answer of [
      { code: 0, stdout: job('not running'), stderr: '' },
      { code: 113, stdout: '', stderr: 'Could not find service' },
    ]) {
      const { installing, logged } = await probe(answer);
      expect(installing).toBe(false);
      expect(logged).toEqual([]);
    }
  });

  test('with nobody logged in at the desktop there is no ShipIt job to be installing, and it is not worth a log line', async () => {
    const { installing, logged } = await probe({
      code: 112,
      stdout: '',
      stderr: 'Bad request.\nCould not find domain for user gui: 501\n',
    });
    expect(installing).toBe(false);
    expect(logged).toEqual([]);
  });

  test('a launchctl failure or an unknown state reads as no install running and says why in its log', async () => {
    for (const [answer, cause] of [
      [
        { code: 1, stdout: '', stderr: 'Command failed: timed out' },
        'could not read the ShipIt job',
      ],
      [
        { code: 0, stdout: job('exited'), stderr: '' },
        'a state the update request does not recognize',
      ],
    ] as const) {
      const { installing, logged } = await probe(answer);
      expect(installing).toBe(false);
      expect(logged).toEqual([expect.stringContaining(cause)]);
    }
  });

  test('off macOS there is no ShipIt to ask', async () => {
    const { installing, calls } = await probe(
      { code: 0, stdout: job('running'), stderr: '' },
      'linux',
    );
    expect(installing).toBe(false);
    expect(calls).toEqual([]);
  });
});

test.each([
  ['OpenKnowledge', DESKTOP_PRODUCTS.stable],
  ['OpenKnowledge Beta', DESKTOP_PRODUCTS.beta],
  ['OpenKnowledge Cloud', DESKTOP_PRODUCTS.cloud],
])(
  'a connected app that gives no update answer is not reported as uninstalled, and the answer names %s',
  async (productName, product) => {
    auth = await start(
      () => ({ ask: async () => null }) as unknown as ControlConnection,
      async () => false,
      product,
    );
    const answer = await requestAppUpdate(home, false);
    expect(answer).toMatchObject({
      kind: 'update',
      report: {
        action: 'failed',
        message: `${productName} is still starting or is not connected to its background process, so it could not check for updates. Try again in a minute.`,
      },
    });
    expect(answer).not.toMatchObject({ report: { appClosed: true } });
  },
);

test('host log lines keep the fields a logger passes, including an error and its code', () => {
  const err = Object.assign(new Error('Cloud did not answer'), { code: 'cloud-unreachable' });
  expect(
    hostLogLine('cloud-auth', 'warn', { resource: 'https://cloud.example.com/mcp', err }, 'x'),
  ).toBe(
    'cloud-auth warn x {"resource":"https://cloud.example.com/mcp","err":{"message":"Cloud did not answer","code":"cloud-unreachable"}}',
  );
  expect(hostLogLine('sync', 'info', {}, 'started')).toBe('sync started');
});

test('a saved Cloud pointer whose warm-up at start cannot reach Cloud is logged with its code', async () => {
  writeFederatedMcpPointer(home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example',
    keyringService: 'unused',
  });
  vi.stubGlobal('fetch', async () => {
    throw new Error('network down');
  });
  try {
    const logged: string[] = [];
    auth = await startHostCloudAuth({
      home,
      product: DESKTOP_PRODUCTS.cloud,
      log: (message) => logged.push(message),
      appConnection: () => undefined,
      store,
      env: { OK_CLOUD_ORIGIN: 'https://cloud.example' },
      openExternal: async () => undefined,
    });
    await vi.waitFor(
      () =>
        expect(logged).toContainEqual(
          expect.stringMatching(/^cloud-auth warn cloud\.front-door\.resume-failed .*"code":"/),
        ),
      { timeout: 5_000 },
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test('publishing a pointer for a new account announces a sign-in, and a renewal for the same account does not', () => {
  const changes: [string, boolean][] = [];
  const pointers = accountPointerPublisher(home, (resource, signedIn) =>
    changes.push([resource, signedIn]),
  );
  const first = {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example',
    keyringService: 'svc',
  };
  pointers.publishPointer(first);
  pointers.publishPointer(first);
  expect(changes).toEqual([[first.resource, true]]);
  const other = { ...first, resource: 'https://other.example/mcp' };
  pointers.publishPointer(other);
  expect(changes).toEqual([
    [first.resource, true],
    [other.resource, true],
  ]);
  expect(readFederatedMcpPointer(home)?.resource).toBe(other.resource);
});

test('forgetting a pointer announces a sign-out and clears it only when it is the current one', () => {
  const changes: [string, boolean][] = [];
  const pointers = accountPointerPublisher(home, (resource, signedIn) =>
    changes.push([resource, signedIn]),
  );
  const current = {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example',
    keyringService: 'svc',
  };
  pointers.publishPointer(current);
  pointers.forgetPointer('https://other.example/mcp');
  expect(readFederatedMcpPointer(home)?.resource).toBe(current.resource);
  pointers.forgetPointer(current.resource);
  expect(readFederatedMcpPointer(home)).toBeUndefined();
  expect(changes).toEqual([
    [current.resource, true],
    ['https://other.example/mcp', false],
    [current.resource, false],
  ]);
});

test('signing out through the host front door reaches account-change listeners with the origin', async () => {
  auth = await start();
  const changes: [string, boolean][] = [];
  auth.frontDoor.onAccountChange((origin, signedIn) => changes.push([origin, signedIn]));
  await auth.frontDoor.signOut('https://cloud.example');
  await vi.waitFor(() => expect(changes).toEqual([['https://cloud.example', false]]));
});

test('signing out also deletes what earlier versions saved under the hyphenated sign-in services', async () => {
  auth = await start();
  await auth.frontDoor.signOut('https://cloud.example');
  expect(clearedRetiredSignIns).toEqual(['open-knowledge-cloud-app', 'open-knowledge-cloud-host']);
});

test('the host only signs in to the configured Cloud server and never contacts another one', async () => {
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    requested.push(String(url));
    throw new Error('network down');
  });
  try {
    const logged: string[] = [];
    auth = await startHostCloudAuth({
      home,
      product: DESKTOP_PRODUCTS.cloud,
      log: (message) => logged.push(message),
      appConnection: () => undefined,
      store,
      env: { OK_CLOUD_ORIGIN: 'https://cloud.example' },
      openExternal: async () => undefined,
    });
    const attacker = 'https://openknowledge-docs.example';

    expect(await auth.frontDoor.ensure(attacker, { interactive: true })).toBe(false);
    expect(await auth.frontDoor.apiToken(attacker, { interactive: true })).toEqual({
      kind: 'signed-out',
    });

    expect(requested.filter((url) => url.startsWith(attacker))).toEqual([]);
    expect(logged).toContainEqual(
      expect.stringMatching(/^cloud-auth warn cloud\.front-door\.origin-refused /),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an unparseable OK_CLOUD_ORIGIN starts the host trusting no server and names the variable', async () => {
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    requested.push(String(url));
    throw new Error('network down');
  });
  try {
    const logged: string[] = [];
    auth = await startHostCloudAuth({
      home,
      product: DESKTOP_PRODUCTS.cloud,
      log: (message) => logged.push(message),
      appConnection: () => undefined,
      store,
      env: { OK_CLOUD_ORIGIN: 'app.openknowledge.com' },
      openExternal: async () => undefined,
    });

    expect(auth.trustedOrigin).toBeUndefined();
    expect(logged).toContainEqual(
      expect.stringMatching(
        /^cloud-auth warn cloud\.front-door\.origin-invalid .*"variable":"OK_CLOUD_ORIGIN"/,
      ),
    );
    expect(
      await auth.frontDoor.ensure('https://app.openknowledge.com', { interactive: true }),
    ).toBe(false);
    expect(requested).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('the app host reports, advertises and signs in to only the server it trusts', () => {
  const saved = 'https://saved.example/mcp';

  expect(hostCloudOrigin({ trustedOrigin: 'https://cloud.example' }, saved)).toBe(
    'https://cloud.example',
  );
  expect(hostCloudOrigin({ trustedOrigin: undefined }, saved)).toBeNull();
  expect(hostCloudOrigin(undefined, saved)).toBe('https://saved.example');
});

test('the host ends a sign-in an app relayed when that app disconnects', async () => {
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  try {
    auth = await start();
    const app = { id: 7 } as ControlConnection;
    const signIn = Promise.resolve(
      auth.handlers['front-door']?.(
        { method: 'ensure', args: [auth.trustedOrigin, { interactive: true, cancelId: 'app-7' }] },
        app,
      ),
    );
    auth.connectionClosed(app);
    await expect(signIn).rejects.toMatchObject({ code: 'sign-in-cancelled' });
  } finally {
    vi.unstubAllGlobals();
  }
});

test('the host accepts the app cancelling a sign-in it relayed', async () => {
  auth = await start();
  await expect(
    Promise.resolve(
      auth.handlers['front-door']?.(
        { method: 'cancel', args: ['sign-in-that-already-ended'] },
        connection(null),
      ),
    ),
  ).resolves.toEqual({ value: null });
});

async function signedInHost(publishedIssuer?: string) {
  const origin = 'https://cloud.example';
  const resource = `${origin}/v1/mcp`;
  const issuer = publishedIssuer ?? `${origin}/auth`;
  const keyringService = 'openknowledge-cloud-host';
  const accountId = 'usr_test';
  const env = {
    OK_CLOUD_ORIGIN: origin,
    OK_CLOUD_ISSUER: publishedIssuer ? undefined : issuer,
  };
  const openHostStore = () =>
    createCloudCredentialStore({
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
      serviceName: keyringService,
      persistence: credentialPersistence(
        join(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).dataDir, 'credential-persistence'),
        keyringService,
      ),
      env,
      loadKeyring: () => import('@napi-rs/keyring'),
    });
  osKeychain.vault.clear();
  await openHostStore().write(
    issuer,
    resource,
    { ...record, clientId: 'ok-desktop', refreshToken: 'rt-1', accountId },
    { durable: true },
  );
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const renewals: string[] = [];
  let tokenAnswer: Promise<void> = Promise.resolve();
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === `${origin}/.well-known/oauth-protected-resource/mcp`)
      return json({ resource: `${origin}/mcp`, authorization_servers: [issuer] });
    if (target === `${issuer}/.well-known/openid-configuration`)
      return json({
        issuer,
        authorization_endpoint: `${issuer}/oauth2/authorize`,
        token_endpoint: `${issuer}/oauth2/token`,
        revocation_endpoint: `${issuer}/oauth2/revoke`,
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    if (target === `${issuer}/oauth2/token`) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      renewals.push(form.get('refresh_token') ?? '');
      const successor = renewals.length + 1;
      await tokenAnswer;
      const claims = {
        iss: issuer,
        aud: form.get('client_id'),
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: accountId,
      };
      return json({
        access_token: `at-${successor}`,
        refresh_token: `rt-${successor}`,
        expires_in: 600,
        id_token: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`,
      });
    }
    return new Response('unexpected', { status: 500 });
  });
  const host = await startHostCloudAuth({
    home,
    product: DESKTOP_PRODUCTS.cloud,
    log: () => undefined,
    appConnection: () => undefined,
    env,
    openExternal: async () => undefined,
  });
  auth = host;
  return {
    host,
    origin,
    renewals,
    savedSignIn: () => openHostStore().read(issuer, resource),
    holdTokenAnswer: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      tokenAnswer = promise;
      return resolve;
    },
  };
}

test('a configured host cannot renew a saved production sign-in for another origin', async () => {
  try {
    const h = await signedInHost('https://app.openknowledge.com/auth');
    expect(await h.host.frontDoor.apiToken(h.origin, { interactive: false })).toEqual({
      kind: 'signed-out',
    });
    expect(h.renewals).toEqual([]);
    expect(readFederatedMcpPointer(home)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('stopping the host saves a renewed sign-in that was waiting for secure storage once storage works again', async () => {
  try {
    const h = await signedInHost();
    osKeychain.locked = true;
    expect(await h.host.frontDoor.ensure(h.origin, { interactive: false })).toBe(true);
    expect(h.renewals).toEqual(['rt-1']);
    await expect(h.savedSignIn()).rejects.toThrow('newest sign-in could not be saved');
    osKeychain.locked = false;

    await h.host.close();
    auth = undefined;

    expect(await h.savedSignIn()).toMatchObject({ refreshToken: 'rt-2' });
  } finally {
    vi.unstubAllGlobals();
  }
});

test('stopping the host during a renewal finishes only once the renewed sign-in is saved', async () => {
  try {
    const h = await signedInHost();
    const answer = h.holdTokenAnswer();
    const renewal = h.host.frontDoor
      .ensure(h.origin, { interactive: false })
      .catch(() => undefined);
    await vi.waitFor(() => expect(h.renewals).toEqual(['rt-1']));

    expect(h.host.tokenSocket).toBeDefined();
    const tokenSocketClosed = new Promise((resolve) => h.host.tokenSocket?.once('close', resolve));
    let stopped = false;
    const stop = h.host.close().then(() => {
      stopped = true;
    });
    auth = undefined;
    await tokenSocketClosed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);

    answer();
    await stop;
    expect(await h.savedSignIn()).toMatchObject({ refreshToken: 'rt-2' });
    await renewal;
  } finally {
    vi.unstubAllGlobals();
  }
});
