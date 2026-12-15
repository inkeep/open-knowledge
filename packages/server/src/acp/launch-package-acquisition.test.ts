import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  executableFacts,
  findExecutable,
} from '../../../../test-support/capabilities.test-helper.ts';
import { getLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import {
  ARGV_PROBE_PACKAGE,
  ARGV_PROBE_VERSION,
  acquisitionFailureContract,
  CLAUDE_CLI_FIXTURE_FAIL_ENV,
  CLAUDE_CLI_FIXTURE_GATE_ENV,
  CLAUDE_CLI_FIXTURE_LOG_ENV,
  CLAUDE_CLI_FIXTURE_PACKAGE,
  withLocalAcquisitionRegistry,
} from './acquisition-contract.test-helper.ts';
import { AgentInstallStore, agentUpdatesSettled } from './install-store.ts';
import {
  AgentLaunchError,
  agentSpawnPath,
  claudeCliWarmUpsSettled,
  NPM_PACKAGE_INSTALL_CEILING_MS,
  NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS,
  NPM_PACKAGE_INSTALL_STALL_MS,
  npxInstallRefused,
  type RegistryLaunchOptions,
  type ResolvedLaunch,
  resetAcquisitionCache,
  resolveRegistryLaunch,
  rewriteLaunchToManagedRuntime,
  spawnAcpAgent,
} from './launch.ts';
import type { ManagedRuntime } from './managed-runtime.ts';
import { npmOutputs } from './npm-json.test-helper.ts';
import { entryOutcome, npxEntries } from './npx-cache-entry.test-helper.ts';
import {
  captureChild,
  INSTALL_OBSERVED_MESSAGE,
  INSTALL_STOPPING_MESSAGE,
  INSTALL_UNOBSERVABLE_MESSAGE,
  InstallProgressLog,
  installNodeFixture,
  npmCli,
  npmNative,
  npmPackedVersion,
  registryPackage,
  withAcquisitionHome,
  writeExecutable,
} from './package-acquisition.test-helper.ts';

const recordReads = vi.hoisted(() => ({ afterNext: new Map<string, () => void>() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = actual.readFile as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    readFile: async (...args: unknown[]) => {
      try {
        return await readFile(...args);
      } finally {
        const path = String(args[0]);
        const after = recordReads.afterNext.get(path);
        if (after !== undefined) {
          recordReads.afterNext.delete(path);
          after();
        }
      }
    },
  };
});

const log = getLogger('package-acquisition-test');

acquisitionFailureContract(withLocalAcquisitionRegistry, {
  uvxOnAgentSpawnPath: findExecutable('uvx', agentSpawnPath(), executableFacts),
});

describe('npx launches that OK installs before they start', () => {
  const spec = `${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`;
  const resolveInstalled = async (reacquire = false, onAcquiring?: () => void) => {
    const launch = await resolveRegistryLaunch(
      registryPackage(spec),
      null,
      log,
      undefined,
      async (prepared) => prepared,
      { install: true, reacquire, onAcquiring },
    );
    if (launch?.kind !== 'npx') throw new Error(`expected an npx launch, got ${launch?.kind}`);
    return launch;
  };

  test('the launch refuses to install and runs the copy its install step put in the npx cache', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const launch = await resolveInstalled();
      expect(launch.args).toEqual(['--yes=false', '--loglevel=error', spec, '--version']);
      const installed = npxEntries(home);
      expect(installed).toHaveLength(1);
      const entry = String(installed[0]);
      expect(entryOutcome(entry, ARGV_PROBE_PACKAGE).state).toBe('complete');
      const run = await captureChild(spawnAcpAgent(launch));
      expect(run.code, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        args: ['--version'],
        script: join(entry, 'node_modules', ARGV_PROBE_PACKAGE, 'bin.js'),
      });
      expect(npxEntries(home)).toEqual([entry]);
    });
  }, 90_000);

  test('after a restart, an installed exact pin launches without probing npm or reporting an install', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const launch = await resolveInstalled();
      const entries = npxEntries(home);
      resetAcquisitionCache();
      let acquiring = 0;
      expect(
        await resolveInstalled(false, () => {
          acquiring += 1;
        }),
      ).toEqual(launch);
      expect(acquiring).toBe(0);
      expect(npxEntries(home)).toEqual(entries);
      const run = await captureChild(spawnAcpAgent(launch));
      expect(run.code, run.stderr).toBe(0);
    });
  }, 90_000);

  test('a release-date fallback is installed but not recorded, so the next launch re-derives it', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      writeFileSync(join(home, '.npmrc'), 'before=2018-05-01\n');
      const resolve = async () => {
        const resolutions: string[] = [];
        const launch = await resolveRegistryLaunch(
          registryPackage('is-number@7.0.0'),
          null,
          log,
          undefined,
          async (prepared) => prepared,
          {
            install: true,
            onResolved: ({ acquired, source }) => resolutions.push(`${acquired} ${source}`),
          },
        );
        if (launch?.kind !== 'npx') throw new Error(`expected an npx launch, got ${launch?.kind}`);
        return { args: launch.args, resolutions };
      };
      const first = await resolve();
      expect(first.args).toContain('is-number@6.0.0');
      resetAcquisitionCache();
      const second = await resolve();
      expect(second.args).toContain('is-number@6.0.0');
      expect(second.resolutions).not.toContain('is-number@7.0.0 memo');
    });
  }, 90_000);

  test('a launch whose npx cache was wiped is refused before npm installs anything, and runs once reinstalled', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const launch = await resolveInstalled();
      const installed = npxEntries(home);
      expect(installed).toHaveLength(1);
      const entry = String(installed[0]);
      expect(entryOutcome(entry, ARGV_PROBE_PACKAGE).state).toBe('complete');
      rmSync(join(home, 'npm-cache', '_npx'), { recursive: true, force: true });
      rmSync(join(home, 'npm-cache', '_cacache'), { recursive: true, force: true });
      const refused = await captureChild(spawnAcpAgent(launch));
      expect(refused.code, refused.stdout).toBe(1);
      expect(npxInstallRefused(refused.stderr), refused.stderr).toBe(true);
      expect(npxEntries(home)).toEqual([entry]);
      expect(readdirSync(entry)).toEqual([]);
      expect(await resolveInstalled(true)).toEqual(launch);
      expect(entryOutcome(entry, ARGV_PROBE_PACKAGE).state).toBe('complete');
      const run = await captureChild(spawnAcpAgent(launch));
      expect(run.code, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        args: ['--version'],
        script: join(entry, 'node_modules', ARGV_PROBE_PACKAGE, 'bin.js'),
      });
    });
  }, 90_000);

  test.each([
    {
      silencedBy: 'loglevel=silent in the user .npmrc',
      silence: (home: string) => writeFileSync(join(home, '.npmrc'), 'loglevel=silent\n'),
    },
    {
      silencedBy: 'npm_config_loglevel=silent in the environment',
      silence: () => {
        process.env.npm_config_loglevel = 'silent';
      },
    },
  ])(
    'a launch whose npx cache was wiped still reports the refusal when $silencedBy',
    async ({ silence }) => {
      await withLocalAcquisitionRegistry(async (home) => {
        silence(home);
        const launch = await resolveInstalled();
        expect(npxEntries(home)).toHaveLength(1);
        rmSync(join(home, 'npm-cache', '_npx'), { recursive: true, force: true });
        rmSync(join(home, 'npm-cache', '_cacache'), { recursive: true, force: true });
        const refused = await captureChild(spawnAcpAgent(launch));
        expect(refused.code, refused.stdout).toBe(1);
        expect(npxInstallRefused(refused.stderr), refused.stderr).toBe(true);
      });
    },
    90_000,
  );
});

