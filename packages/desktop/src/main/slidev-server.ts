import { type ChildProcess, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createServer } from 'node:net';
import { augmentAgentSpawnPath } from '@inkeep/openknowledge-core';
import { isProgramLookupSwitch } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { z } from 'zod';
import {
  composeOkChildEnv,
  hasNoResolvableOkHome,
  type OkManagedBinDirsOptions,
  okChildEnvOptionsFromProcess,
  okPathDelimiter,
} from '../shared/ok-child-env.ts';
import { windowsPathKey } from '../shared/windows-env.ts';
import { getLogger } from './desktop-logger.ts';

export type SlidevDeckCheck =
  | { readonly digest: string; readonly admitted: true }
  | { readonly digest: string; readonly admitted: false; readonly sourceIndex: number };

export interface SlidevProcess {
  onExit(cb: (code: number | null) => void): void;
  onDeckCheck(cb: (check: SlidevDeckCheck) => void): () => void;
  signal(signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  isAlive(): boolean;
  readonly pid: number | undefined;
  readonly spawnError?: NodeJS.ErrnoException | undefined;
  readonly failureOutput?: string;
  readonly listenerPort?: number;
  readonly deckCheck?: SlidevDeckCheck;
}

export type ReadinessProbe = { reachable: false } | { reachable: true; hasVersionMeta: boolean };

export type SlidevStartFailure =
  | 'spawn-error'
  | 'port-error'
  | 'exited-early'
  | 'timeout'
  | 'unsupported-server';

export type StartSlidevResult =
  | { ok: true; port: number; process: SlidevProcess }
  | { ok: false; reason: SlidevStartFailure }
  | { ok: false; reason: 'refused'; sourceIndex: number };

export interface StartSlidevDeps {
  findFreePort(): Promise<number>;
  spawnSlidev(port: number): SlidevProcess;
  probeReady(port: number): Promise<ReadinessProbe>;
  now(): number;
  delay(ms: number): Promise<void>;
  onSpawned?(process: SlidevProcess): void;
  timeoutMs?: number;
  pollIntervalMs?: number;
  portFromProcess?: boolean;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

function logSlidevFailure(event: string, err: unknown): void {
  getLogger('slidev-server').warn(
    { event, code: (err as NodeJS.ErrnoException | null)?.code ?? null, err },
    'slidev server failure',
  );
}

export async function startSlidevServer(deps: StartSlidevDeps): Promise<StartSlidevResult> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  let port: number;
  let child: SlidevProcess;
  try {
    port = await deps.findFreePort();
  } catch (err) {
    logSlidevFailure('slides-port-error', err);
    return { ok: false, reason: 'port-error' };
  }
  try {
    child = deps.spawnSlidev(port);
  } catch (err) {
    logSlidevFailure('slides-spawn-error', err);
    return { ok: false, reason: 'spawn-error' };
  }
  deps.onSpawned?.(child);

  let exited = false;
  child.onExit(() => {
    exited = true;
  });

  const cleanupFailedStart = async () => {
    try {
      await child.signal('SIGKILL');
    } catch (err) {
      logSlidevFailure('slides-cleanup-error', err);
    }
  };

  const refusal = async (): Promise<StartSlidevResult | undefined> => {
    const check = child.deckCheck;
    if (check === undefined || check.admitted) return undefined;
    await cleanupFailedStart();
    return { ok: false, reason: 'refused', sourceIndex: check.sourceIndex };
  };

  const deadline = deps.now() + timeoutMs;
  while (true) {
    const refused = await refusal();
    if (refused) return refused;
    if (exited) {
      if (child.spawnError !== undefined) return { ok: false, reason: 'spawn-error' };
      return { ok: false, reason: 'exited-early' };
    }
    if (deps.portFromProcess && child.listenerPort) port = child.listenerPort;
    const probe =
      deps.portFromProcess && !child.listenerPort
        ? { reachable: false as const }
        : await deps.probeReady(port);
    const refusedDuringProbe = await refusal();
    if (refusedDuringProbe) return refusedDuringProbe;
    if (exited) {
      if (child.spawnError !== undefined) return { ok: false, reason: 'spawn-error' };
      return { ok: false, reason: 'exited-early' };
    }
    if (probe.reachable) {
      if (probe.hasVersionMeta) return { ok: true, port, process: child };
      await cleanupFailedStart();
      return { ok: false, reason: 'unsupported-server' };
    }
    if (deps.now() >= deadline) {
      await cleanupFailedStart();
      return { ok: false, reason: 'timeout' };
    }
    await deps.delay(pollIntervalMs);
  }
}

export function findFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close();
        rejectPort(new Error('could not resolve a free port'));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
  });
}

