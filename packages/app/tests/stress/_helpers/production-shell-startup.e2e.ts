import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { SERVER_LOG_TAIL_LINES } from './fixtures.ts';
import { createNestedPlaywrightEnv } from './port-ownership/nested-playwright-env.test-helper.ts';
import {
  NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS,
  PRODUCTION_SHELL_STARTUP_CALLER,
  PRODUCTION_SHELL_STARTUP_OUTER_DEADLINE_MS,
} from './port-ownership/owned-worker-deadlines.test-helper.ts';
import { runOwnershipCase } from './port-ownership/run-case.test-helper.ts';
import { APP_PACKAGE_ROOT } from './seed-key.ts';

const CASE_NAME = 'production shell serves its owned endpoint';

const priorEnv = new Map<string, string | undefined>();

function stubEnv(name: string, value: string | undefined): void {
  if (!priorEnv.has(name)) priorEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test.afterEach(() => {
  for (const [name, value] of priorEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  priorEnv.clear();
});

async function runStartup(scenario: string) {
  const runDir = mkdtempSync(join(tmpdir(), 'ok-port-ownership-'));
  const created = spawnSync('mkfifo', [join(runDir, 'boot-release.fifo')], { encoding: 'utf8' });
  if (created.error || created.signal || created.status !== 0) {
    rmSync(runDir, { recursive: true, force: true });
    throw new Error(`startup ordering FIFO was not created: ${created.stderr}`, {
      cause: created.error,
    });
  }
  for (const name of ['GATE_BASE_SHA', 'CLAUDE_ENV_FILE', 'GIT_DIR', 'GIT_WORK_TREE']) {
    stubEnv(name, undefined);
  }
  stubEnv('GIT_CONFIG_COUNT', '0');
  stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  stubEnv('NODE_OPTIONS', '');
  stubEnv('LOG_LEVEL', scenario === 'boot-error' ? 'silent' : undefined);
  stubEnv('OK_PRODUCTION_STARTUP_SCENARIO', scenario);
  stubEnv('OK_PRODUCTION_STARTUP_TAIL_LINES', String(SERVER_LOG_TAIL_LINES));
  stubEnv('OK_PRODUCTION_STARTUP_CLI', join(APP_PACKAGE_ROOT, '../cli/dist/cli.mjs'));
  const { run, scratchReleased } = await runOwnershipCase({
    file: '_helpers/production-shell-startup.ownership-case.ts',
    name: CASE_NAME,
    caller: PRODUCTION_SHELL_STARTUP_CALLER,
    runDir,
  });
  expect(await scratchReleased, run.transcript).toBeUndefined();
  const evidenceDir = process.env.OK_PRODUCTION_STARTUP_EVIDENCE_DIR;
  if (evidenceDir !== undefined) {
    mkdirSync(evidenceDir, { recursive: true });
    const { workerIndex, repeatEachIndex, retry } = test.info();
    writeFileSync(
      join(evidenceDir, `${scenario}-${workerIndex}-${repeatEachIndex}-${retry}.json`),
      JSON.stringify(run, null, 2),
    );
  }
  expect(run.signal, run.transcript).toBeNull();
  expect(run.stdioClosed, run.transcript).toBe(true);
  expect(run.errors, run.transcript).toEqual([]);
  expect(run.matchingSpecs, run.transcript).toHaveLength(1);
  const spec = run.matchingSpecs[0];
  if (spec === undefined) throw new Error('startup case has no result');
  expect(spec.tests, run.transcript).toHaveLength(1);
  const result = spec.tests[0]?.results[0];
  if (result === undefined) throw new Error('startup case has no execution result');
  return { run, result };
}

test.describe('production-shell worker startup', () => {
  test.describe.configure({ retries: 0 });
  test.setTimeout(PRODUCTION_SHELL_STARTUP_OUTER_DEADLINE_MS);
  test('an unpublished lock remains readable under the startup preload', async () => {
    const runDir = test.info().outputPath('lock-publication');
    mkdirSync(runDir, { recursive: true });
    const lockPath = join(runDir, 'server.lock');
    writeFileSync(lockPath, '');
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        join(APP_PACKAGE_ROOT, 'tests/stress/_helpers/production-shell-startup-preload.cjs'),
        '-e',
        `try {
          const text = require('node:fs').readFileSync(process.argv[1], 'utf8');
          process.stdout.write(JSON.stringify({ text }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ error: String(error) }));
        }`,
        lockPath,
      ],
      {
        cwd: APP_PACKAGE_ROOT,
        env: createNestedPlaywrightEnv({
          NODE_OPTIONS: '',
          OK_PORT_OWNERSHIP_LEASE_FD: undefined,
          OK_PORT_OWNERSHIP_RECORDS: undefined,
          OK_PORT_OWNERSHIP_RUN_DIR: runDir,
          OK_PRODUCTION_STARTUP_SCENARIO: 'boot-error',
          OK_PRODUCTION_STARTUP_CLI: join(APP_PACKAGE_ROOT, '../cli/dist/cli.mjs'),
        }),
        encoding: 'utf8',
        timeout: NESTED_RUNNER_LAUNCH_AND_VERDICT_RESERVE_MS,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ text: '' });
  });

  test('setup names the native boot error that initiated draining', async () => {
    const { run, result } = await runStartup('boot-error');
    expect(run.events).toContainEqual(
      expect.objectContaining({ event: 'boot-native-error', code: 'EADDRINUSE' }),
    );
    expect(run.events).toContainEqual(expect.objectContaining({ event: 'boot-drain-published' }));
    expect(run.events).toContainEqual(expect.objectContaining({ event: 'boot-drain-read' }));
    expect(run.events).toContainEqual(
      expect.objectContaining({ event: 'boot-log-tail-filled', lines: SERVER_LOG_TAIL_LINES + 1 }),
    );
    expect(result.status).toBe('failed');
    expect(result.errors.map((error) => error.message).join('\n')).toContain('EADDRINUSE');
  });

  test('an available endpoint starts through the same fixture', async () => {
    const { run, result } = await runStartup('available');
    expect(run.events).toContainEqual(
      expect.objectContaining({
        event: 'boot-unbound-lock-read',
        lock: expect.objectContaining({ port: 0 }),
      }),
    );
    expect(result.status, run.transcript).toBe('passed');
    expect(run.events).toContainEqual(expect.objectContaining({ event: 'boot-listening' }));
    expect(run.exitCode, run.transcript).toBe(0);
    expect(run.events).toContainEqual(expect.objectContaining({ event: 'boot-request-stderr' }));
    expect(run.transcript).toContain('startup stderr after setup');
  });

  test('a peer cannot take the automatic endpoint choice before the server binds', async () => {
    const { run, result } = await runStartup('contender');
    expect(run.events).toContainEqual(
      expect.objectContaining({ event: 'boot-bind-attempt', requestedPort: 0 }),
    );
    expect(run.events).not.toContainEqual(
      expect.objectContaining({ event: 'boot-contender-listening' }),
    );
    expect(result.status, run.transcript).toBe('passed');
    expect(run.exitCode, run.transcript).toBe(0);
  });

  test('a real stop request still fails setup with its named signal', async () => {
    const { run, result } = await runStartup('stop');
    expect(run.events).toContainEqual(expect.objectContaining({ event: 'boot-stop-request' }));
    expect(run.events).toContainEqual(
      expect.objectContaining({ event: 'boot-stop-delivered', error: null }),
    );
    expect(result.status).toBe('failed');
    expect(result.errors.map((error) => error.message).join('\n')).toContain('SIGTERM');
    expect(run.exitCode).toBe(1);
  });
});