describe('a launch resolved only from an installed copy', () => {
  test('resolves nothing and installs nothing for a pinned npx agent that was never installed', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const launch = await resolveRegistryLaunch(
        registryPackage(`${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`),
        null,
        log,
        undefined,
        async (prepared) => prepared,
        { install: true, installedOnly: true },
      );

      expect(launch).toBeNull();
      expect(npxEntries(home)).toEqual([]);
    });
  });

  test('resolves an unpinned npx agent and a uvx agent to nothing without checking their launch', async () => {
    const prepare = vi.fn(async (prepared: ResolvedLaunch) => prepared);
    const installedOnly = { install: true, installedOnly: true };

    expect(
      await resolveRegistryLaunch(
        registryPackage(ARGV_PROBE_PACKAGE),
        null,
        log,
        undefined,
        prepare,
        installedOnly,
      ),
    ).toBeNull();
    expect(
      await resolveRegistryLaunch(
        registryPackage('ruff==0.16.7', 'uvx'),
        null,
        log,
        undefined,
        prepare,
        installedOnly,
      ),
    ).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('the install store', () => {
  test('learns that a pinned npx agent that was never installed is missing, and current once it installs', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const agent = registryPackage(`${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`);
      const installs = new AgentInstallStore({ dir: join(home, 'agent-launch-cache') });
      const resolveWith = (acquisition: RegistryLaunchOptions) =>
        resolveRegistryLaunch(agent, null, log, installs.dir, async (prepared) => prepared, {
          install: true,
          installs,
          ...acquisition,
        });

      expect(await resolveWith({ installedOnly: true })).toBeNull();
      expect(installs.known(agent)).toEqual({ state: 'missing' });

      await resolveWith({});
      resetAcquisitionCache();
      const fresh = new AgentInstallStore({ dir: installs.dir });
      expect(
        await resolveRegistryLaunch(agent, null, log, fresh.dir, async (prepared) => prepared, {
          install: true,
          installedOnly: true,
          installs: fresh,
        }),
      ).toMatchObject({ kind: 'npx' });
      expect(fresh.known(agent)).toEqual({ state: 'current' });
    });
  });
});

async function expectStartWithoutNpmProbe(
  resolve: (observe: RegistryLaunchOptions) => Promise<ResolvedLaunch | null>,
  spec: string,
): Promise<void> {
  let acquiring = 0;
  const resolvedFrom: string[] = [];

  const launch = await resolve({
    onAcquiring: () => {
      acquiring += 1;
    },
    onResolved: ({ acquired, source }) => resolvedFrom.push(`${acquired} ${source}`),
  });

  expect(resolvedFrom).toEqual([`${spec} memo`]);
  expect(acquiring).toBe(0);
  expect(launch).toMatchObject({ kind: 'npx' });
}

describe('an agent installed by a server that npm started', () => {
  const spec = `${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`;

  test('starts without probing npm after npm, Node or the folder it ran from changes', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const ranBy = (npmVersion: string, nodeVersion: string, folder: string) => {
        Object.assign(process.env, {
          npm_config_npm_version: npmVersion,
          npm_config_user_agent: `npm/${npmVersion} node/${nodeVersion} darwin arm64`,
          npm_config_local_prefix: join(home, folder),
          npm_config_node_gyp: join(home, nodeVersion, 'node-gyp'),
        });
      };
      const resolveFor = (observe: RegistryLaunchOptions = {}) =>
        resolveRegistryLaunch(
          registryPackage(spec),
          null,
          log,
          join(home, 'agent-launch-cache'),
          async (prepared) => prepared,
          { install: true, ...observe },
        );
      ranBy('11.19.0', 'v24.22.1', 'first');
      await resolveFor();
      resetAcquisitionCache();
      ranBy('11.20.0', 'v24.22.3', 'second');

      await expectStartWithoutNpmProbe(resolveFor, spec);
    });
  }, 90_000);

  test('starts without probing npm from an install record an earlier release keyed with every npm setting', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const records = join(home, 'agent-launch-cache');
      Object.assign(process.env, {
        npm_config_user_agent: 'npm/11.19.0 node/v24.22.1 darwin arm64',
        npm_config_local_prefix: join(home, 'start-folder'),
      });
      let installedThrough: ResolvedLaunch | undefined;
      const resolveFor = (observe: RegistryLaunchOptions = {}) =>
        resolveRegistryLaunch(
          registryPackage(spec),
          null,
          log,
          records,
          async (prepared) => {
            installedThrough = prepared;
            return prepared;
          },
          { install: true, ...observe },
        );
      await resolveFor();
      if (installedThrough === undefined) throw new Error('the install launch was never prepared');
      const everyNpmSetting = Object.entries(installedThrough.env)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .filter(([key]) => key.toLowerCase().startsWith('npm_config_'));
      const earlierKey = createHash('sha256')
        .update(JSON.stringify([installedThrough.cmd, everyNpmSetting, spec]))
        .digest('hex');
      writeFileSync(join(records, 'npx-installed.json'), JSON.stringify([earlierKey]));
      writeFileSync(join(records, 'npx-last-installed.json'), JSON.stringify({}));
      resetAcquisitionCache();

      await expectStartWithoutNpmProbe(resolveFor, spec);
    });
  }, 90_000);
});

