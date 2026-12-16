import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveDesktopProductName } from '@inkeep/openknowledge-core/constants/product';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type {
  FederatedBrains,
  FederatedRelay,
  FederatedServeOptions,
} from '@inkeep/openknowledge-server/brain-mcp';
import { mainRootOptionLength, optionLength } from '../../main-root-options.ts';
import { markEarlyHandshake, WorkingDirectoryError } from '../../working-directory.ts';

const HANDSHAKE_WAIT_MS = 1_000;
const CLOSE_WAIT_MS = 2_000;

export const EARLY_MCP_FLAGS: ReadonlySet<string> = new Set(['--no-bundle-proxy']);
export const EARLY_MCP_VALUES: readonly string[] = ['--brain', '--brain-id'];

type RelayServer = Parameters<NonNullable<FederatedRelay['attach']>>[0];
type InitializedClient = Parameters<Parameters<NonNullable<RelayServer['onInitialized']>>[0]>[0];
type CallToolResult = NonNullable<Awaited<ReturnType<FederatedRelay['call']>>>;

export type ServeEarlyStdio = (
  brains: FederatedBrains,
  options: FederatedServeOptions,
) => { close(): Promise<void> };

export type EarlyToolError = (
  code: ErrorName,
  message: string,
  retryable?: boolean,
) => CallToolResult;

export interface EarlyStdioIo {
  readonly input?: Pick<NodeJS.ReadableStream, 'once'>;
  readonly output?: { readonly writableLength: number };
  readonly exit?: (code: number | string) => void;
  readonly handshakeMs?: number;
  readonly closeMs?: number;
}

export interface EarlyLaunch {
  readonly start: (
    brains: FederatedBrains & { close(): Promise<void> },
    late: Pick<FederatedServeOptions, 'relay'>,
  ) => Promise<{ close(): Promise<void> }>;
  fail(error: unknown): void;
}

export interface EarlyStdio extends EarlyLaunch {
  readonly handshake: Promise<void>;
  settle(): Promise<void>;
  abandon(error: unknown): Promise<void>;
}

interface Bound {
  readonly brains: FederatedBrains;
  readonly relay: FederatedRelay;
}

export function servesCloudPipe(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): boolean {
  return earlyPipeLaunch(argv, env) !== undefined;
}

function earlyPipeLaunch(argv: readonly string[], env: Record<string, string | undefined>) {
  try {
    resolveDesktopProductName(env);
  } catch {
    return undefined;
  }
  let mcp = false;
  let cwd: string | undefined;
  for (let index = 0; index < argv.length; ) {
    const token = argv[index];
    if (!mcp && token === 'mcp') {
      mcp = true;
      index++;
      continue;
    }
    const step =
      mainRootOptionLength(argv, index) ||
      (mcp ? optionLength(argv, index, EARLY_MCP_FLAGS, EARLY_MCP_VALUES) : 0);
    if (step === 0) return undefined;
    if (token === '--cwd') cwd = argv[index + 1];
    else if (token?.startsWith('--cwd=')) cwd = token.slice('--cwd='.length);
    index += step;
  }
  return mcp ? { env, ...(cwd === undefined ? {} : { startupCwd: physicalCwd(cwd) }) } : undefined;
}

function physicalCwd(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return resolve(cwd);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function waitAtMost(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work.then(() => undefined), elapsed]).finally(() => clearTimeout(timer));
}

