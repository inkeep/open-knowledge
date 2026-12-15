import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_CREDENTIAL_SEED_ENV } from '@inkeep/openknowledge-core/cloud-auth';
import {
  openKnowledgeUserHomeDir,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { afterEach, expect, test, vi } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import * as gatewayRoute from './brain/gateway-route.ts';
import { CLI_ONLY_TOOLS } from './brain/generator/index.ts';
import { brainCliSubprocesses } from './brain/subprocess.test-helper.ts';
import { runBrainCli } from './brain-cli.ts';
import { recordOutdatedRefusal } from './commands/version.ts';

const { runBrainCliProcess: run } = brainCliSubprocesses();

const gatewayStart = vi.hoisted(() => ({ starts: 0 }));
vi.mock('./brain/gateway-route.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./brain/gateway-route.ts')>()),
  cliInstallKind: async () => 'app',
  loadGatewayClient: async () => ({
    client: {
      start: async () => {
        gatewayStart.starts++;
        return { kind: 'failed', code: 'not-started', cause: 'A test stand-in started nothing.' };
      },
    },
  }),
}));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-u-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function cli(dir: string, argv: string[], env: NodeJS.ProcessEnv = {}, gateway = false) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBrainCli(argv, {
    home: dir,
    cwd: dir,
    env,
    gateway,
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
  });
  return { code, out: out.join(''), err: err.join('') };
}

async function app(dir: string, report: (install: boolean) => object) {
  const asked: boolean[] = [];
  const server = await serveCloudTokens(dir, async () => null, {
    update: async (install) => {
      asked.push(install);
      return report(install) as never;
    },
  });
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return asked;
}

