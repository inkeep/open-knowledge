import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { getLogger } from '../logger.ts';
import { agentUpdatesSettled } from './install-store.ts';
import { AgentLaunchError, resolveRegistryLaunch, spawnAcpAgent } from './launch.ts';
import {
  captureChild,
  compareVersions,
  npmNative,
  registryPackage,
  withAcquisitionHome,
} from './package-acquisition.test-helper.ts';

type AcquisitionFactory = (run: (home: string) => Promise<void>) => Promise<void>;

export function acquisitionFailureContract(
  factory: AcquisitionFactory,
  { uvxOnAgentSpawnPath = true }: { uvxOnAgentSpawnPath?: boolean } = {},
): void {
  const log = getLogger('acquisition-contract');
  describe('native acquisition contract', () => {
    test('an admitted exact package keeps its pin', async () => {
      await factory(async () => {
        const launch = await resolveRegistryLaunch(registryPackage('is-number@7.0.0'), null, log);
        expect(launch.args).toEqual(['-y', 'is-number@7.0.0', '--version']);
      });
    });
    test('a cutoff substitutes the newest admitted version below the catalog pin', async () => {
      await factory(async (home) => {
        writeFileSync(join(home, '.npmrc'), 'before=2018-04-01T00:00:00Z\n');
        const launch = await resolveRegistryLaunch(registryPackage('is-number@7.0.0'), null, log);
        expect(launch.args).toEqual(['-y', 'is-number@6.0.0', '--version']);
      });
    });
    test('uvx retains the native cutoff refusal', async (ctx) => {
      ctx.skip(
        !uvxOnAgentSpawnPath,
        'uvx must be available to exercise its native acquisition refusal',
      );
      await factory(async (home) => {
        process.env.UV_EXCLUDE_NEWER = '1970-01-01';
        const launch = await resolveRegistryLaunch(
          registryPackage('ruff@0.16.7', 'uvx'),
          null,
          log,
        );
        const result = await captureChild(
          launch.kind === 'npx' ? spawnAcpAgent(launch) : spawnAcpAgent(launch, home),
        );
        expect(result.code, result.stderr).not.toBe(0);
        expect(result.stderr).toContain('No solution found when resolving tool dependencies');
        expect(result.stderr).toContain('filtered by `exclude-newer`');
      });
    });
    test('plain ETARGET does not downgrade a nonexistent pin', async () => {
      await factory(async () => {
        const spec = 'is-number@9999.0.0';
        const control = await npmNative(['pack', spec, '--dry-run', '--ignore-scripts', '--json']);
        expect(control.code, control.stderr).not.toBe(0);
        expect(control.stderr).toContain('ETARGET');
        expect(control.stderr).not.toContain('with a date before');
        const result = await resolveRegistryLaunch(registryPackage(spec), null, log).catch(
          (error: unknown) => error,
        );
        expect(result).toBeInstanceOf(AgentLaunchError);
        expect(result).toMatchObject({
          code: 'install-failed',
          message: `Could not acquire ${spec}.`,
          machineDetail: expect.stringContaining('ETARGET'),
        });
      });
    });
    test('no admitted version reports a release-policy refusal', async () => {
      await factory(async (home) => {
        writeFileSync(join(home, '.npmrc'), 'before=1970-01-01\n');
        await expect(
          resolveRegistryLaunch(registryPackage('is-number@7.0.0'), null, log),
        ).rejects.toMatchObject({
          code: 'install-failed',
          message: expect.stringContaining("package manager's release-date policy"),
        });
      });
    });
  });
}

export type AcquisitionRegistryControl = {
  closeRegistry: () => Promise<void>;
  holdTarball: (name: string, version: string) => () => void;
  corruptTarball: (name: string, version: string) => void;
};