const SLIDEV_VERSION_META_RE = /<meta[^>]*slidev:version/i;

const PROBE_TIMEOUT_MS = 2_000;

export async function probeSlidevReady(
  port: number,
  compilerToken: string,
): Promise<ReadinessProbe> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { 'openknowledge-slidev-compiler': compilerToken },
    });
    if (!res.ok) return { reachable: false };
    const html = await res.text();
    return { reachable: true, hasVersionMeta: SLIDEV_VERSION_META_RE.test(html) };
  } catch {
    return { reachable: false };
  }
}

export interface SlidevSpawnConfig {
  readonly docPath: string;
  readonly projectRoot: string;
  readonly nodeExecutable: string;
  readonly runnerScript: string;
  readonly payloadRoot: string;
  readonly compilerToken: string;
  readonly previewPreset: 'default' | 'none';
}

export interface SlidevInvocation {
  readonly file: string;
  readonly args: readonly string[];
}

export function buildSlidevInvocation(config: SlidevSpawnConfig, port: number): SlidevInvocation {
  return {
    file: config.nodeExecutable,
    args: [
      config.runnerScript,
      config.docPath,
      '--payload',
      config.payloadRoot,
      '--port',
      String(port),
    ],
  };
}

export interface SignalSlidevChildDeps {
  readonly platform?: NodeJS.Platform;
  readonly killWindowsTree?: (pid: number) => Promise<void>;
  readonly timeoutMs?: number;
}

const WINDOWS_TREE_KILL_TIMEOUT_MS = 5_000;

function taskkillWindowsTree(pid: number, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => {
      killer.kill();
      settle(new Error('taskkill timed out'));
    }, timeoutMs);
    timer.unref();
    killer.once('error', (error) => settle(error));
    killer.once('exit', (code) => {
      if (code === 0) settle();
      else settle(new Error(`taskkill exited with status ${code ?? 'unknown'}`));
    });
  });
}

function hasRecordedTermination(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function signalSlidevChild(
  child: ChildProcess,
  sig: 'SIGTERM' | 'SIGKILL',
  deps: SignalSlidevChildDeps = {},
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve();
  if ((deps.platform ?? process.platform) === 'win32') {
    const timeoutMs = deps.timeoutMs ?? WINDOWS_TREE_KILL_TIMEOUT_MS;
    const killTree = deps.killWindowsTree ?? ((treePid) => taskkillWindowsTree(treePid, timeoutMs));
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err !== undefined) {
          getLogger('slidev-server').warn(
            { event: 'slides-tree-kill-failed', pid, signal: sig, err },
            'slidev server failure',
          );
        }
        resolve();
      };
      const timer = setTimeout(() => finish(new Error('taskkill timed out')), timeoutMs);
      timer.unref();
      void Promise.resolve()
        .then(() => {
          if (hasRecordedTermination(child)) return;
          return killTree(pid);
        })
        .then(
          () => finish(),
          (err: unknown) => finish(err),
        );
    });
  }
  if (hasRecordedTermination(child)) return Promise.resolve();
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {}
  }
  return Promise.resolve();
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function composeSlidevSpawnEnv(
  parentEnv: Record<string, string | undefined>,
  options: OkManagedBinDirsOptions,
  isDirSync: (dir: string) => boolean = isDir,
): Record<string, string> {
  const env = composeOkChildEnv(parentEnv, options);
  const homeDir = options.home;
  if (!homeDir) {
    if (hasNoResolvableOkHome(options)) {
      getLogger('slidev-server').warn(
        { event: 'slides-no-ok-managed-home', platform: options.platform },
        'Slidev child has no resolvable home directory',
      );
    }
    return env;
  }
  const pathKey = windowsPathKey(env);
  env[pathKey] = augmentAgentSpawnPath(env[pathKey], {
    platform: options.platform,
    homeDir,
    isDir: isDirSync,
    delimiter: okPathDelimiter(options.platform),
  });
  return env;
}