describe('last-installed versions recorded at the same time', () => {
  test('both keep the release they installed, so a newer catalog release of either starts on it', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const cacheDir = join(home, 'agent-launch-cache');
      const argvProbe = `${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`;
      const resolve = (
        spec: string,
        onResolved?: (resolution: { acquired: string; source: string }) => void,
        onLaunchingInstalledVersion?: (version: string) => void,
      ) =>
        resolveRegistryLaunch(
          registryPackage(spec),
          null,
          log,
          cacheDir,
          async (prepared) => prepared,
          { install: true, onResolved, onLaunchingInstalledVersion },
        );
      await resolve(argvProbe);
      await resolve('is-number@7.0.0');
      rmSync(join(cacheDir, 'npx-last-installed.json'));
      resetAcquisitionCache();

      const resolvedFrom: string[] = [];
      await Promise.all(
        [argvProbe, 'is-number@7.0.0'].map((spec) =>
          resolve(spec, ({ acquired, source }) => resolvedFrom.push(`${acquired} ${source}`)),
        ),
      );
      expect([...resolvedFrom].sort()).toEqual(['is-number@7.0.0 memo', `${argvProbe} memo`]);

      resetAcquisitionCache();
      const startedOn: string[] = [];
      await resolve(`${ARGV_PROBE_PACKAGE}@1.0.1`, undefined, (version) =>
        startedOn.push(`${ARGV_PROBE_PACKAGE}@${version}`),
      );
      await resolve('is-number@7.0.1', undefined, (version) =>
        startedOn.push(`is-number@${version}`),
      );

      expect(startedOn).toEqual([argvProbe, 'is-number@7.0.0']);
    });
  }, 90_000);

  test('starts without probing npm on a release another server records while the chat reads the install records', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const cacheDir = join(home, 'agent-launch-cache');
      const installedRecord = join(cacheDir, 'npx-installed.json');
      const lastInstalledRecord = join(cacheDir, 'npx-last-installed.json');
      const argvProbe = `${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`;
      const resolve = (
        observe: {
          onAcquiring?: () => void;
          onResolved?: (resolution: { acquired: string; source: string }) => void;
        } = {},
      ) =>
        resolveRegistryLaunch(
          registryPackage(argvProbe),
          null,
          log,
          cacheDir,
          async (prepared) => prepared,
          { install: true, ...observe },
        );
      await resolve();
      const otherServerRecords = {
        installed: readFileSync(installedRecord, 'utf8'),
        lastInstalled: readFileSync(lastInstalledRecord, 'utf8'),
      };
      rmSync(installedRecord);
      rmSync(lastInstalledRecord);
      resetAcquisitionCache();

      let otherServerRecorded = false;
      onTestFinished(() => recordReads.afterNext.clear());
      recordReads.afterNext.set(installedRecord, () => {
        writeFileSync(installedRecord, otherServerRecords.installed);
        writeFileSync(lastInstalledRecord, otherServerRecords.lastInstalled);
        otherServerRecorded = true;
      });
      let acquiring = 0;
      const resolvedFrom: string[] = [];
      const launch = await resolve({
        onAcquiring: () => {
          acquiring += 1;
        },
        onResolved: ({ acquired, source }) => resolvedFrom.push(`${acquired} ${source}`),
      });

      expect(otherServerRecorded).toBe(true);
      expect(resolvedFrom).toEqual([`${argvProbe} memo`]);
      expect(acquiring).toBe(0);
      expect(launch?.kind).toBe('npx');
    });
  }, 90_000);
});

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an install record that cannot be read',
  () => {
    test('keeps the other agents in it when a new install is recorded', async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const records = join(home, 'agent-launch-cache');
        mkdirSync(records, { recursive: true });
        const installed = join(records, 'npx-installed.json');
        const otherAgents = JSON.stringify(['other-agent-a', 'other-agent-b']);
        writeFileSync(installed, otherAgents);
        chmodSync(installed, 0o000);
        try {
          const launch = await resolveRegistryLaunch(
            registryPackage(`${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`),
            null,
            log,
            records,
            async (prepared) => prepared,
            { install: true },
          );
          expect(launch?.kind).toBe('npx');
        } finally {
          chmodSync(installed, 0o600);
        }

        expect(readFileSync(installed, 'utf8')).toBe(otherAgents);
      });
    }, 90_000);

    test('keeps the other agents in the last-installed record when a new install is recorded', async () => {
      await withLocalAcquisitionRegistry(async (home) => {
        const records = join(home, 'agent-launch-cache');
        mkdirSync(records, { recursive: true });
        const lastInstalled = join(records, 'npx-last-installed.json');
        const otherAgents = JSON.stringify({ 'other-agent-a': '1.0.0', 'other-agent-b': '2.3.4' });
        writeFileSync(lastInstalled, otherAgents);
        chmodSync(lastInstalled, 0o000);
        try {
          const launch = await resolveRegistryLaunch(
            registryPackage(`${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`),
            null,
            log,
            records,
            async (prepared) => prepared,
            { install: true },
          );
          expect(launch?.kind).toBe('npx');
        } finally {
          chmodSync(lastInstalled, 0o600);
        }

        expect(readFileSync(lastInstalled, 'utf8')).toBe(otherAgents);
      });
    }, 90_000);
  },
);