async function cloud(dir: string, release: object | null) {
  const server = createServer((request, response) => {
    if (request.url === '/.well-known/openknowledge-cloud' && release !== null) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(release));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFederatedMcpPointer(dir, {
    resource: `${origin}/mcp`,
    issuer: `${origin}/auth`,
    keyringService: 'synthetic-cli-fixture',
  });
  return origin;
}

test('update asks the running app to install and reports what it is doing', async () => {
  const dir = await home();
  const asked = await app(dir, () => ({
    current: '0.81.4',
    available: '0.82.0',
    action: 'installing',
    channel: 'cloud',
  }));
  expect(await cli(dir, ['update'])).toEqual({
    code: 0,
    out: 'Updating OpenKnowledge from 0.81.4 to 0.82.0. The app relaunches when the update is ready.\n',
    err: '',
  });
  expect(asked).toEqual([true]);
});

test('update --check only asks for a report, and --format=json is machine readable', async () => {
  const dir = await home();
  const asked = await app(dir, () => ({
    current: '0.81.4',
    available: '0.82.0',
    action: 'available',
    channel: 'cloud',
  }));
  const result = await cli(dir, ['update', '--check', '--format=json']);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({
    current: '0.81.4',
    available: '0.82.0',
    action: 'available',
    channel: 'cloud',
  });
  expect(asked).toEqual([false]);
});

test('update with the app closed exits 69 and says how to update', async () => {
  const dir = await home();
  expect(await cli(dir, ['update'])).toEqual({
    code: 69,
    out: '',
    err: 'Open OpenKnowledge, then run `openknowledge update` again, or download the latest version from https://openknowledge.ai/download.\n',
  });
});

test.each([[['update']], [['update', '--check']]])(
  '%j with the app closed starts nothing and says to open the app',
  async (argv) => {
    const dir = await home();
    gatewayStart.starts = 0;
    expect(await cli(dir, argv, {}, true)).toEqual({
      code: 69,
      out: '',
      err: `Open OpenKnowledge, then run \`openknowledge ${argv.join(' ')}\` again, or download the latest version from https://openknowledge.ai/download.\n`,
    });
    expect(gatewayStart.starts).toBe(0);
  },
);

test('update against an app that predates CLI updates exits 69 and names the in-app path', async () => {
  const dir = await home();
  const server = await serveCloudTokens(dir, async () => null);
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const result = await cli(dir, ['update', '--format=json']);
  expect(result.code).toBe(69);
  expect(JSON.parse(result.out).error.code).toBe('app-update-unsupported');
});

test('update reports an app-side failure with its message and exits 69', async () => {
  const dir = await home();
  await app(dir, () => ({
    current: '0.81.4',
    available: null,
    action: 'failed',
    channel: 'cloud',
    message: 'The update check failed. Try again in a moment.',
  }));
  expect(await cli(dir, ['update'])).toEqual({
    code: 69,
    out: '',
    err: 'The update check failed. Try again in a moment.\n',
  });
});

const release = (minAppVersion: string | null) => ({ buildSha: 'abc123', minAppVersion });
const releaseBuild = { OK_RELEASE_VERSION: '0.85.1-cloud.1700' };

function asCloud() {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  cleanups.push(async () => vi.unstubAllEnvs());
}

test('standalone login with a saved app account asks to open the app without requesting a CLI host', async ({
  onTestFinished,
}) => {
  asCloud();
  const dir = await home();
  vi.stubEnv('OK_CLOUD_ORIGIN', await cloud(dir, null));
  const installKind = vi.spyOn(gatewayRoute, 'cliInstallKind').mockResolvedValue('cli');
  onTestFinished(() => installKind.mockRestore());
  gatewayStart.starts = 0;

  const result = await cli(dir, ['login'], {}, true);

  expect(result.code).not.toBe(0);
  expect(result.err).toContain('saved sign-in');
  expect.soft(gatewayStart.starts).toBe(0);
  expect(result.err).toMatch(/\b(?:open|reopen|start|launch) (?:the )?OpenKnowledge Cloud\b/i);
});

test('app-bundled login with a saved app account and nothing running tries to start the app to read it', async () => {
  asCloud();
  const dir = await home();
  vi.stubEnv('OK_CLOUD_ORIGIN', await cloud(dir, null));
  gatewayStart.starts = 0;

  const result = await cli(dir, ['login'], {}, true);

  expect(result.code).toBe(69);
  expect(gatewayStart.starts).toBe(1);
  expect(result.err).toContain('saved sign-in');
  expect(result.err).toContain('A test stand-in started nothing.');
});

test('version reports a compatible Cloud and exits 0', async () => {
  asCloud();
  const dir = await home();
  const origin = await cloud(dir, release('0.85.0'));
  const result = await cli(dir, ['version', '--format=json'], releaseBuild);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({
    app: { version: '0.85.1-cloud.1700', packageVersion: pkg.version },
    cloud: { origin, buildSha: 'abc123', minAppVersion: '0.85.0', appMajor: null },
    verdict: 'compatible',
    message:
      'This app (0.85.1-cloud.1700) meets the minimum app version OpenKnowledge Cloud accepts (0.85.0).',
  });
});

test('version recognizes a standalone CLI sign-in without a desktop account pointer', async () => {
  const dir = await home();
  const origin = await cloud(dir, release(null));
  writeFederatedMcpPointer(dir, null);
  const directory = join(openKnowledgeUserHomeDir(dir), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'account.json'),
    JSON.stringify({
      resource: `${origin}/mcp`,
      issuer: `${origin}/auth`,
      keyringService: 'synthetic-cli-fixture',
    }),
  );
  const result = await cli(dir, ['version', '--format=json'], releaseBuild);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    cloud: { origin },
    verdict: 'unchecked',
  });
});

test('version tells an outdated app to update or use the Cloud MCP and exits 78', async () => {
  asCloud();
  const dir = await home();
  const origin = await cloud(dir, release('0.86.0'));
  const result = await cli(dir, ['version'], releaseBuild);
  expect(result.code).toBe(78);
  expect(result.out).toContain('App: 0.85.1-cloud.1700\n');
  expect(result.out).toContain('supports app 0.86.0 and newer');
  expect(result.out).toContain('Verdict: update-desktop\n');
  expect(result.out).toContain('run `openknowledge-cloud update`');
  expect(result.out).toContain(`OpenKnowledge Cloud MCP at ${origin}/mcp`);
});

test('version calls a build without a release stamp a development build and exits 0', async () => {
  const dir = await home();
  await cloud(dir, release('0.86.0'));
  const result = await cli(dir, ['version']);
  expect(result.code).toBe(0);
  expect(result.out).toContain(`App: development build (${pkg.version})\n`);
  expect(result.out).toContain('Verdict: development\n');
});

test('version run as its own process calls a build without a release stamp a development build', async () => {
  const dir = await home();
  await cloud(dir, release('0.86.0'));
  const result = await run(dir, ['version'], { OK_RELEASE_VERSION: undefined });
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(`App: development build (${pkg.version})\n`);
  expect(result.out).toContain('Verdict: development\n');
  expect(result.out).not.toContain('undefined');
});

test('version with an unreachable Cloud document is unknown and exits 0', async () => {
  const dir = await home();
  await cloud(dir, null);
  const result = await cli(dir, ['version', '--format=json']);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ verdict: 'unknown' });
});

