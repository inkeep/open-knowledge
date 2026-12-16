import { execFile } from 'node:child_process';
import {
  type GitReadOptions,
  type GitReadProcess,
  gitReadSetup,
} from '@inkeep/openknowledge-core/git-repository';
import { compareSemver, MIN_GIT_VERSION, parseGitVersion } from '@inkeep/openknowledge-server';

export {
  type GitReadContext,
  type GitReadLimits,
  type GitReadRequest,
  type GitReadResult,
  gitInvocationPrefix,
  runGitRead,
} from '@inkeep/openknowledge-core/git-repository';

export interface TrustedGit extends GitReadProcess {
  readonly version: string;
}

type GitUnavailableReason = 'not-found' | 'too-old' | 'probe-failed';

export type TrustedGitResolution =
  | { readonly kind: 'available'; readonly git: TrustedGit }
  | {
      readonly kind: 'unavailable';
      readonly reason: GitUnavailableReason;
      readonly detail: string | null;
    };

export interface ResolveTrustedGitOptions extends GitReadOptions {
  readonly minVersion?: string;
  readonly probeTimeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const STDERR_KEEP_BYTES = 4_096;

let sharedResolution: Promise<TrustedGitResolution> | null = null;

export function resolveTrustedGit(
  options?: ResolveTrustedGitOptions,
): Promise<TrustedGitResolution> {
  if (options !== undefined) return probeTrustedGit(options);
  if (sharedResolution === null) {
    const pending = probeTrustedGit({});
    sharedResolution = pending;
    void pending.then((resolution) => {
      if (resolution.kind !== 'available' && sharedResolution === pending) sharedResolution = null;
    });
  }
  return sharedResolution;
}

async function probeTrustedGit(options: ResolveTrustedGitOptions): Promise<TrustedGitResolution> {
  const setup = gitReadSetup(options);
  if (setup === null) {
    return { kind: 'unavailable', reason: 'probe-failed', detail: 'no empty hooks directory' };
  }
  const { executables, ...settings } = setup;
  const minVersion = options.minVersion ?? MIN_GIT_VERSION;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  let tooOld: string | null = null;
  let probeFailure: string | null = null;
  for (const candidate of executables) {
    const probed = await probeVersion(candidate, settings.env, settings.cwd, timeoutMs);
    if (probed.kind === 'failed') {
      probeFailure ??= `${candidate}: ${probed.detail}`;
      continue;
    }
    if (compareSemver(probed.version, minVersion) < 0) {
      tooOld ??= `${candidate}: ${probed.version} < ${minVersion}`;
      continue;
    }
    return {
      kind: 'available',
      git: { ...settings, executable: candidate, version: probed.version },
    };
  }
  if (tooOld !== null) return { kind: 'unavailable', reason: 'too-old', detail: tooOld };
  if (probeFailure !== null) {
    return { kind: 'unavailable', reason: 'probe-failed', detail: probeFailure };
  }
  return { kind: 'unavailable', reason: 'not-found', detail: null };
}

type VersionProbe =
  | { readonly kind: 'ok'; readonly version: string }
  | { readonly kind: 'failed'; readonly detail: string };

function probeVersion(
  executable: string,
  env: Readonly<NodeJS.ProcessEnv>,
  cwd: string,
  timeoutMs: number,
): Promise<VersionProbe> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ['--version'],
      {
        cwd,
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve({ kind: 'failed', detail: error.message.slice(0, STDERR_KEEP_BYTES) });
          return;
        }
        const version = parseGitVersion(stdout);
        resolve(
          version === null
            ? { kind: 'failed', detail: 'unparseable version' }
            : { kind: 'ok', version },
        );
      },
    );
  });
}