describe('an agent installed through the managed Node', () => {
  const spec = `${ARGV_PROBE_PACKAGE}@${ARGV_PROBE_VERSION}`;
  const managedNode = (
    home: string,
    version: string,
  ): Extract<ManagedRuntime, { kind: 'node' }> => {
    const binDir = join(home, 'runtimes', 'node', version, 'bin');
    mkdirSync(binDir, { recursive: true });
    installNodeFixture(binDir);
    for (const name of ['npm', 'npx'] as const) {
      writeExecutable(
        join(binDir, name),
        `const r=require('node:child_process').spawnSync(${JSON.stringify(process.execPath)},[${JSON.stringify(npmCli(name))},...process.argv.slice(2)],{stdio:'inherit',env:process.env});process.exit(r.status ?? 1);`,
      );
    }
    return {
      kind: 'node',
      binDir,
      npxBin: join(binDir, process.platform === 'win32' ? 'npx.cmd' : 'npx'),
      cacheDir: join(home, 'runtimes', 'cache', 'node'),
    };
  };
  const throughManagedNode = (runtime: ManagedRuntime) => async (prepared: ResolvedLaunch) =>
    rewriteLaunchToManagedRuntime(prepared, runtime);
  const resolveThrough = (
    home: string,
    prepare: (prepared: ResolvedLaunch) => Promise<ResolvedLaunch>,
    packageSpec: string,
    observe: {
      onAcquiring?: () => void;
      onResolved?: (resolution: { acquired: string; source: string }) => void;
      onLaunchingInstalledVersion?: (version: string) => void;
    } = {},
  ) =>
    resolveRegistryLaunch(
      registryPackage(packageSpec),
      null,
      log,
      join(home, 'agent-launch-cache'),
      prepare,
      { install: true, ...observe },
    );
  const EARLIER_INSTALLERS = ['the npx path', 'the managed Node marker'] as const;
  const installWithEarlierReleaseRecords = async (
    home: string,
    runtime: ManagedRuntime,
    recordedInstaller: (typeof EARLIER_INSTALLERS)[number] = 'the npx path',
  ) => {
    let installedThrough: ResolvedLaunch | undefined;
    await resolveThrough(
      home,
      async (prepared) => {
        installedThrough = rewriteLaunchToManagedRuntime(prepared, runtime);
        return installedThrough;
      },
      spec,
    );
    if (installedThrough === undefined) throw new Error('the install launch was never prepared');
    const npmConfig = Object.entries(installedThrough.env)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .filter(([key]) => key.toLowerCase().startsWith('npm_config_'));
    const sha256 = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const installer =
      recordedInstaller === 'the npx path' ? installedThrough.cmd : { managed: 'node' };
    const records = join(home, 'agent-launch-cache');
    const recordedPackageKeys = Object.keys(
      JSON.parse(readFileSync(join(records, 'npx-last-installed.json'), 'utf8')),
    );
    const [managedPackageKey] = recordedPackageKeys;
    if (managedPackageKey === undefined || recordedPackageKeys.length !== 1)
      throw new Error(`expected one last-installed entry, found ${recordedPackageKeys.length}`);
    writeFileSync(
      join(records, 'npx-installed.json'),
      JSON.stringify([sha256([installer, npmConfig, spec])]),
    );
    writeFileSync(
      join(records, 'npx-last-installed.json'),
      JSON.stringify({
        [sha256(['last-installed', installer, npmConfig, ARGV_PROBE_PACKAGE])]: ARGV_PROBE_VERSION,
      }),
    );
    resetAcquisitionCache();
    return managedPackageKey;
  };

  test('starts without probing npm or reporting an install after the managed Node moves to a new release', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      await resolveThrough(home, throughManagedNode(managedNode(home, 'v24.22.1')), spec);
      resetAcquisitionCache();

      const updated = managedNode(home, 'v24.22.3');
      let acquiring = 0;
      const resolvedFrom: string[] = [];
      const launch = await resolveThrough(home, throughManagedNode(updated), spec, {
        onAcquiring: () => {
          acquiring += 1;
        },
        onResolved: ({ acquired, source }) => resolvedFrom.push(`${acquired} ${source}`),
      });

      expect(resolvedFrom).toEqual([`${spec} memo`]);
      expect(acquiring).toBe(0);
      if (launch?.kind !== 'npx') throw new Error(`expected an npx launch, got ${launch?.kind}`);
      expect(launch.cmd).toBe(updated.npxBin);
      const run = await captureChild(spawnAcpAgent(launch));
      expect(run.code, run.stderr).toBe(0);
    });
  }, 90_000);

  test('starts a newer catalog release on the installed one after the managed Node moves to a new release', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      await resolveThrough(home, throughManagedNode(managedNode(home, 'v24.22.1')), spec);
      resetAcquisitionCache();

      const startedOn: string[] = [];
      const launch = await resolveThrough(
        home,
        throughManagedNode(managedNode(home, 'v24.22.3')),
        `${ARGV_PROBE_PACKAGE}@1.0.1`,
        { onLaunchingInstalledVersion: (version) => startedOn.push(version) },
      );
      await agentUpdatesSettled();

      expect(startedOn).toEqual([ARGV_PROBE_VERSION]);
      if (launch?.kind !== 'npx') throw new Error(`expected an npx launch, got ${launch?.kind}`);
      expect(launch.args).toContain(spec);
      const run = await captureChild(spawnAcpAgent(launch));
      expect(run.code, run.stderr).toBe(0);
    });
  }, 90_000);

  test.each(EARLIER_INSTALLERS)(
    'starts without probing npm from records an earlier release wrote under %s, and again after the next Node update',
    async (recordedInstaller) => {
      await withLocalAcquisitionRegistry(async (home) => {
        const current = managedNode(home, 'v24.22.3');
        await installWithEarlierReleaseRecords(home, current, recordedInstaller);

        for (const runtime of [current, managedNode(home, 'v24.22.4')]) {
          let acquiring = 0;
          const resolvedFrom: string[] = [];
          const launch = await resolveThrough(home, throughManagedNode(runtime), spec, {
            onAcquiring: () => {
              acquiring += 1;
            },
            onResolved: ({ acquired, source }) => resolvedFrom.push(`${acquired} ${source}`),
          });

          expect(resolvedFrom).toEqual([`${spec} memo`]);
          expect(acquiring).toBe(0);
          if (launch?.kind !== 'npx')
            throw new Error(`expected an npx launch, got ${launch?.kind}`);
          const run = await captureChild(spawnAcpAgent(launch));
          expect(run.code, run.stderr).toBe(0);
          resetAcquisitionCache();
        }
      });
    },
    90_000,
  );

  test.each(EARLIER_INSTALLERS)(
    'starts a newer catalog release on the release an earlier release recorded under %s, and again after the next Node update',
    async (recordedInstaller) => {
      await withLocalAcquisitionRegistry(async (home) => {
        const current = managedNode(home, 'v24.22.3');
        await installWithEarlierReleaseRecords(home, current, recordedInstaller);

        for (const runtime of [current, managedNode(home, 'v24.22.4')]) {
          const startedOn: string[] = [];
          const launch = await resolveThrough(
            home,
            throughManagedNode(runtime),
            `${ARGV_PROBE_PACKAGE}@1.0.1`,
            { onLaunchingInstalledVersion: (version) => startedOn.push(version) },
          );
          await agentUpdatesSettled();

          expect(startedOn).toEqual([ARGV_PROBE_VERSION]);
          if (launch?.kind !== 'npx')
            throw new Error(`expected an npx launch, got ${launch?.kind}`);
          expect(launch.args).toContain(spec);
          const run = await captureChild(spawnAcpAgent(launch));
          expect(run.code, run.stderr).toBe(0);
          resetAcquisitionCache();
        }
      });
    },
    90_000,
  );

  test('starts on a newer release another server records while the earlier release record is carried over, and keeps it recorded', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const current = managedNode(home, 'v24.22.3');
      const managedPackageKey = await installWithEarlierReleaseRecords(home, current);
      const lastInstalledRecord = join(home, 'agent-launch-cache', 'npx-last-installed.json');
      const otherServerRelease = '1.0.1';
      let otherServerRecorded = false;
      onTestFinished(() => recordReads.afterNext.clear());
      recordReads.afterNext.set(lastInstalledRecord, () => {
        writeFileSync(
          lastInstalledRecord,
          JSON.stringify({
            ...JSON.parse(readFileSync(lastInstalledRecord, 'utf8')),
            [managedPackageKey]: otherServerRelease,
          }),
        );
        otherServerRecorded = true;
      });
      const launchNewerCatalogRelease = async () => {
        const startedOn: string[] = [];
        const launch = await resolveThrough(
          home,
          throughManagedNode(current),
          `${ARGV_PROBE_PACKAGE}@1.0.2`,
          { onLaunchingInstalledVersion: (version) => startedOn.push(version) },
        );
        await agentUpdatesSettled();
        resetAcquisitionCache();
        if (launch === null) throw new Error('expected a launch');
        return { startedOn, args: launch.args };
      };

      const whileRecorded = await launchNewerCatalogRelease();
      expect(otherServerRecorded).toBe(true);
      const afterRestart = await launchNewerCatalogRelease();

      const otherServerSpec = `${ARGV_PROBE_PACKAGE}@${otherServerRelease}`;
      expect(whileRecorded.startedOn).toEqual([otherServerRelease]);
      expect(whileRecorded.args).toContain(otherServerSpec);
      expect(afterRestart.startedOn).toEqual([otherServerRelease]);
      expect(afterRestart.args).toContain(otherServerSpec);
    });
  }, 90_000);
});