export function openEarlyStdio(
  serveStdio: ServeEarlyStdio,
  serve: FederatedServeOptions,
  toolError: EarlyToolError,
  io: EarlyStdioIo = {},
): EarlyStdio {
  const output = io.output ?? process.stdout;
  const exit = io.exit ?? ((code: number | string) => process.exit(code));
  const binding = Promise.withResolvers<Bound>();
  binding.promise.catch(() => undefined);
  const handshake = Promise.withResolvers<void>();
  let released = false;
  let watching = false;
  const release = () => {
    released = true;
    handshake.resolve();
  };
  const releaseWhenFlushed = () => {
    if (!released && output.writableLength !== 0) {
      setTimeout(releaseWhenFlushed, 1);
      return;
    }
    watching = false;
    release();
  };
  const watchFlush = () => {
    if (released || watching) return;
    watching = true;
    setImmediate(releaseWhenFlushed);
  };
  setTimeout(release, io.handshakeMs ?? HANDSHAKE_WAIT_MS).unref();
  let bound: Bound | undefined;
  let failed = false;
  let server: RelayServer | undefined;
  let initialized: { readonly client: InitializedClient } | undefined;
  let forwardInitialized: ((client: InitializedClient) => void) | undefined;
  const brains: FederatedBrains = {
    list: async (options) => (await binding.promise).brains.list(options),
    call: async (target, call) => (await binding.promise).brains.call(target, call),
  };
  const relay: FederatedRelay = {
    withFallback: async (answer) => {
      release();
      const target = await binding.promise;
      return target.relay.withFallback ? target.relay.withFallback(answer) : answer(target.brains);
    },
    call: (call) => {
      release();
      return binding.promise.then(
        (target) => target.relay.call(call),
        (error: unknown) =>
          toolError(
            'mcp-start-failed',
            `OpenKnowledge could not start its tools, so nothing ran: ${reasonOf(error)}`,
          ),
      );
    },
    listTools: async () => {
      if (bound) return bound.relay.listTools?.();
      watchFlush();
      return undefined;
    },
    attach: (attached) => {
      server = attached;
      attached.onInitialized?.((client) => {
        initialized = { client };
        forwardInitialized?.(client);
      });
    },
  };
  const served = serveStdio(brains, { ...serve, listChanged: true, relay });
  (io.input ?? process.stdin).once('end', () => {
    if (!bound && !failed) exit(0);
  });

  const fail = (error: unknown) => {
    if (bound || failed) return;
    failed = true;
    binding.reject(new Error(reasonOf(error)));
  };

  const start: EarlyLaunch['start'] = async (real, late) => {
    Object.assign(brains, real);
    bound = { brains: real, relay: late.relay ?? { call: async () => undefined } };
    bound.relay.attach?.({
      toolListChanged: () => server?.toolListChanged(),
      onInitialized: (listener) => {
        forwardInitialized = listener;
        if (initialized) listener(initialized.client);
      },
    });
    binding.resolve(bound);
    return served;
  };

  const shutdown = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const closeMs = io.closeMs ?? CLOSE_WAIT_MS;
    await waitAtMost(
      new Promise<void>((resolve) => {
        const flushed = () =>
          output.writableLength === 0 ? resolve() : setTimeout(flushed, 1).unref();
        flushed();
      }),
      closeMs,
    );
    await waitAtMost(
      served.close().catch(() => undefined),
      closeMs,
    );
  };

  return {
    handshake: handshake.promise,
    start,
    fail,
    async abandon(error) {
      if (bound) return;
      fail(error);
      await shutdown();
      if (error instanceof WorkingDirectoryError) {
        process.stderr.write(`error: ${error.message}\n`);
        exit(1);
      }
    },
    async settle() {
      if (bound) return;
      const code = process.exitCode ?? 1;
      fail(`the MCP server stopped before they were ready (exit status ${code})`);
      await shutdown();
      exit(code);
    },
  };
}

let early: EarlyStdio | undefined;

export function takeEarlyStdio(): EarlyLaunch | undefined {
  const taken = early;
  early = undefined;
  return taken;
}

export async function answerHandshakeEarly(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<EarlyStdio | undefined> {
  const launch = earlyPipeLaunch(argv, env);
  if (!launch) return undefined;
  const [
    { loadFederatedTools },
    { RUNTIME_VERSION },
    { cloudPipeServeOptions },
    { agentServeOptions },
    { hostKindFor },
    { installDeviceSettings },
  ] = await Promise.all([
    import('@inkeep/openknowledge-server/brain-mcp'),
    import('@inkeep/openknowledge-server/version-constants'),
    import('./pipe-serve.ts'),
    import('./run.ts'),
    import('../../background-host/host/launch.ts'),
    import('../../brain/device-settings-route.ts'),
  ]);
  const { serveFederatedStdio, toolError } = await loadFederatedTools();
  const deviceSettings = await installDeviceSettings(hostKindFor(process.argv[1] ?? ''));
  const opened = openEarlyStdio(
    (brains, options) => serveFederatedStdio(RUNTIME_VERSION, brains, options),
    cloudPipeServeOptions(
      {
        ...agentServeOptions(env),
        ...(deviceSettings ? { deviceSettings } : {}),
      },
      launch,
    ),
    toolError,
  );
  early = opened;
  markEarlyHandshake(opened);
  await opened.handshake;
  return opened;
}
