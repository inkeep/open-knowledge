import { type ChildProcess, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';

const HOST_PROCESS = fileURLToPath(
  new URL('./killed-host-process.test-helper.ts', import.meta.url),
);
const WAIT = { timeoutMs: 60_000 };

export type ExitStatus = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
};

export interface HostProcess {
  readonly child: ChildProcess;
  readonly exit: Promise<ExitStatus>;
  readonly paused: () => string | undefined;
  output(): string;
}

export async function startHostProcess(
  root: string,
  started: HostProcess[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ readonly hostProcess: HostProcess; readonly url: string }> {
  const child = fork(HOST_PROCESS, [root], {
    execArgv: ['--import', 'tsx', '--conditions=@inkeep/source'],
    silent: true,
    env: { ...process.env, ...env },
  });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    output += String(chunk);
  });
  let exitStatus: ExitStatus | undefined;
  const exit = new Promise<ExitStatus>((resolve) =>
    child.once('exit', (code, signal) => {
      exitStatus = { code, signal };
      resolve(exitStatus);
    }),
  );
  let url: string | undefined;
  let paused: string | undefined;
  child.on('message', (message: { url?: unknown; paused?: unknown }) => {
    if (typeof message.url === 'string') url = message.url;
    if (typeof message.paused === 'string') paused = message.paused;
  });
  const hostProcess = { child, exit, paused: () => paused, output: () => output };
  started.push(hostProcess);
  await waitWithinTestBudget(
    'the host process to open its project',
    () => {
      if (exitStatus !== undefined)
        throw new Error(
          `the host process exited (${JSON.stringify(exitStatus)}) before it opened: ${output}`,
        );
      return url !== undefined;
    },
    WAIT,
  );
  if (url === undefined) throw new Error('the host process sent no url');
  return { hostProcess, url };
}