test.each([
  {
    app: 'signed in earlier but not running',
    running: false,
    signIn: "The app on this computer has a saved sign-in, which couldn't be read.\n",
    report: { status: 'unreadable', where: 'app' },
  },
  {
    app: 'running and signed in',
    running: true,
    signIn: 'Signed in as person@example.com in the app.\n',
    report: { status: 'signed-in', where: 'app', email: 'person@example.com' },
  },
])(
  'status with the app $app reports its sign-in and the same compatibility verdict as version, with its exit code',
  async ({ running, signIn, report }) => {
    const dir = await home();
    asCloud();
    vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
    vi.stubEnv(CLOUD_CREDENTIAL_SEED_ENV, '[]');
    vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', undefined);
    cleanups.push(async () => vi.unstubAllEnvs());
    await cloud(dir, release('0.86.0'));
    if (running) {
      const server = await serveCloudTokens(dir, async () => null, {
        account: async () => ({ kind: 'account', email: 'person@example.com' }),
      });
      cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    }
    const status = await cli(dir, ['status'], releaseBuild);
    const version = await cli(dir, ['version'], releaseBuild);
    expect(status.code).toBe(78);
    expect(version.code).toBe(78);
    expect(status.out.startsWith(signIn)).toBe(true);
    expect(status.out.slice(signIn.length)).toBe(version.out);
    const statusJson = await cli(dir, ['status', '--json'], releaseBuild);
    const versionJson = await cli(dir, ['version', '--json'], releaseBuild);
    expect(statusJson.code).toBe(78);
    expect(JSON.parse(statusJson.out)).toEqual({
      signIn: report,
      ...JSON.parse(versionJson.out),
    });
  },
);

test('help lists the registered tools and visible commands, hides version, and names the app version', async () => {
  const dir = await home();
  const origin = await cloud(dir, release(null));
  const { out } = await cli(dir, ['--help'], releaseBuild);
  expect(/^ {2}Tools {7}(.+)\.$/m.exec(out)?.[1]?.split(', ')).toEqual(
    brainToolDefinitions()
      .map(({ name }) => name)
      .filter((name) => !CLI_ONLY_TOOLS.has(name)),
  );
  expect(/^ {2}Commands {4}(.+)\.$/m.exec(out)?.[1]?.split(', ').toSorted()).toEqual(
    [
      'folder-sync',
      'login',
      'logout',
      'open',
      'ps',
      'rotate-token',
      'start-at-login',
      'status',
      'stop',
      'update',
      'upload',
    ].toSorted(),
  );
  expect(out).not.toMatch(/^ {2}(version|host) /m);
  expect(out.trimEnd()).toMatch(
    new RegExp(
      `This help describes app 0\\.85\\.1-cloud\\.1700\\. Cloud may be newer: run \`openknowledge status\` to check, and see ${origin}/v1/mcp-tools and ${origin}/v1/docs for what Cloud serves now\\.$`,
    ),
  );
  expect((await cli(dir, ['exec', '--help'], releaseBuild)).out).toContain(
    'This help describes app 0.85.1-cloud.1700.',
  );
});

const TOO_OLD = 'This app is too old for OpenKnowledge Cloud. Run `openknowledge update`.';
const DIVERGED =
  'OpenKnowledge Cloud runs a newer major; this help may list tools Cloud has changed. Run `openknowledge update`.';
const CLOUD_TOO_OLD = TOO_OLD.replace('`openknowledge update`', '`openknowledge-cloud update`');
const CLOUD_DIVERGED = DIVERGED.replace('`openknowledge update`', '`openknowledge-cloud update`');

test('help warns from the last verdict status recorded for this app version', async () => {
  asCloud();
  const dir = await home();
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
  vi.stubEnv(CLOUD_CREDENTIAL_SEED_ENV, '[]');
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', undefined);
  cleanups.push(async () => vi.unstubAllEnvs());
  await cloud(dir, release('0.86.0'));
  expect((await cli(dir, ['--help'], releaseBuild)).out).not.toContain(CLOUD_TOO_OLD);
  const status = await cli(dir, ['status'], releaseBuild);
  expect(status.code, status.err).toBe(78);
  expect((await cli(dir, ['--help'], releaseBuild)).out.startsWith(`${CLOUD_TOO_OLD}\n`)).toBe(
    true,
  );
  expect((await cli(dir, ['exec', '--help'], releaseBuild)).out).toContain(CLOUD_TOO_OLD);
  const updated = await cli(dir, ['--help'], { OK_RELEASE_VERSION: '0.86.1-cloud.1800' });
  expect(updated.out).not.toContain(CLOUD_TOO_OLD);
});