describe.skipIf(process.platform === 'win32')('an agent update that bundles the Claude CLI', () => {
  type CliRun = { args: string[]; configDir: string | null; configDirExists: boolean };
  const runsOf = (runLog: string): CliRun[] =>
    existsSync(runLog)
      ? readFileSync(runLog, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as CliRun)
      : [];
  type Observers = {
    onResolved?: (resolution: { acquired: string; source: string }) => void;
    onLaunchingInstalledVersion?: (version: string) => void;
  };
  const opener =
    (env: Record<string, string>) =>
    (version: string, observers: Observers = {}) =>
      resolveRegistryLaunch(
        { ...registryPackage(`${CLAUDE_CLI_FIXTURE_PACKAGE}@${version}`, 'npx', env), version },
        null,
        log,
        undefined,
        async (prepared) => prepared,
        { install: true, ...observers },
      );
  const releasingCli = async (gate: string, body: () => Promise<void>) => {
    try {
      await body();
    } finally {
      writeFileSync(gate, '');
      await claudeCliWarmUpsSettled();
    }
  };
  const resolvedFrom = async (open: ReturnType<typeof opener>, version: string) => {
    const sources: string[] = [];
    await open(version, {
      onResolved: ({ acquired, source }) => sources.push(`${acquired} ${source}`),
    });
    return sources;
  };

  test('runs the CLI of a first install once without holding the chat start', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const runLog = join(home, 'claude-cli-runs.jsonl');
      const gate = join(home, 'claude-cli-gate');
      await releasingCli(gate, async () => {
        const open = opener({
          [CLAUDE_CLI_FIXTURE_LOG_ENV]: runLog,
          [CLAUDE_CLI_FIXTURE_GATE_ENV]: gate,
        });

        expect(await open('1.0.0')).toMatchObject({ kind: 'npx' });
        await expect.poll(() => runsOf(runLog).length, { timeout: 60_000 }).toBe(1);
        const [run] = runsOf(runLog);
        expect(run).toMatchObject({ args: ['--version'], configDirExists: true });
        expect(existsSync(String(run?.configDir))).toBe(true);

        writeFileSync(gate, '');
        await expect
          .poll(() => existsSync(String(run?.configDir)), { timeout: 60_000 })
          .toBe(false);
        expect(runsOf(runLog)).toHaveLength(1);
      });
    });
  }, 120_000);

  test('runs the new release CLI once with --version in its own config folder before chats move to that release', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const runLog = join(home, 'claude-cli-runs.jsonl');
      const gate = join(home, 'claude-cli-gate');
      const open = opener({
        [CLAUDE_CLI_FIXTURE_LOG_ENV]: runLog,
        [CLAUDE_CLI_FIXTURE_GATE_ENV]: gate,
      });

      await releasingCli(gate, async () => {
        await open('1.0.0');
        await expect.poll(() => runsOf(runLog).length, { timeout: 60_000 }).toBe(1);
        expect(await open('1.1.0')).toMatchObject({ kind: 'npx' });
        await expect.poll(() => runsOf(runLog).length, { timeout: 60_000 }).toBe(2);
        const [, run] = runsOf(runLog);
        expect(run).toMatchObject({ args: ['--version'], configDirExists: true });
        const startedOn: string[] = [];
        await open('1.1.0', { onLaunchingInstalledVersion: (version) => startedOn.push(version) });
        expect(startedOn).toEqual(['1.0.0']);

        writeFileSync(gate, '');
        await agentUpdatesSettled();
        expect(runsOf(runLog)).toHaveLength(2);
        expect(existsSync(String(run?.configDir))).toBe(false);
        expect(await resolvedFrom(open, '1.1.0')).toEqual([
          `${CLAUDE_CLI_FIXTURE_PACKAGE}@1.1.0 memo`,
        ]);
      });
    });
  }, 120_000);

  test('removes the CLI config folder when that run fails, and chats still move to the new release', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const runLog = join(home, 'claude-cli-runs.jsonl');
      const open = opener({
        [CLAUDE_CLI_FIXTURE_LOG_ENV]: runLog,
        [CLAUDE_CLI_FIXTURE_FAIL_ENV]: '1',
      });

      await open('1.0.0');
      await expect.poll(() => runsOf(runLog).length, { timeout: 60_000 }).toBe(1);
      await open('1.1.0');
      await agentUpdatesSettled();

      const [, run] = runsOf(runLog);
      expect(run?.configDirExists).toBe(true);
      expect(existsSync(String(run?.configDir))).toBe(false);
      expect(await resolvedFrom(open, '1.1.0')).toEqual([
        `${CLAUDE_CLI_FIXTURE_PACKAGE}@1.1.0 memo`,
      ]);
    });
  }, 120_000);

  test('runs no CLI when the release-date policy keeps the update on the release chats already start on', async () => {
    await withLocalAcquisitionRegistry(async (home) => {
      const runLog = join(home, 'claude-cli-runs.jsonl');
      const info = vi.spyOn(log, 'info');
      onTestFinished(() => info.mockRestore());
      const open = opener({ [CLAUDE_CLI_FIXTURE_LOG_ENV]: runLog });
      writeFileSync(join(home, '.npmrc'), 'before=2018-02-15\n');

      await open('1.0.0');
      await expect.poll(() => runsOf(runLog).length, { timeout: 60_000 }).toBe(1);
      await open('1.1.0');
      await agentUpdatesSettled();
      expect(info.mock.calls.map(([, message]) => message)).toContain(
        '[acp-launch] agent update held back by the release-date policy; chats start on the newest allowed release',
      );
      expect(runsOf(runLog)).toHaveLength(1);

      writeFileSync(join(home, '.npmrc'), '');
      resetAcquisitionCache();
      await open('1.1.0');
      await agentUpdatesSettled();
      expect(runsOf(runLog)).toHaveLength(2);
    });
  }, 120_000);
});

