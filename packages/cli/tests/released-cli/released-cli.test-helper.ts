import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PRE_RENAME_NPM_PACKAGE } from '../../src/npm-package.ts';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const RELEASED_CLI_OPERATION_TIMEOUT_MS = 120_000;
export const RELEASED_CLI_SETUP_DEADLINE_MS = 330_000;

type SetupOperation = 'npm pack' | 'npm ci';

interface SetupContext {
  readonly deadline: number;
  readonly now: () => number;
}

export type ReleasedChannel = 'stable' | 'beta';

export interface PinnedArtifact {
  readonly version: string;
  readonly channel: ReleasedChannel;
  readonly integrity: string;
  readonly tarball: string;
}

interface ArtifactPins {
  readonly lockfile: string;
  readonly artifacts: readonly PinnedArtifact[];
}

const PINS = JSON.parse(readFileSync(join(HERE, 'artifacts.json'), 'utf8')) as ArtifactPins;

export const PINNED_ARTIFACTS: readonly PinnedArtifact[] = PINS.artifacts;

export interface ReleasedCli {
  readonly artifact: PinnedArtifact;
  readonly entry: string;
}

export async function runCleanupsWithDiagnostics(
  cleanups: readonly (() => Promise<void>)[],
): Promise<void> {
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'released-cli-cleanup-failed',
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }),
      );
    }
  }
}

export interface CliRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function cacheRoot(): string {
  return process.env.OK_RELEASED_CLI_CACHE ?? join(tmpdir(), 'ok-released-cli');
}

function sri(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function createSetupContext(deadlineMs = RELEASED_CLI_SETUP_DEADLINE_MS): SetupContext {
  return { deadline: performance.now() + deadlineMs, now: () => performance.now() };
}

function operationTimeoutMs(
  artifact: PinnedArtifact,
  operation: SetupOperation,
  context: SetupContext,
): number {
  const remaining = Math.floor(context.deadline - context.now());
  if (remaining <= 0) {
    throw new Error(
      `released-cli-setup-deadline version=${artifact.version} operation=${operation}`,
    );
  }
  return Math.min(RELEASED_CLI_OPERATION_TIMEOUT_MS, remaining);
}

async function runSetupOperation(
  artifact: PinnedArtifact,
  operation: SetupOperation,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeout: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  console.log(
    JSON.stringify({
      event: 'released-cli-setup-start',
      version: artifact.version,
      operation,
    }),
  );
  const started = performance.now();
  try {
    return await execFileAsync('npm', [...args, '--loglevel=http', '--timing'], {
      cwd: options.cwd,
      maxBuffer: 16 * 1024 * 1024,
      timeout: options.timeout,
    });
  } catch (error) {
    const durationMs = Math.round(performance.now() - started);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `released-cli-setup-operation-failed version=${artifact.version} operation=${operation} durationMs=${durationMs}: ${detail}`,
    );
  }
}

async function packArtifact(
  artifact: PinnedArtifact,
  into: string,
  context: SetupContext,
): Promise<string> {
  const { stdout } = await runSetupOperation(
    artifact,
    'npm pack',
    ['pack', artifact.tarball, '--pack-destination', into, '--json', '--ignore-scripts'],
    { cwd: into, timeout: operationTimeoutMs(artifact, 'npm pack', context) },
  );
  const [packed] = JSON.parse(stdout) as Array<{ filename: string; integrity: string }>;
  if (packed === undefined) throw new Error(`npm pack returned nothing for ${artifact.version}`);
  return join(into, packed.filename);
}

