import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aroundAll } from 'vitest';
import { TOOL_HOME_ENV_VARIABLES } from '../../tests/support/tool-home-env.test-helper.ts';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function spawnBrainCli(
  entryArgs: readonly string[],
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  input?: Uint8Array | readonly Uint8Array[] | Socket,
) {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NODE_ENV: 'test',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
    OK_NO_BACKGROUND_HOST: '1',
  };
  for (const key of [
    'OK_BRAIN',
    'OK_BRAIN_ID',
    'OK_DESKTOP_HOST_DEVICE',
    'OK_PROJECT',
    'OK_PROJECT_ID',
    'OK_AGENT_NAME',
    'OK_CONNECTION_ID',
    'CODEX_THREAD_ID',
    'CURSOR_CONVERSATION_ID',
    'CURSOR_AGENT',
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'COPILOT_AGENT_SESSION_ID',
    'PI_SESSION_ID',
    'OPENCODE_SESSION_ID',
    'OPENCODE',
    'OPENCLAW_SHELL',
    'ANTIGRAVITY_AGENT',
    'GEMINI_CLI',
    'AI_AGENT',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NODE_USE_ENV_PROXY',
    'NODE_DEBUG',
    'NODE_EXTRA_CA_CERTS',
    ...TOOL_HOME_ENV_VARIABLES,
  ])
    delete childEnv[key];
  const child = spawn(process.execPath, [...entryArgs, '--cwd', cwd, ...argv], {
    cwd: cliRoot,
    env: { ...childEnv, ...env },
    stdio: [input instanceof Socket ? input : 'pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  if (!child.stdout || !child.stderr) throw new Error('Subprocess capture streams missing');
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    out += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    err += text;
  });
  child.stdin?.on('error', () => {});
  if (input !== undefined && !(input instanceof Socket)) {
    for (const chunk of input instanceof Uint8Array ? [input] : input) child.stdin?.write(chunk);
    child.stdin?.end();
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
    err: string;
  }>((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => accept({ code, signal, out, err }));
  }).finally(() => clearTimeout(timer));
  return { child, exited };
}

function subprocesses(entryArgs: () => readonly string[]) {
  return {
    async runBrainCliProcess(
      home: string,
      argv: string[],
      env: NodeJS.ProcessEnv = {},
      cwd = home,
      input?: Uint8Array | readonly Uint8Array[] | Socket,
    ) {
      const { code, out, err } = await spawnBrainCli(entryArgs(), home, argv, env, cwd, input)
        .exited;
      return { code, out, err };
    },

    startBrainCliProcess(home: string, argv: string[], env: NodeJS.ProcessEnv = {}, cwd = home) {
      return spawnBrainCli(entryArgs(), home, argv, env, cwd);
    },
  };
}

const sourceArgs = [
  '--import',
  pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
  join(cliRoot, 'src/brain-cli.ts'),
];

export const { runBrainCliProcess, startBrainCliProcess } = subprocesses(() => sourceArgs);

export function brainCliSubprocesses(installation: 'cli' | 'app' = 'cli') {
  let entry: string | undefined;
  aroundAll(async (runSuite) => {
    const root = await mkdtemp(join(cliRoot, 'test-results-project-cli-'));
    const outDir = installation === 'app' ? join(root, 'project') : root;
    try {
      const [{ build }, { default: config }] = await Promise.all([
        import('tsdown'),
        import('../../tsdown.brain.ts'),
      ]);
      await build({ ...config, config: false, cwd: cliRoot, outDir, logLevel: 'silent' });
      if (installation === 'app') await writeFile(join(root, 'app.asar'), '');
      entry = join(outDir, 'openknowledge.mjs');
      await runSuite();
    } finally {
      entry = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  return subprocesses(() => {
    if (entry === undefined) throw new Error('The project CLI test bundle is not available');
    return [entry];
  });
}