test('help warns about a diverged major recorded by version', async () => {
  asCloud();
  const dir = await home();
  await cloud(dir, { buildSha: 'abc123', minAppVersion: null, appMajor: 1 });
  await cli(dir, ['version'], releaseBuild);
  expect((await cli(dir, ['--help'], releaseBuild)).out.startsWith(`${CLOUD_DIVERGED}\n`)).toBe(
    true,
  );
});

test('an unreadable verdict record never fails help or warns', async () => {
  const dir = await home();
  const directory = join(openKnowledgeUserHomeDir(dir), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'compatibility.json'), '{not json');
  const result = await cli(dir, ['--help'], releaseBuild);
  expect(result.code).toBe(0);
  expect(result.out).not.toContain(TOO_OLD);
  expect(result.out).toContain('/v1/mcp-tools and /v1/docs on your OpenKnowledge Cloud address');
});

test('a verdict record naming an inherited property never prints a banner', async () => {
  const dir = await home();
  const origin = await cloud(dir, release(null));
  const directory = join(openKnowledgeUserHomeDir(dir), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'compatibility.json'),
    JSON.stringify({ origin, verdict: 'constructor', appVersion: releaseBuild.OK_RELEASE_VERSION }),
  );
  const result = await cli(dir, ['--help'], releaseBuild);
  expect(result.code).toBe(0);
  expect(result.out).not.toContain('[native code]');
});

async function refusingCloud(dir: string, code: string, data?: unknown, status?: number) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [{ type: 'text', text: code }],
            structuredContent: {
              error: {
                code,
                message: code,
                ...(status === undefined ? {} : { status }),
                ...(data === undefined ? {} : { data }),
              },
            },
            isError: true,
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFederatedMcpPointer(dir, {
    resource: `${origin}/mcp`,
    issuer: `${origin}/auth`,
    keyringService: 'synthetic-cli-fixture',
  });
  const tokens = await serveCloudTokens(dir, async () => ({
    token: 'synthetic-token',
    expiresAt: Date.now() + 600_000,
  }));
  cleanups.push(() => new Promise((resolve) => tokens.close(resolve)));
}

test('a client-outdated refusal from a Cloud command records the verdict help then warns about, for that Cloud only', async () => {
  const dir = await home();
  await refusingCloud(dir, 'not-found');
  await cli(dir, ['exec', '--brain', 'acme/wiki', 'ls'], releaseBuild);
  expect((await cli(dir, ['--help'], releaseBuild)).out).not.toContain(TOO_OLD);
  const other = await home();
  await refusingCloud(other, 'client-outdated');
  const refused = await cli(other, ['exec', '--brain', 'acme/wiki', 'ls'], releaseBuild);
  expect(refused.code).toBe(78);
  expect((await cli(other, ['--help'], releaseBuild)).out.startsWith(`${TOO_OLD}\n`)).toBe(true);
  writeFederatedMcpPointer(other, {
    resource: 'https://another-cloud.invalid/mcp',
    issuer: 'https://another-cloud.invalid/auth',
    keyringService: 'synthetic-cli-fixture',
  });
  expect((await cli(other, ['--help'], releaseBuild)).out).not.toContain(TOO_OLD);
});

test.each([
  [
    'client-outdated',
    { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' },
    78,
    true,
  ],
  ['conflict', { reason: 'client-outdated' }, 65, false],
])(
  'records only a typed relayed HTTP version refusal for later help: %s %j',
  async (code, data, exit, outdated) => {
    const dir = await home();
    await refusingCloud(dir, code, data, 409);

    const refused = await cli(dir, ['exec', '--brain', 'acme/wiki', 'ls'], releaseBuild);

    expect(refused.code).toBe(exit);
    expect(refused.err).toContain(`${code}:`);
    expect((await cli(dir, ['--help'], releaseBuild)).out.includes(TOO_OLD)).toBe(outdated);
  },
);

test('an ordinary exec exit 78 does not record an outdated-app verdict', async () => {
  const dir = await home();
  await cloud(dir, release(null));

  await recordOutdatedRefusal(dir, releaseBuild.OK_RELEASE_VERSION, {
    structuredContent: { exitCode: 78, stdout: '', stderr: '' },
  });

  expect((await cli(dir, ['--help'], releaseBuild)).out).not.toContain(TOO_OLD);
});