async function installArtifact(
  artifact: PinnedArtifact,
  directory: string,
  context: SetupContext,
): Promise<void> {
  const staging = await mkdtemp(join(cacheRoot(), `.staging-${artifact.version}-`));
  try {
    const tarball = await packArtifact(artifact, staging, context);
    const actual = sri(await readFile(tarball));
    if (actual !== artifact.integrity) {
      throw new Error(
        `${PRE_RENAME_NPM_PACKAGE}@${artifact.version} has integrity ${actual}, but artifacts.json pins ${artifact.integrity}`,
      );
    }
    await execFileAsync('tar', ['-xzf', tarball, '-C', staging]);
    const manifest = JSON.parse(
      await readFile(join(staging, 'package', 'package.json'), 'utf8'),
    ) as {
      version: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    if (manifest.version !== artifact.version) {
      throw new Error(`the ${artifact.version} tarball declares version ${manifest.version}`);
    }
    await writeFile(
      join(staging, 'package.json'),
      `${JSON.stringify(
        {
          name: 'released-cli-runtime',
          private: true,
          dependencies: manifest.dependencies ?? {},
          optionalDependencies: manifest.optionalDependencies ?? {},
        },
        null,
        2,
      )}\n`,
    );
    await copyFile(join(HERE, PINS.lockfile), join(staging, 'package-lock.json'));
    await runSetupOperation(
      artifact,
      'npm ci',
      ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: staging, timeout: operationTimeoutMs(artifact, 'npm ci', context) },
    );
    await writeFile(join(staging, 'verified-integrity'), artifact.integrity);
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function prepareReleasedCli(artifact: PinnedArtifact, context: SetupContext): Promise<void> {
  const directory = cacheDirectory(artifact);
  const entry = join(directory, 'package', 'dist', 'cli.mjs');
  if ((await preparedArtifactStatus(artifact, directory, entry)) === 'ready') return;
  await installArtifact(artifact, directory, context);
  const status = await preparedArtifactStatus(artifact, directory, entry);
  if (status !== 'ready') {
    throw new Error(`released-cli-setup-invalid version=${artifact.version} status=${status}`);
  }
  console.log(
    JSON.stringify({
      event: 'released-cli-prepared',
      version: artifact.version,
      channel: artifact.channel,
      integrity: artifact.integrity,
    }),
  );
}

export async function prepareReleasedClis(
  deadlineMs = RELEASED_CLI_SETUP_DEADLINE_MS,
): Promise<void> {
  await mkdir(cacheRoot(), { recursive: true });
  const context = createSetupContext(deadlineMs);
  for (const artifact of PINNED_ARTIFACTS) {
    try {
      await prepareReleasedCli(artifact, context);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`released-cli-setup-failed version=${artifact.version}: ${detail}`);
    }
  }
}

function cacheDirectory(artifact: PinnedArtifact): string {
  const digest = createHash('sha256').update(artifact.integrity).digest('hex').slice(0, 16);
  return join(cacheRoot(), `${artifact.version}-${digest}`);
}

type PreparedArtifactStatus = 'missing' | 'invalid' | 'ready';

async function preparedArtifactStatus(
  artifact: PinnedArtifact,
  directory: string,
  entry: string,
): Promise<PreparedArtifactStatus> {
  const stamp = join(directory, 'verified-integrity');
  if (!existsSync(stamp)) return 'missing';
  if ((await readFile(stamp, 'utf8')) !== artifact.integrity) return 'invalid';
  return existsSync(entry) ? 'ready' : 'invalid';
}

export async function acquireReleasedCli(artifact: PinnedArtifact): Promise<ReleasedCli> {
  await mkdir(cacheRoot(), { recursive: true });
  const directory = cacheDirectory(artifact);
  const entry = join(directory, 'package', 'dist', 'cli.mjs');
  const status = await preparedArtifactStatus(artifact, directory, entry);
  if (status !== 'ready') {
    if (process.env.OK_RELEASED_CLI_OFFLINE === '1') {
      throw new Error(
        `released-cli-setup-${status} version=${artifact.version} cache=${directory}`,
      );
    }
    await installArtifact(artifact, directory, createSetupContext());
  }
  const finalStatus = await preparedArtifactStatus(artifact, directory, entry);
  if (finalStatus !== 'ready') {
    throw new Error(`released-cli-setup-invalid version=${artifact.version} status=${finalStatus}`);
  }
  return { artifact, entry };
}

export function runReleasedCli(
  cli: ReleasedCli,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<CliRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cli.entry, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr, timedOut });
    });
  });
}