describe('hermetic package acquisition and native dispatch', () => {
  test('the fixture latest tag is independent of release insertion order', async () => {
    await withLocalAcquisitionRegistry(async () => {
      const result = await npmNative([
        'pack',
        'is-number',
        '--dry-run',
        '--ignore-scripts',
        '--json',
      ]);
      expect(result.code, result.stderr).toBe(0);
      expect(npmPackedVersion(result.stdout)).toBe('7.0.0');
    });
  });

  test('closed custom registry preserves transport failure without a cooldown diagnosis', async () => {
    await withAcquisitionHome(async () => {
      const endpoint = createServer();
      endpoint.listen(0, '127.0.0.1');
      await once(endpoint, 'listening');
      const address = endpoint.address();
      if (address === null || typeof address === 'string') throw new Error('missing port');
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
      process.env.npm_config_registry = `http://127.0.0.1:${address.port}/`;
      const result = await resolveRegistryLaunch(
        registryPackage('is-number@7.0.0'),
        null,
        log,
      ).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(AgentLaunchError);
      expect(result).toMatchObject({
        code: 'install-failed',
        message: 'Could not acquire is-number@7.0.0.',
        machineDetail: expect.stringContaining('ECONNREFUSED'),
        installReason: 'download-failed',
      });
      expect(String(result)).not.toMatch(/release-date policy|cooldown/);
    });
  });

  test('a registry that does not have the package names it unavailable', async () => {
    await withAcquisitionHome(async () => {
      const endpoint = createServer((_req, res) => {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"Not found"}');
      });
      endpoint.listen(0, '127.0.0.1');
      await once(endpoint, 'listening');
      const address = endpoint.address();
      if (address === null || typeof address === 'string') throw new Error('missing port');
      process.env.npm_config_registry = `http://127.0.0.1:${address.port}/`;
      try {
        const result = await resolveRegistryLaunch(
          registryPackage('acquisition-fixture@1.0.0'),
          null,
          log,
        ).catch((error: unknown) => error);
        expect(result).toMatchObject({
          code: 'install-failed',
          message: 'Could not acquire acquisition-fixture@1.0.0.',
          machineDetail: expect.stringContaining('E404'),
          installReason: 'package-unavailable',
        });
      } finally {
        endpoint.closeAllConnections();
        await new Promise<void>((resolve) => endpoint.close(() => resolve()));
      }
    });
  });

  test.each(['auth', 'integrity'] as const)(
    'real npm preserves a custom registry %s refusal',
    async (mode) => {
      await withAcquisitionHome(async (home) => {
        const seen: string[] = [];
        const endpoint = createServer((req, res) => {
          seen.push(req.headers.authorization ?? '');
          if (mode === 'auth') {
            res.writeHead(401);
            res.end('{"error":"fixture authentication rejected"}');
            return;
          }
          if (req.url?.endsWith('.tgz')) {
            res.end('corrupted tarball');
            return;
          }
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              name: 'acquisition-fixture',
              'dist-tags': { latest: '1.0.0' },
              versions: {
                '1.0.0': {
                  name: 'acquisition-fixture',
                  version: '1.0.0',
                  dist: {
                    tarball: `http://${req.headers.host}/fixture.tgz`,
                    shasum: '0'.repeat(40),
                  },
                },
              },
              time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
            }),
          );
        });
        endpoint.listen(0, '127.0.0.1');
        await once(endpoint, 'listening');
        const address = endpoint.address();
        if (address === null || typeof address === 'string') throw new Error('missing port');
        process.env.npm_config_registry = `http://127.0.0.1:${address.port}/`;
        writeFileSync(
          join(home, '.npmrc'),
          `//127.0.0.1:${address.port}/:_authToken=fixture-only-token\n`,
        );
        try {
          const control = await npmNative([
            'pack',
            'acquisition-fixture@1.0.0',
            '--dry-run',
            '--ignore-scripts',
            '--json',
          ]);
          const code = mode === 'auth' ? 'E401' : 'EINTEGRITY';
          expect(control.stderr).toContain(code);
          expect(seen).toContain('Bearer fixture-only-token');
          const result = await resolveRegistryLaunch(
            registryPackage('acquisition-fixture@1.0.0'),
            null,
            log,
          ).catch((error: unknown) => error);
          expect(result).toBeInstanceOf(AgentLaunchError);
          expect(result).toMatchObject({
            code: 'install-failed',
            message: 'Could not acquire acquisition-fixture@1.0.0.',
            machineDetail: expect.stringContaining(code),
            installReason: mode === 'auth' ? 'installer-error' : 'checksum-mismatch',
          });
          expect(String(result)).not.toMatch(/release-date policy|cooldown/);
        } finally {
          endpoint.closeAllConnections();
          await new Promise<void>((resolve) => endpoint.close(() => resolve()));
        }
      });
    },
    90_000,
  );

  test.each(npmOutputs)('accepts captured npm $npmVersion package metadata', async ({ pack }) => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(0);');
      writeExecutable(
        join(bin, 'npm'),
        `process.stdout.write(${JSON.stringify(JSON.stringify(pack))});`,
      );
      const launch = await resolveRegistryLaunch(
        registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
        null,
        log,
      );
      expect(launch.args).toEqual(['-y', 'is-number@7.0.0', '--version']);
    });
  });

  test.each([
    { label: 'empty', output: {} },
    {
      label: 'multiple packages',
      output: {
        a: { name: 'is-number', version: '7.0.0' },
        b: { name: 'other', version: '1.0.0' },
      },
    },
    { label: 'wrong name', output: { other: { name: 'other', version: '7.0.0' } } },
    { label: 'above ceiling', output: { 'is-number': { name: 'is-number', version: '8.0.0' } } },
    { label: 'below exact pin', output: { 'is-number': { name: 'is-number', version: '6.0.0' } } },
    {
      label: 'prerelease',
      output: { 'is-number': { name: 'is-number', version: '7.0.0-beta.1' } },
    },
  ])('rejects $label package metadata', async ({ output }) => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(0);');
      writeExecutable(
        join(bin, 'npm'),
        `process.stdout.write(${JSON.stringify(JSON.stringify(output))});`,
      );
      await expect(
        resolveRegistryLaunch(registryPackage('is-number@7.0.0', 'npx', { PATH: bin }), null, log),
      ).rejects.toMatchObject({ code: 'install-failed' });
    });
  });

  test.each(['missing', 'non-executable'] as const)(
    'npx without a usable npm sibling retains the catalog pin: %s',
    async (mode) => {
      await withAcquisitionHome(async (home) => {
        const bin = join(home, 'bin');
        mkdirSync(bin);
        installNodeFixture(bin);
        writeExecutable(join(bin, 'npx'), 'process.exit(0);');
        if (mode === 'non-executable') writeFileSync(join(bin, 'npm'), 'not executable');
        const launch = await resolveRegistryLaunch(
          registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
          null,
          log,
        );
        expect(launch.args).toEqual(['-y', 'is-number@7.0.0', '--version']);
      });
    },
  );

  test.each([
    'ERR_SOCKET_TIMEOUT',
    'EAI_FAIL',
    'ECONNECTIONTIMEOUT',
    'EIDLETIMEOUT',
    'ERESPONSETIMEOUT',
    'ETRANSFERTIMEOUT',
  ])('an npm network failure %s is named a failed download', async (npmCode) => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(0);');
      writeExecutable(
        join(bin, 'npm'),
        `process.stderr.write(${JSON.stringify(`npm error code ${npmCode}\n`)}, () => process.exit(1));`,
      );
      await expect(
        resolveRegistryLaunch(registryPackage('is-number@7.0.0', 'npx', { PATH: bin }), null, log),
      ).rejects.toMatchObject({ code: 'install-failed', installReason: 'download-failed' });
    });
  });

  test.each([
    { name: 'other', version: '7.0.0' },
    { name: 'is-number', version: '8.0.0' },
    { name: 'is-number', version: '6.0.0' },
  ])('names the rejected package $name@$version separately from parsing', async (selected) => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(0);');
      writeExecutable(
        join(bin, 'npm'),
        `process.stdout.write(${JSON.stringify(JSON.stringify([selected]))});`,
      );
      await expect(
        resolveRegistryLaunch(registryPackage('is-number@7.0.0', 'npx', { PATH: bin }), null, log),
      ).rejects.toMatchObject({
        message: `npm returned ${selected.name}@${selected.version} outside the requested constraint is-number@7.0.0.`,
      });
    });
  });

  test('a failed range probe names its constraint and keeps redacted output out of the headline', async () => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(0);');
      const detail =
        'E401 https://alice:fixture-secret@registry.example.test/private-package Authorization: Bearer fixture-token /Users/fixture-user/.npm/_logs/example.log';
      writeExecutable(
        join(bin, 'npm'),
        `
        process.stderr.write(process.argv[3].includes(' - ') ? ${JSON.stringify(detail)} : 'ETARGET No matching version found with a date before 2000-01-01');
        process.exit(1);
      `,
      );
      const result = await resolveRegistryLaunch(
        registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
        null,
        log,
      ).catch((error: unknown) => error);
      expect(result).toMatchObject({
        message: 'Could not acquire is-number@0.0.0 - 7.0.0.',
        machineDetail: expect.stringContaining('E401'),
      });
      expect(result).toBeInstanceOf(AgentLaunchError);
      if (!(result instanceof AgentLaunchError)) throw new Error('expected acquisition failure');
      expect(result.machineDetail).not.toMatch(/fixture-secret|fixture-token|fixture-user/);
      expect(result.message).not.toContain('E401');
    });
  });

  test('an install that fails without output names its exit code in the machine detail', async () => {
    await withAcquisitionHome(async (home) => {
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeExecutable(join(bin, 'npx'), 'process.exit(3);');
      writeExecutable(
        join(bin, 'npm'),
        `process.stdout.write(${JSON.stringify(JSON.stringify([{ name: 'is-number', version: '7.0.0' }]))});`,
      );
      await expect(
        resolveRegistryLaunch(
          registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
          null,
          log,
          undefined,
          async (launch) => launch,
          { install: true },
        ),
      ).rejects.toMatchObject({
        code: 'install-failed',
        message: 'Could not install is-number@7.0.0.',
        machineDetail: 'exit code 3',
      });
    });
  });

  test.skipIf(process.platform === 'win32')(
    'an install reports the output it wrote without leaving an output file in its working directory',
    async () => {
      await withAcquisitionHome(async (home) => {
        const bin = join(home, 'bin');
        mkdirSync(bin);
        installNodeFixture(bin);
        const listing = join(home, 'npx-cwd-listing.json');
        writeExecutable(
          join(bin, 'npx'),
          `const fs = require('node:fs');
          fs.writeFileSync(${JSON.stringify(listing)}, JSON.stringify(fs.readdirSync(process.cwd())));
          process.stderr.write('npm error fixture install output\\n');
          process.exit(1);`,
        );
        writeExecutable(
          join(bin, 'npm'),
          `process.stdout.write(${JSON.stringify(JSON.stringify([{ name: 'is-number', version: '7.0.0' }]))});`,
        );
        await expect(
          resolveRegistryLaunch(
            registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
            null,
            log,
            undefined,
            async (launch) => launch,
            { install: true },
          ),
        ).rejects.toMatchObject({
          code: 'install-failed',
          message: 'Could not install is-number@7.0.0.',
          machineDetail: 'npm error fixture install output',
        });
        expect(JSON.parse(readFileSync(listing, 'utf8'))).toEqual(['package.json']);
        expect(readdirSync(join(openKnowledgeUserHomeDir(home), 'acp-npx-cwd'))).toEqual([
          'package.json',
        ]);
      });
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an install whose working directory refuses its output file fails as an install naming the cause',
    async () => {
      await withAcquisitionHome(async (home) => {
        const bin = join(home, 'bin');
        mkdirSync(bin);
        installNodeFixture(bin);
        writeExecutable(join(bin, 'npx'), 'process.exit(0);');
        writeExecutable(
          join(bin, 'npm'),
          `process.stdout.write(${JSON.stringify(JSON.stringify([{ name: 'is-number', version: '7.0.0' }]))});`,
        );
        const npxCwd = join(openKnowledgeUserHomeDir(home), 'acp-npx-cwd');
        mkdirSync(npxCwd, { recursive: true });
        writeFileSync(join(npxCwd, 'package.json'), '{}\n');
        chmodSync(npxCwd, 0o500);
        try {
          const result = await resolveRegistryLaunch(
            registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
            null,
            log,
            undefined,
            async (launch) => launch,
            { install: true },
          ).catch((error: unknown) => error);
          expect(result).toBeInstanceOf(AgentLaunchError);
          expect(result).toMatchObject({
            code: 'install-failed',
            message: 'Could not install is-number@7.0.0.',
            machineDetail: expect.stringContaining('EACCES'),
          });
        } finally {
          chmodSync(npxCwd, 0o700);
        }
      });
    },
  );

  test.each(['malformed', 'overflow', 'timeout'] as const)(
    'native npm %s output fails acquisition and releases the owned process',
    async (mode) => {
      await withAcquisitionHome(async (home) => {
        const bin = join(home, 'bin');
        mkdirSync(bin);
        installNodeFixture(bin);
        const pidPath = join(home, 'probe.pid');
        const observed = join(home, 'probe.json');
        const HUNG_NPM_SELF_EXIT_MS = 240_000;
        writeExecutable(join(bin, 'npx'), 'process.exit(0);');
        const response =
          mode === 'malformed'
            ? "process.stdout.write('{not-json');"
            : mode === 'overflow'
              ? "process.stdout.write('x'.repeat(32 * 1024 * 1024));"
              : `setTimeout(() => process.exit(0), ${HUNG_NPM_SELF_EXIT_MS});`;
        writeExecutable(
          join(bin, 'npm'),
          `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
        require('node:fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}));
        ${response}`,
        );
        let pid: number | undefined;
        const result = await resolveRegistryLaunch(
          registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
          null,
          log,
        ).catch((error: unknown) => error);
        if (existsSync(pidPath)) pid = Number(readFileSync(pidPath, 'utf8'));
        expect(result).toBeInstanceOf(AgentLaunchError);
        expect(result).toMatchObject({ code: 'install-failed' });
        const probe = JSON.parse(readFileSync(observed, 'utf8'));
        expect(probe.cwd).toBe(join(home, '.openknowledge', 'acp-npx-cwd'));
        expect(probe.args).toContain('--ignore-scripts');
        if (pid === undefined) throw new Error('the npm fixture recorded no pid');
        expect(() => process.kill(pid, 0)).toThrow();
        expect(String(result).length).toBeLessThan(20_000);
      });
    },
    120_000,
  );
});

