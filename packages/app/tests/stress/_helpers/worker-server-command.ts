import { type ChildProcess, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { testHomeEnvironment } from '../../../../../test-support/test-home-environment.test-helper.ts';
import type { PrebuiltServerCommand, WorkerServing } from './prebuilt/prebuilt-serving.ts';
import { APP_PACKAGE_ROOT } from './seed-key.ts';
import type { ServerLog, ViteStartupRequest } from './server-process.ts';
import type { WorkerSandbox } from './worker-sandbox.ts';

function testAgentsFile(sandbox: WorkerSandbox): string {
  return join(sandbox.contentDir, '.openknowledge', 'local', 'acp-agents.json');
}

const CONTENT_REQUEST_RECORDER = `--require=${JSON.stringify(
  join(import.meta.dirname, 'worker-content-request-recorder.cjs'),
)}`;

function withContentRequestRecorder(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const options = env.NODE_OPTIONS ?? '';
  if (options.includes(CONTENT_REQUEST_RECORDER)) return env;
  return {
    ...env,
    NODE_OPTIONS:
      options === '' ? CONTENT_REQUEST_RECORDER : `${options} ${CONTENT_REQUEST_RECORDER}`,
  };
}

export function workerServerHome(contentDir: string): string {
  return dirname(contentDir);
}

function loopbackBypassesProxy(env: NodeJS.ProcessEnv): Record<'NO_PROXY' | 'no_proxy', string> {
  const inherited = env.no_proxy ?? env.NO_PROXY;
  const hosts =
    inherited === '*'
      ? inherited
      : [inherited, '127.0.0.1', 'localhost']
          .filter((host) => host !== undefined && host !== '')
          .join(',');
  return { NO_PROXY: hosts, no_proxy: hosts };
}

export function testRegistryFile(contentDir: string): string {
  return join(contentDir, '.openknowledge', 'local', 'acp-registry.json');
}

export interface WorkerServerLaunch {
  readonly request: Omit<ViteStartupRequest, 'dispose'>;
  readonly workerServerEnv: Readonly<Record<string, string>>;
  readonly sandbox: WorkerSandbox;
  readonly viteCacheDir: string;
  readonly serverLog: ServerLog;
  readonly serving: WorkerServing;
  readonly command: PrebuiltServerCommand | null;
  readonly reapMs: number;
  readonly stopMs: number;
}

function admittedCommand(command: PrebuiltServerCommand | null): PrebuiltServerCommand {
  if (command === null) throw new Error('prebuilt worker server has no admitted command');
  return command;
}

export function isWorkerServerStopAllowance({
  reapMs,
  stopMs,
}: Pick<WorkerServerLaunch, 'reapMs' | 'stopMs'>): boolean {
  return (
    Number.isSafeInteger(reapMs) && Number.isSafeInteger(stopMs) && reapMs > 0 && stopMs > reapMs
  );
}

export function spawnWorkerServerGroupLeader(launch: WorkerServerLaunch): ChildProcess {
  if (!isWorkerServerStopAllowance(launch)) {
    throw new RangeError(
      `a worker server launch needs a whole-millisecond SIGTERM grace inside its stop allowance and received reapMs=${String(launch.reapMs)}, stopMs=${String(launch.stopMs)}`,
    );
  }
  return spawn(
    process.execPath,
    [join(import.meta.dirname, 'worker-server-group-leader.cjs'), JSON.stringify(launch)],
    {
      cwd: APP_PACKAGE_ROOT,
      detached: true,
      env: process.env,
      stdio: ['ignore', launch.serverLog.fd, 'inherit', 'ipc'],
    },
  );
}

export function spawnWorkerServerCommand({
  request,
  workerServerEnv,
  sandbox,
  viteCacheDir,
  serving,
  command,
}: WorkerServerLaunch): ChildProcess {
  switch (serving.kind) {
    case 'prebuilt': {
      const admitted = admittedCommand(command);
      return spawn('pnpm', [...admitted.args], {
        cwd: APP_PACKAGE_ROOT,
        env: withContentRequestRecorder(
          testHomeEnvironment({
            home: workerServerHome(sandbox.contentDir),
            environment: {
              ...process.env,
              ...workerServerEnv,
              ...request.environment,
              ...admitted.env,
              OK_TEST_CONTENT_DIR: sandbox.contentDir,
              OK_TEST_STATE_ROOT: sandbox.stateRoot,
              OK_TEST_ACP_AGENTS_FILE: testAgentsFile(sandbox),
              OK_TEST_ACP_REGISTRY_FILE: testRegistryFile(sandbox.contentDir),
              ...loopbackBypassesProxy(process.env),
              OK_TEST_VITE_CACHE_DIR: viteCacheDir,
              OK_TEST_SKIP_I18N_COMPILE: '1',
              OK_TEST_GIT_ENABLED: '1',
              NO_COLOR: process.env.NO_COLOR ?? '1',
            },
          }),
        ),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    case 'production-shell':
      return spawn(serving.launch.command, [...serving.launch.args], {
        cwd: sandbox.contentDir,
        env: withContentRequestRecorder(
          testHomeEnvironment({
            home: workerServerHome(sandbox.contentDir),
            environment: {
              ...process.env,
              ...workerServerEnv,
              ...request.environment,
              OK_TEST_CONTENT_DIR: sandbox.contentDir,
              OK_TEST_STATE_ROOT: sandbox.stateRoot,
              OK_TEST_ACP_AGENTS_FILE: testAgentsFile(sandbox),
              OK_TEST_ACP_REGISTRY_FILE: testRegistryFile(sandbox.contentDir),
              ...loopbackBypassesProxy(process.env),
              OK_TEST_VITE_CACHE_DIR: viteCacheDir,
              OK_TEST_SKIP_I18N_COMPILE: '1',
              OK_TEST_GIT_ENABLED: '1',
              NO_COLOR: process.env.NO_COLOR ?? '1',
            },
          }),
        ),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    case 'dev-server':
      return spawn('pnpm', ['run', 'dev', '--host', request.host], {
        cwd: APP_PACKAGE_ROOT,
        env: withContentRequestRecorder({
          ...testHomeEnvironment({
            home: workerServerHome(sandbox.contentDir),
            environment: { ...process.env, ...workerServerEnv, ...request.environment },
          }),
          OK_TEST_CONTENT_DIR: sandbox.contentDir,
          OK_TEST_STATE_ROOT: sandbox.stateRoot,
          OK_TEST_ACP_AGENTS_FILE: testAgentsFile(sandbox),
          OK_TEST_ACP_REGISTRY_FILE: testRegistryFile(sandbox.contentDir),
          ...loopbackBypassesProxy(process.env),
          OK_TEST_VITE_CACHE_DIR: viteCacheDir,
          OK_TEST_SKIP_I18N_COMPILE: '1',
          OK_TEST_GIT_ENABLED: '1',
          NO_COLOR: process.env.NO_COLOR ?? '1',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    default:
      throw new Error(
        `worker server names no serving kind it can spawn: ${JSON.stringify(serving satisfies never)}`,
      );
  }
}
