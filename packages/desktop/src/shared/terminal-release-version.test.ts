import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { shellSingleQuote } from '@inkeep/openknowledge-core';
import {
  exportReleaseVersion,
  readReleaseVersion,
} from '@inkeep/openknowledge-core/brain-discovery';
import { aroundAll, describe, expect, type TestContext, test, vi } from 'vitest';
import { z } from 'zod';
import { spawnUnderOwnerLifeline } from '../../../../test-support/owner-lifeline.ts';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import cliManifest from '../../../cli/package.json' with { type: 'json' };
import { stageReleaseCli } from '../../../cli/tests/support/release-cli.test-helper.ts';
import { AcpTerminalSet } from '../../../server/src/acp/terminals.ts';
import { createTestLogger } from '../../../server/src/logger.ts';
import { writeHeaderOnlyAsar } from '../../tests/support/synthetic-asar.test-helper.ts';
import { buildShellEnv, buildShellLaunch } from '../utility/pty-host.ts';

const npmVersion = '0.89.20';
const desktopVersion = '0.89.21-cloud.22363';
const shell = '/bin/bash';
const versionReport = z.object({
  app: z.object({ version: z.string().nullable(), packageVersion: z.string() }),
});

function parseReport(output: string, diagnostics: string) {
  try {
    return versionReport.parse(JSON.parse(output)).app;
  } catch (cause) {
    throw new Error(`Invalid CLI version report\n${diagnostics}`, { cause });
  }
}

async function reportVersion(
  startupArgs: readonly string[],
  command: string,
  env: NodeJS.ProcessEnv,
  home: string,
  { signal, onTestFinished }: Pick<TestContext, 'signal' | 'onTestFinished'>,
) {
  signal.throwIfAborted();
  const reportPath = join(home, 'version.json');
  writeFileSync(reportPath, '', { flag: 'wx' });
  const args = [...startupArgs, '-c', `${command} > ${shellSingleQuote(reportPath)}`];
  const { child, commandResult } = spawnUnderOwnerLifeline(shell, args, { cwd: home, env });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const stop = () => child.stdin.destroy();
  onTestFinished(async () => {
    stop();
    await closed;
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    await closed;
    signal.throwIfAborted();
    const report = readFileSync(reportPath, 'utf8');
    const diagnostics = `${shell} ${args.join(' ')}\n${stderr}\n${stdout}\n${report}`;
    expect(await commandResult, diagnostics).toEqual({
      code: 0,
      signal: null,
    });
    return parseReport(report, diagnostics);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

describe.skipIf(process.platform === 'win32')('CLI release attribution', () => {
  let fixture: { root: string; resources: string; npmBin: string; systemProfile: string };

  aroundAll(async (runSuite) => {
    await withTempDir('ok-cli-releases-', async (root) => {
      const npmRoot = join(root, 'npm', 'lib', 'node_modules', '@inkeep', 'openknowledge');
      const npmBin = join(root, 'npm', 'bin');
      const resources = join(root, 'desktop', 'resources');
      const systemProfile = join(root, 'system-profile');
      stageReleaseCli(npmRoot, npmVersion, 'npm');
      stageReleaseCli(join(resources, 'cli'), desktopVersion, 'desktop');
      writeHeaderOnlyAsar(join(resources, 'app.asar'), ['package.json']);
      mkdirSync(npmBin, { recursive: true });
      const npmEntry = join(npmRoot, 'dist', 'cli.mjs');
      chmodSync(npmEntry, 0o755);
      symlinkSync(npmEntry, join(npmBin, 'openknowledge'));
      writeFileSync(systemProfile, '');
      fixture = { root, resources, npmBin, systemProfile };
      await runSuite();
    });
  });

  function offlineHome(prefix: string): { home: string; env: NodeJS.ProcessEnv } {
    const home = mkdtempSync(join(fixture.root, prefix));
    return {
      home,
      env: {
        HOME: home,
        PATH: [fixture.npmBin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        TERM: 'dumb',
        NODE_COMPILE_CACHE: join(home, 'node-compile-cache'),
        OPENKNOWLEDGE_CHANNEL: 'cloud',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        DO_NOT_TRACK: '1',
      },
    };
  }

  test('an independently installed npm CLI reports its own release in the desktop terminal', async (context) => {
    const { home, env: parentEnv } = offlineHome('terminal-home-');
    exportReleaseVersion(parentEnv, undefined, fixture.resources);
    expect(parentEnv.OK_RELEASE_VERSION).toBe(desktopVersion);
    const { env, managedBinDirs } = buildShellEnv(parentEnv, { variant: 'cloud' });
    const installedBin = shellSingleQuote(join(fixture.npmBin, 'openknowledge'));
    const launch = buildShellLaunch(process.platform, shell, undefined, managedBinDirs, env, {
      systemProfile: fixture.systemProfile,
    });
    context.onTestFinished(() => launch.dispose());
    if (!Array.isArray(launch.args)) throw new Error('Expected POSIX shell arguments');
    const command = `test "$(command -v openknowledge)" = ${installedBin} || exit 1; exec openknowledge version --format json`;
    const report = await reportVersion(launch.args, command, launch.env, home, context);
    expect(report.packageVersion).toBe(cliManifest.version);
    expect(report.version).toBe(npmVersion);
  });

  test.for([
    { shape: 'with an agent CLI bin directory configured', withAgentCli: true },
    { shape: 'without an agent CLI', withAgentCli: false },
  ])(
    'an independently installed npm CLI reports its own release in a desktop agent terminal $shape',
    async ({ withAgentCli }, { onTestFinished }) => {
      const { home, env } = offlineHome('agent-home-');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      vi.stubEnv('NODE_OPTIONS', undefined);
      vi.stubEnv('NODE_EXTRA_CA_CERTS', undefined);
      vi.stubEnv('OK_RELEASE_VERSION', readReleaseVersion({}, undefined, fixture.resources));
      expect(process.env.OK_RELEASE_VERSION).toBe(desktopVersion);
      const agentCliBin = join(fixture.resources, 'agent-bin');
      mkdirSync(agentCliBin, { recursive: true });
      const terminals = new AcpTerminalSet({
        defaultCwd: home,
        emit: () => {},
        log: createTestLogger('desktop-agent-terminal-release'),
        cli: withAgentCli ? { binDir: agentCliBin, vars: {} } : null,
      });
      onTestFinished(() => terminals.disposeAll());
      const command = join(fixture.npmBin, 'openknowledge');
      const { terminalId } = terminals.create({ command, args: ['version', '--format', 'json'] });
      const exit = await terminals.waitForExit(terminalId);
      const { output } = terminals.output(terminalId);
      const diagnostics = `${command} version --format json\n${JSON.stringify(exit)}\n${output}`;
      expect(exit, diagnostics).toEqual({ exitCode: 0, signal: null });
      const report = parseReport(output, diagnostics);
      expect(report.packageVersion).toBe(cliManifest.version);
      expect(report.version).toBe(npmVersion);
    },
  );

  test('the bundled desktop CLI reports its own release', async (context) => {
    const { home, env } = offlineHome('desktop-cli-home-');
    const entry = join(fixture.resources, 'cli', 'project', 'openknowledge.mjs');
    const command = `exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(entry)} version --format json`;
    const report = await reportVersion([], command, env, home, context);
    expect(report.packageVersion).toBe(cliManifest.version);
    expect(report.version).toBe(desktopVersion);
  });
});