export const ARGV_PROBE_PACKAGE = 'ok-argv-probe';
export const ARGV_PROBE_VERSION = '1.0.0';
export const ACP_FIXTURE_PACKAGE = 'ok-acp-fixture';
export const ACP_FIXTURE_STARTS_ENV = 'OK_ACP_FIXTURE_STARTS';
export const ACP_FIXTURE_ENV_LOG_ENV = 'OK_ACP_FIXTURE_ENV_LOG';
export const ACP_FIXTURE_NPX_ONLY_VERSION = '1.2.0';
export const ACP_FIXTURE_INIT_GATE_ENV = 'OK_ACP_FIXTURE_INIT_GATE';
export const ACP_FIXTURE_REFUSE_SESSION_ENV = 'OK_ACP_FIXTURE_REFUSE_SESSION';
export const ACP_FIXTURE_REFUSE_INIT_ENV = 'OK_ACP_FIXTURE_REFUSE_INIT';
export const CLAUDE_CLI_FIXTURE_PACKAGE = 'ok-acp-claude-fixture';
export const CLAUDE_CLI_FIXTURE_LOG_ENV = 'OK_ACP_FIXTURE_CLAUDE_CLI_LOG';
export const CLAUDE_CLI_FIXTURE_GATE_ENV = 'OK_ACP_FIXTURE_CLAUDE_CLI_GATE';
export const CLAUDE_CLI_FIXTURE_FAIL_ENV = 'OK_ACP_FIXTURE_CLAUDE_CLI_FAIL';
const CLAUDE_AGENT_SDK_FIXTURE_PACKAGE = '@anthropic-ai/claude-agent-sdk';
const CLAUDE_CLI_PLATFORM_PACKAGE = `${CLAUDE_AGENT_SDK_FIXTURE_PACKAGE}-${process.platform}-${process.arch}`;

const acpFixtureBin = (version: string): string => `
const { appendFileSync, existsSync } = require('node:fs');
const logStart = (extra) => {
  if (!process.env.${ACP_FIXTURE_ENV_LOG_ENV}) return;
  appendFileSync(
    process.env.${ACP_FIXTURE_ENV_LOG_ENV},
    JSON.stringify({
      npmCommand: process.env.npm_command ?? null,
      loglevel: process.env.npm_config_loglevel ?? null,
      yes: process.env.npm_config_yes ?? null,
      firstPathEntry: (process.env.PATH ?? '').split(require('node:path').delimiter)[0],
      args: process.argv.slice(2),
      ...extra,
    }) + '\\n',
  );
};
${version === ACP_FIXTURE_NPX_ONLY_VERSION ? "if (process.env.npm_command !== 'exec') { logStart({ refused: true }); process.exit(3); }" : ''}
logStart({});
const whenOpen = (gate, reply) => {
  if (!gate || existsSync(gate)) return reply();
  const timer = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(timer);
    reply();
  }, 20);
};
appendFileSync(process.env.${ACP_FIXTURE_STARTS_ENV}, ${JSON.stringify(`${version}\n`)});
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf('\\n'); at !== -1; at = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (line.trim() === '') continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const refuseInit = process.env.${ACP_FIXTURE_REFUSE_INIT_ENV};
    if (message.method === 'initialize' && refuseInit && existsSync(refuseInit)) {
      const error = { code: -32603, message: 'fixture refuses to initialize' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error }) + '\\n');
      continue;
    }
    const refuseSession = process.env.${ACP_FIXTURE_REFUSE_SESSION_ENV};
    if (message.method === 'session/new' && refuseSession && existsSync(refuseSession)) {
      const error = { code: -32603, message: 'fixture refuses this session' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error }) + '\\n');
      continue;
    }
    const result =
      message.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        : message.method === 'session/new'
          ? { sessionId: 'fixture-session-' + process.pid }
          : message.method === 'session/prompt'
            ? { stopReason: 'end_turn' }
            : {};
    const reply = () =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    if (message.method === 'initialize') whenOpen(process.env.${ACP_FIXTURE_INIT_GATE_ENV}, reply);
    else reply();
  }
});`;

export type FixturePackage = {
  readonly name: string;
  readonly version: string;
  readonly published: string;
  readonly bin?: string;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly files?: Record<string, string | Buffer>;
};