export function slidevSpawnEnv(
  options: OkManagedBinDirsOptions = okChildEnvOptionsFromProcess(),
): NodeJS.ProcessEnv {
  return composeSlidevSpawnEnv(process.env, options);
}

const DeckCheckMessageSchema = z.strictObject({
  type: z.literal('ok-slidev-checked/1'),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  refusal: z.strictObject({ sourceIndex: z.number().int().nonnegative() }).nullable(),
});

export function slidevDeckCheck(message: unknown): SlidevDeckCheck | undefined {
  const parsed = DeckCheckMessageSchema.safeParse(message);
  if (!parsed.success) return undefined;
  const { digest, refusal } = parsed.data;
  return refusal === null
    ? { digest, admitted: true }
    : { digest, admitted: false, sourceIndex: refusal.sourceIndex };
}

export function adaptSlidevChild(
  child: ChildProcess,
  output?: () => string,
  listener?: () => number | undefined,
): SlidevProcess {
  let alive = true;
  let deckCheck: SlidevDeckCheck | undefined;
  const deckCheckListeners = new Set<(check: SlidevDeckCheck) => void>();
  child.on('message', (message: unknown) => {
    const check = slidevDeckCheck(message);
    if (!check) return;
    deckCheck = check;
    for (const notify of deckCheckListeners) notify(check);
  });
  let spawnError: NodeJS.ErrnoException | undefined;
  child.on('exit', () => {
    alive = false;
  });
  child.on('error', (err: NodeJS.ErrnoException) => {
    if (child.pid === undefined) {
      alive = false;
      spawnError = err;
    }
    logSlidevFailure('slides-child-error', err);
  });
  return {
    onExit: (cb) => {
      let reported = false;
      const report = (code: number | null) => {
        if (reported) return;
        reported = true;
        cb(code);
      };
      child.on('exit', (code) => report(code));
      child.on('error', () => {
        if (child.pid === undefined) report(null);
      });
    },
    get spawnError() {
      return spawnError;
    },
    onDeckCheck: (cb) => {
      deckCheckListeners.add(cb);
      return () => deckCheckListeners.delete(cb);
    },
    get deckCheck() {
      return deckCheck;
    },
    get failureOutput() {
      return output?.();
    },
    get listenerPort() {
      return listener?.();
    },
    signal: (sig) => signalSlidevChild(child, sig),
    isAlive: () => alive,
    get pid() {
      return child.pid;
    },
  };
}

const BUNDLED_COMPILER_ENV_KEY =
  /^(PATH|Path|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR|SystemRoot|SYSTEMROOT|COMSPEC|LANG|LC_[A-Z_]+)$/;

export function bundledCompilerEnv(
  parentEnv: NodeJS.ProcessEnv,
  config: Pick<SlidevSpawnConfig, 'compilerToken' | 'previewPreset'>,
): NodeJS.ProcessEnv {
  return Object.fromEntries([
    ...Object.entries(parentEnv).filter(
      ([key]) => BUNDLED_COMPILER_ENV_KEY.test(key) || isProgramLookupSwitch(key),
    ),
    ['ELECTRON_RUN_AS_NODE', '1'],
    ['OK_SLIDEV_COMPILER_TOKEN', config.compilerToken],
    ['OK_SLIDEV_PRESET', config.previewPreset],
  ]);
}

export function realSpawnSlidev(config: SlidevSpawnConfig, port: number): SlidevProcess {
  let output = '';
  let listenerPort: number | undefined;
  const invocation = buildSlidevInvocation(config, port);
  const child = spawn(invocation.file, [...invocation.args], {
    cwd: config.projectRoot,
    env: bundledCompilerEnv(slidevSpawnEnv(), config),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-16_384);
    output = output.replaceAll(config.compilerToken, '<redacted>');
  });
  child.on('message', (message: unknown) => {
    if (
      listenerPort !== undefined ||
      !message ||
      typeof message !== 'object' ||
      !('type' in message) ||
      message.type !== 'ok-slidev-listening/1' ||
      !('port' in message) ||
      typeof message.port !== 'number' ||
      !Number.isInteger(message.port) ||
      message.port < 1 ||
      message.port > 65535
    )
      return;
    listenerPort = message.port;
  });
  return adaptSlidevChild(
    child,
    () => output,
    () => listenerPort,
  );
}