describe('the npx install bound', () => {
  type BoundedInstall = { npm: 'answers' | 'fails' | 'absent'; createsEntry: boolean };

  const boundedInstall = (home: string, { npm, createsEntry }: BoundedInstall) => {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    installNodeFixture(bin);
    const cache = join(home, 'progress-npm-cache');
    const pidPath = join(home, 'install.pid');
    const stepsPath = join(home, 'install.steps');
    const donePath = join(home, 'install.done');
    const entry = join(
      cache,
      '_npx',
      createHash('sha512').update('is-number@7.0.0').digest('hex').slice(0, 16),
    );
    const blob = join(entry, 'node_modules', 'is-number', 'blob');
    const STEP_BYTES = 1_024;
    const STALLED_INSTALL_SELF_EXIT_MS = 120_000;
    if (npm !== 'absent') {
      writeExecutable(
        join(bin, 'npm'),
        `if (process.argv[2] === 'config' && ${npm === 'fails'}) process.exit(3);
        process.stdout.write(process.argv[2] === 'config' ? ${JSON.stringify(`${cache}\n`)} : ${JSON.stringify(JSON.stringify([{ name: 'is-number', version: '7.0.0' }]))});`,
      );
    }
    writeExecutable(
      join(bin, 'npx'),
      `const fs = require('node:fs');
      const path = require('node:path');
      if (${createsEntry}) fs.mkdirSync(path.dirname(${JSON.stringify(blob)}), { recursive: true });
      fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      let written = 0;
      setInterval(() => {
        if (fs.existsSync(${JSON.stringify(donePath)})) process.exit(0);
        const steps = fs.existsSync(${JSON.stringify(stepsPath)}) ? fs.readFileSync(${JSON.stringify(stepsPath)}, 'utf8').length : 0;
        for (; written < steps; written += 1) fs.appendFileSync(${JSON.stringify(blob)}, 'x'.repeat(${STEP_BYTES}));
      }, 20);
      setTimeout(() => process.exit(1), ${STALLED_INSTALL_SELF_EXIT_MS});`,
    );
    let steps = 0;
    return {
      launch: registryPackage('is-number@7.0.0', 'npx', { PATH: bin }),
      entry,
      checksProgress: npm === 'answers',
      started: () => existsSync(pidPath),
      pid: () => Number(readFileSync(pidPath, 'utf8')),
      grow: () => {
        steps += 1;
        appendFileSync(stepsPath, '.');
      },
      grown: () => existsSync(blob) && statSync(blob).size === steps * STEP_BYTES,
      finish: () => writeFileSync(donePath, ''),
    };
  };

  const POLLS_TO_CEILING = NPM_PACKAGE_INSTALL_CEILING_MS / NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS;

  const driveInstall = async (
    home: string,
    install: BoundedInstall,
    { pollLimit, growsAtPoll }: { pollLimit: number; growsAtPoll: (poll: number) => boolean },
  ) => {
    const fixture = boundedInstall(home, install);
    const installLog = new InstallProgressLog('npx-install-bound-test');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome: unknown;
    let settled = false;
    let polls = 0;
    const stopping = (): boolean => installLog.count(INSTALL_STOPPING_MESSAGE) > 0;
    try {
      void resolveRegistryLaunch(
        fixture.launch,
        null,
        installLog,
        undefined,
        async (launch) => launch,
        { install: true },
      )
        .then(
          (launch) => {
            outcome = launch;
          },
          (error: unknown) => {
            outcome = error;
          },
        )
        .finally(() => {
          settled = true;
        });
      await waitWithinTestBudget('the install to start', () => fixture.started() || settled, {
        timeoutMs: 30_000,
      });
      while (polls < pollLimit && !stopping() && !settled) {
        if (growsAtPoll(polls)) {
          fixture.grow();
          await waitWithinTestBudget(
            `the install to write its package before check ${polls + 1}`,
            () => fixture.grown() || settled,
            { timeoutMs: 30_000 },
          );
        }
        const observed = installLog.count(INSTALL_OBSERVED_MESSAGE);
        await vi.advanceTimersByTimeAsync(NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS);
        polls += 1;
        await waitWithinTestBudget(
          `progress check ${polls} to finish`,
          () =>
            !fixture.checksProgress ||
            installLog.count(INSTALL_OBSERVED_MESSAGE) > observed ||
            stopping() ||
            settled,
          { timeoutMs: 30_000 },
        );
      }
      const stoppedAfterMs = stopping() ? polls * NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS : null;
      fixture.finish();
      await waitWithinTestBudget('the install to settle', () => settled, { timeoutMs: 30_000 });
      return { outcome, fixture, installLog, stoppedAfterMs };
    } finally {
      fixture.finish();
      vi.useRealTimers();
    }
  };

  test('outlives the no-progress window while it keeps writing its package', async () => {
    await withAcquisitionHome(async (home) => {
      const { outcome, stoppedAfterMs } = await driveInstall(
        home,
        { npm: 'answers', createsEntry: true },
        { pollLimit: 25, growsAtPoll: (poll) => poll % 5 === 0 },
      );
      expect(stoppedAfterMs).toBeNull();
      expect(outcome).toMatchObject({ kind: 'npx' });
    });
  }, 120_000);

  test('is stopped once its npx cache entry stops growing for the no-progress window, and the entry removed', async () => {
    await withAcquisitionHome(async (home) => {
      const { outcome, fixture, stoppedAfterMs } = await driveInstall(
        home,
        { npm: 'answers', createsEntry: true },
        { pollLimit: POLLS_TO_CEILING + 1, growsAtPoll: (poll) => poll === 0 },
      );
      expect(outcome).toMatchObject({
        code: 'install-failed',
        installReason: 'timed-out',
        message: 'Installing is-number@7.0.0 made no progress for 10 minutes.',
      });
      expect(stoppedAfterMs).toBe(
        NPM_PACKAGE_INSTALL_STALL_MS + NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS,
      );
      expect(() => process.kill(fixture.pid(), 0)).toThrow();
      expect(existsSync(fixture.entry)).toBe(false);
    });
  }, 120_000);

  test('is stopped at the ceiling although it keeps making progress, and its npx cache entry removed', async () => {
    await withAcquisitionHome(async (home) => {
      const { outcome, fixture, stoppedAfterMs } = await driveInstall(
        home,
        { npm: 'answers', createsEntry: true },
        { pollLimit: POLLS_TO_CEILING + 1, growsAtPoll: (poll) => poll % 5 === 0 },
      );
      expect(outcome).toBeInstanceOf(AgentLaunchError);
      expect(outcome).toMatchObject({
        code: 'install-failed',
        installReason: 'timed-out',
        message: 'Installing is-number@7.0.0 did not finish within 30 minutes.',
      });
      expect(stoppedAfterMs).toBe(NPM_PACKAGE_INSTALL_CEILING_MS);
      expect(() => process.kill(fixture.pid(), 0)).toThrow();
      expect(existsSync(fixture.entry)).toBe(false);
    });
  }, 120_000);

  test.each([
    {
      unobservable: 'its npx cache entry is never created',
      npm: 'answers' as const,
      unobservableReason: 'the npx cache entry does not exist',
      leftover: '',
    },
    {
      unobservable: 'its npx cache entry cannot be located with no npm beside npx',
      npm: 'absent' as const,
      unobservableReason: 'the npx cache entry could not be located: no npm was found beside npx',
      leftover:
        ' Its partial npx cache entry may remain because it could not be located (no npm was found beside npx).',
    },
    {
      unobservable: 'its npx cache entry cannot be located because npm config get cache fails',
      npm: 'fails' as const,
      unobservableReason:
        'the npx cache entry could not be located: npm config get cache exited with code 3',
      leftover:
        ' Its partial npx cache entry may remain because it could not be located (npm config get cache exited with code 3).',
    },
  ])(
    'is stopped only at the ceiling, not as stalled, when $unobservable',
    async ({ npm, unobservableReason, leftover }) => {
      await withAcquisitionHome(async (home) => {
        const { outcome, installLog, stoppedAfterMs } = await driveInstall(
          home,
          { npm, createsEntry: false },
          { pollLimit: POLLS_TO_CEILING + 1, growsAtPoll: () => false },
        );
        expect(outcome).toMatchObject({
          code: 'install-failed',
          installReason: 'timed-out',
          message: `Installing is-number@7.0.0 did not finish within 30 minutes.${leftover}`,
        });
        expect(stoppedAfterMs).toBe(NPM_PACKAGE_INSTALL_CEILING_MS);
        expect(installLog.dataOf(INSTALL_UNOBSERVABLE_MESSAGE)).toEqual([
          expect.objectContaining({ reason: unobservableReason }),
        ]);
        expect(
          installLog.count('[acp-launch] removed the stopped install npx cache entry'),
          'a removal was reported although no entry existed',
        ).toBe(0);
      });
    },
    120_000,
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names the npx cache entry that may remain when it cannot be removed after a stop',
    async () => {
      await withAcquisitionHome(async (home) => {
        const npxDir = join(home, 'progress-npm-cache', '_npx');
        let lockedNpxDir = false;
        try {
          const { outcome, fixture } = await driveInstall(
            home,
            { npm: 'answers', createsEntry: true },
            {
              pollLimit: POLLS_TO_CEILING + 1,
              growsAtPoll: (poll) => {
                if (poll === 1) {
                  chmodSync(npxDir, 0o555);
                  lockedNpxDir = true;
                }
                return poll === 0;
              },
            },
          );
          expect(outcome).toMatchObject({
            code: 'install-failed',
            installReason: 'timed-out',
            message: expect.stringMatching(
              /^Installing is-number@7\.0\.0 made no progress for 10 minutes\. Its partial npx cache entry may remain at /,
            ),
          });
          expect((outcome as Error).message).toContain(`may remain at ${fixture.entry} (`);
          expect((outcome as Error).message).toContain(
            'delete that directory if the next start fails',
          );
          expect(existsSync(fixture.entry)).toBe(true);
        } finally {
          if (lockedNpxDir) chmodSync(npxDir, 0o755);
        }
      });
    },
    120_000,
  );
});