export async function withLocalAcquisitionRegistry(
  run: (home: string, control: AcquisitionRegistryControl) => Promise<void>,
  {
    npmFetchTimeoutMs,
    extraPackages = [],
  }: { npmFetchTimeoutMs?: number; extraPackages?: FixturePackage[] } = {},
): Promise<void> {
  await withAcquisitionHome(async (home) => {
    if (npmFetchTimeoutMs !== undefined) {
      process.env.npm_config_fetch_timeout = String(npmFetchTimeoutMs);
    }
    const packages = new Map<
      string,
      Map<
        string,
        {
          bytes: Buffer;
          published: string;
          manifest: { bin?: Record<string, string>; dependencies?: Record<string, string> };
        }
      >
    >();
    const fixturePackages: FixturePackage[] = [
      { name: 'is-number', version: '7.0.0', published: '2018-07-04T15:08:58.238Z' },
      { name: 'is-number', version: '6.0.0', published: '2018-03-31T17:02:39.953Z' },
      {
        name: '@agentclientprotocol/claude-agent-acp',
        version: '0.75.1',
        published: '2018-07-04T15:08:58.238Z',
      },
      {
        name: ARGV_PROBE_PACKAGE,
        version: ARGV_PROBE_VERSION,
        published: '2018-07-04T15:08:58.238Z',
        bin: `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), script: require('node:fs').realpathSync(__filename) }));`,
      },
      {
        name: CLAUDE_CLI_PLATFORM_PACKAGE,
        version: '1.0.0',
        published: '2018-01-15T00:00:00.000Z',
        files: {
          claude: `#!/usr/bin/env node
const fs = require('node:fs');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? null;
fs.appendFileSync(process.env.${CLAUDE_CLI_FIXTURE_LOG_ENV}, JSON.stringify({ args: process.argv.slice(2), configDir, configDirExists: configDir !== null && fs.existsSync(configDir) }) + '\\n');
const finish = () => process.exit(process.env.${CLAUDE_CLI_FIXTURE_FAIL_ENV} ? 1 : 0);
const gate = process.env.${CLAUDE_CLI_FIXTURE_GATE_ENV};
if (gate) {
  const timer = setInterval(() => {
    if (fs.existsSync(gate)) {
      clearInterval(timer);
      finish();
    }
  }, 20);
} else finish();
`,
        },
      },
      {
        name: CLAUDE_AGENT_SDK_FIXTURE_PACKAGE,
        version: '1.0.0',
        published: '2018-01-15T00:00:00.000Z',
        dependencies: { [CLAUDE_CLI_PLATFORM_PACKAGE]: '1.0.0' },
      },
      ...[
        { version: '1.0.0', published: '2018-02-01T00:00:00.000Z' },
        { version: '1.1.0', published: '2018-03-01T00:00:00.000Z' },
      ].map(({ version, published }) => ({
        name: CLAUDE_CLI_FIXTURE_PACKAGE,
        version,
        published,
        bin: acpFixtureBin(version),
        dependencies: { [CLAUDE_AGENT_SDK_FIXTURE_PACKAGE]: '1.0.0' },
      })),
      ...[
        { version: '0.9.0', published: '2018-01-01T00:00:00.000Z' },
        { version: '1.0.0', published: '2018-02-01T00:00:00.000Z' },
        { version: '1.1.0', published: '2018-03-01T00:00:00.000Z' },
        { version: ACP_FIXTURE_NPX_ONLY_VERSION, published: '2018-06-01T00:00:00.000Z' },
        { version: '2.0.0', published: '2018-07-04T15:08:58.238Z' },
      ].map(({ version, published }) => ({
        name: ACP_FIXTURE_PACKAGE,
        version,
        published,
        bin: acpFixtureBin(version),
      })),
    ];
    for (const { name, version, published, bin, dependencies, optionalDependencies, files } of [
      ...fixturePackages,
      ...extraPackages,
    ]) {
      const directory = join(home, `${name.replaceAll('/', '-')}-${version}`);
      mkdirSync(join(directory, 'package'), { recursive: true });
      const manifest = {
        ...(bin === undefined ? {} : { bin: { [basename(name)]: 'bin.js' } }),
        ...(dependencies === undefined ? {} : { dependencies }),
        ...(optionalDependencies === undefined ? {} : { optionalDependencies }),
      };
      writeFileSync(
        join(directory, 'package/package.json'),
        JSON.stringify({ name, version, ...manifest }),
      );
      if (bin !== undefined) {
        writeFileSync(join(directory, 'package/bin.js'), `#!/usr/bin/env node\n${bin}\n`, {
          mode: 0o755,
        });
      }
      for (const [file, content] of Object.entries(files ?? {})) {
        writeFileSync(join(directory, 'package', file), content, { mode: 0o755 });
      }
      const archive = join(directory, 'fixture.tgz');
      execFileSync('tar', ['-czf', 'fixture.tgz', 'package'], { cwd: directory });
      let releases = packages.get(name);
      if (!releases) {
        releases = new Map();
        packages.set(name, releases);
      }
      releases.set(version, { bytes: readFileSync(archive), published, manifest });
    }
    const heldTarballs = new Map<string, Promise<void>>();
    const openHolds = new Set<() => void>();
    const corruptTarballs = new Set<string>();
    const endpoint = createServer((req, res) => {
      const pathname = decodeURIComponent(req.url ?? '/');
      if (pathname === '/simple/ruff/') {
        res.setHeader('content-type', 'application/vnd.pypi.simple.v1+json');
        res.end(
          JSON.stringify({
            meta: { 'api-version': '1.1' },
            name: 'ruff',
            versions: ['0.16.7'],
            files: [
              {
                filename: 'ruff-0.16.7-py3-none-any.whl',
                url: '/refusal-only/ruff.whl',
                hashes: {},
                'upload-time': '2025-01-01T00:00:00Z',
                size: 1,
              },
            ],
          }),
        );
        return;
      }
      if (pathname === '/refusal-only/ruff.whl') {
        res.writeHead(409, { 'content-type': 'text/plain' });
        res.end(
          'This fixture covers cutoff refusal only; Python package installation is unsupported.',
        );
        return;
      }
      const archive = pathname.match(/^(.*)\/([^/]+)\.tgz$/);
      const name = (archive?.[1] ?? pathname).slice(1);
      const releases = packages.get(name);
      if (!releases) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (archive) {
        const release = releases.get(archive[2]);
        const tarball = `${name}@${archive[2]}`;
        const respond = (): void => {
          res.writeHead(release ? 200 : 404);
          res.end(corruptTarballs.has(tarball) ? 'corrupted tarball' : release?.bytes);
        };
        const held = heldTarballs.get(tarball);
        if (held === undefined) respond();
        else void held.then(respond);
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: [...releases.keys()].sort(compareVersions).at(-1) },
          versions: Object.fromEntries(
            [...releases].map(([version, { bytes, manifest }]) => [
              version,
              {
                name,
                version,
                ...manifest,
                dist: {
                  tarball: `http://${req.headers.host}/${name}/${version}.tgz`,
                  shasum: createHash('sha1').update(bytes).digest('hex'),
                },
              },
            ]),
          ),
          time: Object.fromEntries(
            [...releases].map(([version, { published }]) => [version, published]),
          ),
        }),
      );
    });
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    const address = endpoint.address();
    if (address === null || typeof address === 'string') throw new Error('missing port');
    process.env.npm_config_registry = `http://127.0.0.1:${address.port}/`;
    process.env.UV_OFFLINE = '0';
    process.env.UV_DEFAULT_INDEX = `http://127.0.0.1:${address.port}/simple`;
    let stopped = false;
    const closeRegistry = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    };
    const holdTarball = (name: string, version: string): (() => void) => {
      const tarball = `${name}@${version}`;
      const hold = Promise.withResolvers<void>();
      heldTarballs.set(tarball, hold.promise);
      const release = (): void => {
        heldTarballs.delete(tarball);
        openHolds.delete(release);
        hold.resolve();
      };
      openHolds.add(release);
      return release;
    };
    const corruptTarball = (name: string, version: string): void => {
      corruptTarballs.add(`${name}@${version}`);
    };
    try {
      await run(home, { closeRegistry, holdTarball, corruptTarball });
    } finally {
      for (const release of openHolds) release();
      await agentUpdatesSettled();
      await closeRegistry();
    }
  });
}
