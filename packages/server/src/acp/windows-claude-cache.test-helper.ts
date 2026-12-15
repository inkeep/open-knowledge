import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  type AcquisitionRegistryControl,
  type FixturePackage,
  withLocalAcquisitionRegistry,
} from './acquisition-contract.test-helper.ts';
import { agentUpdatesSettled } from './install-store.ts';
import * as launches from './launch.ts';
import {
  installNodeFixture,
  npmCli,
  native as runNative,
  writeExecutable,
} from './package-acquisition.test-helper.ts';
import { AcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

const adapter = '@agentclientprotocol/claude-agent-acp';
const sdk = '@anthropic-ai/claude-agent-sdk';
const native = '@anthropic-ai/claude-agent-sdk-win32-x64';
const sdkPin = '0.3.330';
const published = '2020-01-01T00:00:00.000Z';
const older = '0.109.0';
const current = '0.110.0';
export const missingClaudeRuntime =
  'Claude native binary not found for win32-x64. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set CLAUDE_CODE_EXECUTABLE.';

type SessionRequest = {
  method: string;
  sessionId: string;
  runtime: string | null;
  adapterPath: string;
  text?: string;
};

const adapterBin = `
const fs = require('node:fs');
const readline = require('node:readline');
const id = 'session-' + process.pid;
readline.createInterface({input: process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result = {};
  let error;
  if (req.method === 'initialize') {
    result = {protocolVersion: 1, agentCapabilities: {sessionCapabilities: {resume: {}}}};
    if (process.env.FIXTURE_AUTH_AT) result.authMethods = [
      {id: 'claude-ai-login', name: 'Claude Subscription', type: 'terminal',
       args: ['--cli', 'auth', 'login'], env: {SIGN_IN_MODE: 'fixture-terminal-only'}},
      {id: 'browser', name: 'Browser'}
    ];
  } else if (req.method.startsWith('session/')) {
    let runtime = null;
    try {
      runtime = require('${sdk}').runtime();
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err;
      error = {code: -32603, message: 'Internal error', data: {details: ${JSON.stringify(missingClaudeRuntime)}}};
    }
    if (!error && req.method === process.env.FIXTURE_AUTH_AT)
      error = {code: -32000, message: 'Sign in required'};
    if (process.env.FIXTURE_AGENT_ERROR)
      error = {code: -32603, message: 'Internal error', data: {details: process.env.FIXTURE_AGENT_ERROR}};
    const text = req.params.prompt?.filter(block => block.type === 'text').map(block => block.text).at(-1);
    fs.appendFileSync(process.env.FIXTURE_REQUESTS, JSON.stringify({
      method: req.method, sessionId: req.params.sessionId ?? id, runtime, text, adapterPath: __filename
    }) + '\\n');
    if (req.method === 'session/new') result = {sessionId: id};
    if (req.method === 'session/prompt') result = {stopReason: 'end_turn'};
  }
  const send = () => process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, ...(error ? {error} : {result})}) + '\\n');
  const gate = process.env.FIXTURE_SESSION_GATE;
  if (req.method === 'session/new' && fs.existsSync(gate)) {
    const released = () => {
      if (fs.existsSync(gate)) return;
      fs.unwatchFile(gate, released);
      send();
    };
    fs.watchFile(gate, {interval: 20}, released);
    released();
  } else send();
});
`;

const packages: FixturePackage[] = [
  ...[older, current].map((version) => ({
    name: adapter,
    version,
    published,
    bin: adapterBin,
    dependencies: { [sdk]: sdkPin },
  })),
  {
    name: sdk,
    version: sdkPin,
    published,
    optionalDependencies: { [native]: sdkPin },
    files: {
      'index.js': `exports.runtime = () => {
        const managed = process.env.CLAUDE_CODE_EXECUTABLE;
        if (!managed) return require.resolve('${native}/claude.exe');
        require('node:child_process').execFileSync(managed, ['--version']);
        return managed;
      };`,
    },
  },
  { name: native, version: sdkPin, published, files: { 'claude.exe': 'fixture runtime' } },
];

function cacheEntry(home: string, specs: string[]) {
  const key = specs.toSorted((a, b) => a.localeCompare(b, 'en')).join('\n');
  return join(
    home,
    'npm-cache',
    '_npx',
    createHash('sha512').update(key).digest('hex').slice(0, 16),
  );
}

function installWindowsNpxFixture(home: string) {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  installNodeFixture(bin);
  const npm = npmCli('npm');
  const npx = npmCli('npx');
  writeExecutable(join(bin, 'npm'), `require(${JSON.stringify(npm)});`);
  writeExecutable(
    join(bin, 'npx'),
    `
const fs = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--call=exit 0')) {
  const specs = args.filter(arg => arg.startsWith('--package=')).map(arg => arg.slice('--package='.length));
  const key = specs.sort((a,b) => a.localeCompare(b, 'en')).join('\\n');
  if (specs.length === 2)
    fs.appendFileSync(process.env.FIXTURE_INSTALLS, key.replaceAll('\\n', ' ') + '\\n');
  const child = require('node:child_process').spawnSync(process.execPath,
    [${JSON.stringify(npx)}, ...args], {stdio: 'inherit'});
  if (child.status !== 0) process.exit(child.status ?? 1);
  if (process.platform !== 'win32') {
    const hash = require('node:crypto').createHash('sha512').update(key).digest('hex').slice(0,16);
    const shim = join(process.env.npm_config_cache, '_npx', hash, 'node_modules', '.bin', 'claude-agent-acp');
    if (fs.existsSync(shim)) {
      fs.writeFileSync(shim + '.cmd', "#!/usr/bin/env node\\nrequire('../${adapter}/bin.js');\\n", {mode: 0o755});
      fs.unlinkSync(shim);
    }
  }
} else {
  if (process.platform !== 'win32' && args.includes('--yes=false')) {
    const single = args.findIndex(arg => arg.startsWith('${adapter}@'));
    if (single >= 0) args.splice(single, 1, '--package=' + args[single], 'claude-agent-acp.cmd');
    else {
      const bin = args.indexOf('claude-agent-acp');
      if (bin >= 0) args[bin] += '.cmd';
    }
    process.argv.splice(2, process.argv.length - 2, ...args);
  }
  require(${JSON.stringify(npx)});
}
`,
  );
  return bin;
}

async function createFixture(home: string) {
  const log = getLogger('windows-claude-cache-test');
  const info = vi.spyOn(log, 'info');
  const bin = installWindowsNpxFixture(home);
  const localDir = join(home, 'project');
  mkdirSync(localDir);
  const requestsFile = join(home, 'requests');
  const installs = join(home, 'paired-installs');
  writeFileSync(requestsFile, '');
  writeFileSync(installs, '');
  let version = current;
  const env: Record<string, string> = {
    PATH: [bin, process.env.PATH].join(delimiter),
    FIXTURE_REQUESTS: requestsFile,
    FIXTURE_INSTALLS: installs,
    FIXTURE_SESSION_GATE: join(home, 'hold-session'),
  };
  const agent = (): RegistryAgent => ({
    id: 'claude-acp',
    name: 'Claude',
    version,
    distribution: { npx: { package: `${adapter}@${version}`, env } },
  });
  const records = join(home, 'records');
  const resolve = launches.resolveRegistryLaunch;
  const confirmations: Promise<void>[] = [];
  const resolver = vi
    .spyOn(launches, 'resolveRegistryLaunch')
    .mockImplementation(async (agent, key, log, _records, prepare, options) => {
      const launch = await resolve(agent, key, log, records, prepare, {
        ...options,
        isWindowsX64: () => true,
      });
      if (launch?.kind !== 'npx' || launch.incompleteClaude === undefined) return launch;
      const { confirm } = launch.incompleteClaude;
      return {
        ...launch,
        incompleteClaude: {
          ...launch.incompleteClaude,
          confirm: () => {
            const confirmation = confirm();
            confirmations.push(confirmation);
            return confirmation;
          },
        },
      };
    });
  const confirmed = async () => {
    for (let joined = 0; joined < confirmations.length; joined = confirmations.length)
      await Promise.allSettled(confirmations.slice(joined));
  };
  const manager = new AcpThreadManager({
    contentDir: localDir,
    localDir,
    globalDir: null,
    projectSkillSourceDir: null,
    terminalAuthAvailable: true,
    attachmentSources: 'embedded',
    hostFileAccess: false,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    resolveLoginShellPath: async () => null,
    registry: new AcpRegistry({
      localDir,
      log,
      ttlMs: 0,
      fetchImpl: async () => Response.json({ agents: [agent()] }),
    }),
    log,
  });
  await manager.init();
  const open = async (prompt?: string) => {
    const { threadId } = await manager.createThread({
      agent: { source: 'registry', id: 'claude-acp' },
      prompt,
    });
    const events: ThreadEvent[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    const failure = async (attempt = 1) => {
      const errors = () =>
        events.filter(
          (event): event is Extract<ThreadEvent, { kind: 'status' }> =>
            event.kind === 'status' && event.status === 'error',
        );
      await expect.poll(() => errors().length, { timeout: 15_000 }).toBeGreaterThanOrEqual(attempt);
      return errors()[attempt - 1];
    };
    return { threadId, failure, events };
  };
  const installed = () => {
    const path = join(records, 'npx-last-installed.json');
    return existsSync(path) ? Object.values(JSON.parse(readFileSync(path, 'utf8'))) : [];
  };
  const requests = (): SessionRequest[] =>
    readFileSync(requestsFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    manager,
    open,
    records,
    installed,
    requests,
    older,
    current,
    pairedEntry: cacheEntry(home, [`${adapter}@${current}`, `${native}@${sdkPin}`]),
    damagePair: async () => {
      const specs = [`${adapter}@${current}`, `${native}@${sdkPin}`];
      const installed = await runNative('npx', [
        '--yes',
        ...specs.map((spec) => `--package=${spec}`),
        '--call=exit 0',
      ]);
      expect(installed.code, installed.stderr).toBe(0);
      const dir = cacheEntry(home, specs);
      const original = join(dir, 'original-manifest');
      renameSync(join(dir, 'package.json'), original);
      return original;
    },
    setPin: (pin: string) => {
      version = pin;
    },
    omit: (value: boolean) => writeFileSync(join(home, '.npmrc'), value ? 'omit=optional\n' : ''),
    managed: () => {
      const path = join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
      env.CLAUDE_CODE_EXECUTABLE = path;
      return path;
    },
    holdSessions: () => {
      writeFileSync(env.FIXTURE_SESSION_GATE, '');
      return () => unlinkSync(env.FIXTURE_SESSION_GATE);
    },
    requireSignIn: (at: 'session/new' | 'session/prompt') => {
      env.FIXTURE_AUTH_AT = at;
    },
    failAgent: (message: string) => {
      env.FIXTURE_AGENT_ERROR = message;
    },
    confirmed,
    pairedInstalls: () => readFileSync(installs, 'utf8').split('\n').filter(Boolean).length,
    settled: async (id: string) => {
      await expect
        .poll(
          () => {
            const status = manager.getInfo(id)?.status;
            if (status !== 'error') return status;
            const finished = info.mock.calls.some(
              ([fields, message]) =>
                message === '[acp-threads] agent open timeline' &&
                expect.objectContaining({ threadId: id, status }).asymmetricMatch(fields),
            );
            return finished ? status : 'stopping';
          },
          { timeout: 15_000 },
        )
        .toMatch(/^(ready|error|running)$/);
      return manager.getInfo(id)?.status;
    },
    cleanup: async () => {
      try {
        await manager.destroy();
        await agentUpdatesSettled();
        await confirmed();
      } finally {
        info.mockRestore();
        resolver.mockRestore();
      }
    },
  };
}

export async function withWindowsClaudeCache(
  run: (
    f: Awaited<ReturnType<typeof createFixture>>,
    registry: AcquisitionRegistryControl,
  ) => Promise<void>,
) {
  await withLocalAcquisitionRegistry(
    async (home, registry) => {
      const fixture = await createFixture(home);
      try {
        await run(fixture, registry);
      } finally {
        await fixture.cleanup();
      }
    },
    { extraPackages: packages },
  );
}
