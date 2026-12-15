import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import {
  BRAIN_SERVER_HTTP_CLOSE_TIMEOUT_MS,
  isLoopbackBindAddress,
} from '@inkeep/openknowledge-core';
import {
  LOCAL_SERVER_RETIRE_PATH,
  SERVER_DIAGNOSTICS_PATH,
} from '@inkeep/openknowledge-core/local-api';
import { createMachineTransitionLog } from '@inkeep/openknowledge-core/machine-transition-log';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import {
  type AcpThreadManager,
  admitDevPageOrigin,
  admitLocalRetireRequest,
  admitRequestSurface,
  attachCollabClientCounter,
  attachIdleShutdown,
  createLocalRetireEndpoint,
  createServerDiagnosticsEndpoint,
  createShellServeMiddleware,
  DESTROY_STEP_TIMEOUT_MS,
  getLogger,
  HEALTH_PROBE_PATH,
  type IdleShutdownHandle,
  type LocalRetireEndpoint,
  markServerLockDraining,
  type PinoLogger,
  publishRetireSecret,
  removeRetireSecret,
  retainServerLock,
  SERVER_TELEMETRY_SHUTDOWN_STEPS,
  type ServerBootTelemetry,
  type ServerExitDetail,
  type ServerExitReason,
  startServerBootTelemetry,
  updateServerLockPort,
  writeHealthResponse,
  writeShutdownReceipt,
} from '@inkeep/openknowledge-server';
import {
  createMachineSkillCatalog,
  type MachineSkillCatalog,
} from '@inkeep/openknowledge-server/machine-skill-catalog';
import type { ListenerAddress } from './agent-threads.ts';
import { fromAppOrigin, grantAppOrigin } from './app-origin-grant.ts';
import type { RunningNodeBrain } from './boot.ts';
import { type CloseStepObserver, createCloseSteps } from './close-steps.ts';
import {
  admitsNativeIngress,
  attachNodeBrain,
  isCollabUpgradePath,
  refuseNativeIngress,
} from './listener.ts';
import type { HostLocalApi } from './local-api.ts';
import {
  NODE_BRAIN_SHELL_BOOTING,
  NODE_BRAIN_SHELL_TRANSITIONS,
  type NodeBrainShellEvent,
  type NodeBrainShellState,
  type NodeBrainShellStep,
  stepNodeBrainShell,
} from './node-brain-shell-machine.ts';
import { createRestartGap, type RestartGap } from './restart-gap.ts';
import { boundShutdown, closeHttpServer, trackHttpConnections } from './shutdown.ts';

export interface NodeBrainShell {
  readonly recordingEnabled?: () => boolean;
  readonly collabClients: () => number;
  readonly machineSkills: MachineSkillCatalog;
  readonly serving: Promise<void>;
  readonly closing: AbortSignal;
  readonly listener?: ListenerAddress;
  restart(): boolean;
}

export function hostHomeDir(options: {
  readonly configHomeDir?: string | undefined;
  readonly skillsHome?: string | undefined;
}): string {
  return options.configHomeDir ?? options.skillsHome ?? homedir();
}

export interface ServeNodeBrainOptions<Brain extends RunningNodeBrain> {
  readonly startedByBackgroundProcess?: boolean;
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly start: (shell: NodeBrainShell) => Promise<Brain>;
  readonly lockDir: string;
  readonly releaseLock: () => void;
  readonly host?: string;
  readonly port?: number;
  readonly anyPortIfUnavailable?: boolean;
  readonly reactShellDistDir?: string;
  readonly devPageOrigin?: string;
  readonly skillsHome?: string;
  readonly onRetireRequested?: () => void;
  readonly onCloseStep?: CloseStepObserver;
  readonly onRestartFailed?: (error: unknown) => void;
  readonly idleShutdownMs?: number | null;
  readonly onIdle?: () => void;
  readonly telemetryBrainDir?: string;
  readonly createAgentThreads?: (brain: Brain, address: () => ListenerAddress) => AcpThreadManager;
  readonly keepaliveGraceMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly createLocalApi?: (brain: Brain, machineSkills: MachineSkillCatalog) => HostLocalApi;
}

export interface ServedNodeBrain<Brain extends RunningNodeBrain> {
  readonly url: string;
  readonly port: number;
  readonly httpServer: Server;
  readonly brain: Brain;
  close(reason?: ServerExitReason, detail?: ServerExitDetail): Promise<void>;
}

function failureCauses(error: unknown): string[] {
  if (error instanceof AggregateError && error.errors.length > 0)
    return error.errors.flatMap(failureCauses);
  return [error instanceof Error ? error.message : String(error)];
}

function phaseFailures(phase: string, error: unknown): string[] {
  return failureCauses(error).map((cause) => `${phase}: ${cause}`);
}

async function shutDownTelemetry(
  log: PinoLogger,
  onCloseStep: CloseStepObserver | undefined,
): Promise<{ errors: unknown[]; phaseErrors: string[] }> {
  const errors: unknown[] = [];
  const phaseErrors: string[] = [];
  const closeSteps = createCloseSteps(onCloseStep);
  for (const [name, step] of SERVER_TELEMETRY_SHUTDOWN_STEPS) {
    try {
      await closeSteps.run(`shell.telemetry.${name}`, step);
    } catch (error) {
      log.warn({ err: error, step: name }, 'Host shutdown step failed');
      errors.push(error);
      phaseErrors.push(...phaseFailures(name, error));
    }
  }
  return { errors, phaseErrors };
}

async function listen(server: Server, port: number, host: string): Promise<void> {
  server.listen(port, host);
  await once(server, 'listening');
}

export async function serveNodeBrain<Brain extends RunningNodeBrain>(
  options: ServeNodeBrainOptions<Brain>,
): Promise<ServedNodeBrain<Brain>> {
  const host = options.host ?? '127.0.0.1';
  if (!isLoopbackBindAddress(host))
    throw new Error('SQLite brains require a loopback bind address.');
  let recording = options.diagnosticsRecord;
  let generation = 1;
  const recordingEnabled = options.startedByBackgroundProcess ? () => recording : undefined;
  const setRecording = (value: boolean) => {
    if (value !== recording) generation++;
    recording = value;
  };
  const telemetry: ServerBootTelemetry | undefined =
    options.telemetryBrainDir === undefined
      ? undefined
      : startServerBootTelemetry(options.telemetryBrainDir, {
          diagnosticsRecord: options.diagnosticsRecord,
          recordingSession: recordingEnabled
            ? () => (recording ? generation : undefined)
            : undefined,
          home: hostHomeDir(options),
          lockDir: options.lockDir,
        });
  try {
    const boot = () =>
      serveStartedNodeBrain(options, host, telemetry, recordingEnabled, setRecording);
    return await (telemetry ? telemetry.runBoot(boot) : boot());
  } catch (error) {
    if (telemetry) {
      await shutDownTelemetry(getLogger('node-brain-shell'), options.onCloseStep);
      createCloseSteps(options.onCloseStep).runSync('shell.crash-capture.uninstall', () =>
        telemetry.uninstallCrashCapture(),
      );
    }
    throw error;
  }
}

async function serveStartedNodeBrain<Brain extends RunningNodeBrain>(
  options: ServeNodeBrainOptions<Brain>,
  host: string,
  telemetry: ServerBootTelemetry | undefined,
  recordingEnabled: (() => boolean) | undefined,
  setRecording: (value: boolean) => void,
): Promise<ServedNodeBrain<Brain>> {
  const { lockDir } = options;
  const log = getLogger('node-brain-shell');
  const closeSteps = createCloseSteps(options.onCloseStep);
  const server = createServer();
  trackHttpConnections(server);
  const collabClients = attachCollabClientCounter(server);
  const machineSkills = createMachineSkillCatalog(hostHomeDir(options));
  const serving = Promise.withResolvers<void>();
  const destroyStepMs = options.shutdownTimeoutMs ?? DESTROY_STEP_TIMEOUT_MS;
  let brainClosing = new AbortController();
  let state: NodeBrainShellState = NODE_BRAIN_SHELL_BOOTING;
  const transitions = createMachineTransitionLog({
    machine: 'node-project-shell',
    transitions: NODE_BRAIN_SHELL_TRANSITIONS,
    logger: log,
  });
  let listening: ListenerAddress | undefined;
  let threads: AcpThreadManager | undefined;
  let attachment: ReturnType<typeof attachNodeBrain> | undefined;
  let localApi: HostLocalApi | undefined;
  let retireEndpoint: LocalRetireEndpoint | undefined;
  let idle: IdleShutdownHandle | undefined;
  let gap: RestartGap | undefined;
  let swapping: Promise<void> | undefined;
  let lockPin: (() => void) | undefined;
  let shutdown: Promise<void> | undefined;
  const isClosing = (): boolean => state.kind === 'closing';
  const address = (): ListenerAddress => {
    if (listening === undefined) throw new Error('The host is not listening yet.');
    return listening;
  };
  const mounted = (): NonNullable<typeof attachment> => {
    if (attachment === undefined) throw new Error('The host has not mounted a brain yet.');
    return attachment;
  };
  const unpinLock = () => {
    const release = lockPin;
    lockPin = undefined;
    release?.();
  };
  const startBrain = async (): Promise<Brain> => {
    brainClosing = new AbortController();
    return options.start({
      collabClients: () => collabClients.getCount(),
      machineSkills,
      recordingEnabled,
      serving: serving.promise,
      closing: brainClosing.signal,
      ...(listening === undefined ? {} : { listener: listening }),
      restart: () => restart(),
    });
  };
  let running: Brain;
  try {
    running = await startBrain();
  } catch (error) {
    collabClients.detach();
    throw error;
  }
  const mount = async (brain: Brain): Promise<void> => {
    threads = options.createAgentThreads?.(brain, address);
    await threads?.init();
    localApi = options.createLocalApi?.(brain, machineSkills);
    if (localApi) brain.bindAccountApi(localApi);
    attachment = attachNodeBrain(server, brain, {
      ...(localApi === undefined ? {} : { localApi }),
      acpThreadManager: threads ?? null,
      ...(options.shutdownTimeoutMs === undefined ? {} : { timeoutMs: options.shutdownTimeoutMs }),
      ...(options.keepaliveGraceMs === undefined
        ? {}
        : { keepaliveGraceMs: options.keepaliveGraceMs }),
    });
  };
  const closeBrain = async (
    step: string,
    listenerCloseDeadline: number | undefined,
  ): Promise<{ errors: unknown[]; phaseErrors: string[] }> => {
    const errors: unknown[] = [];
    const phaseErrors: string[] = [];
    const failed = (phase: string, error: unknown) => {
      errors.push(error);
      phaseErrors.push(...phaseFailures(phase, error));
    };
    const brain = running;
    const closed = { threads, attachment, localApi };
    threads = undefined;
    localApi = undefined;
    try {
      if (closed.threads)
        await boundShutdown(
          closeSteps.run(`${step}.threads.destroy`, closed.threads.destroy.bind(closed.threads)),
          'Agent thread shutdown',
          destroyStepMs,
        );
    } catch (error) {
      failed('acp-threads', error);
    }
    const results = await Promise.allSettled([
      listenerCloseDeadline === undefined
        ? undefined
        : closeSteps.run(`${step}.http.close`, () =>
            closeHttpServer(
              server,
              Math.max(0, Math.floor(listenerCloseDeadline - performance.now())),
            ),
          ),
      closeSteps.run(`${step}.attachment.close`, () => closed.attachment?.close()),
    ]);
    for (const result of results)
      if (result.status === 'rejected') failed('listener-close', result.reason);
    try {
      if (closed.localApi)
        await boundShutdown(
          closeSteps.run(`${step}.local-api.close`, closed.localApi.close.bind(closed.localApi)),
          'Local API mutation drain',
          destroyStepMs,
        );
    } catch (error) {
      failed('local-api', error);
    }
    if (listenerCloseDeadline !== undefined)
      void brain.closed.then(() =>
        closeSteps.runSync(`${step}.lock.release`, () => options.releaseLock()),
      );
    try {
      await closeSteps.run(`${step}.brain.close`, () => brain.close());
    } catch (error) {
      failed('brain-close', error);
    }
    return { errors, phaseErrors };
  };
  const serveOutsideApi = (
    request: IncomingMessage,
    response: ServerResponse,
    content: (miss: () => void) => void,
  ): void => {
    const notFound = () => {
      response.writeHead(404);
      response.end();
    };
    if (!admitRequestSurface(request, response, 'mcp-mount', log)) return;
    if (!shell) content(notFound);
    else
      shell.files(request, response, () => content(() => shell.app(request, response, notFound)));
  };
  const route = (request: IncomingMessage, response: ServerResponse): void => {
    const brain = mounted();
    brain.middleware(request, response, () =>
      serveOutsideApi(request, response, (miss) => brain.serveContent(request, response, miss)),
    );
  };
  const gapRoutes = (): Parameters<typeof createRestartGap>[0] => {
    const replaced = localApi;
    return {
      ownsLocal: (path) => replaced?.owns(path) === true,
      brainMcpPath: running.brainMcpPath,
      outsideApi: (request, response) =>
        serveOutsideApi(request, response, (miss) => {
          if (admitsNativeIngress(request)) miss();
          else refuseNativeIngress(request, response, log, 'content-asset-gate', 'mcp-mount');
        }),
    };
  };
  const swap = async (): Promise<void> => {
    const startedAt = performance.now();
    const replaced = { serverInstanceId: running.serverInstanceId, brainId: running.brainId };
    log.info({ replaced }, 'Import again is replacing the brain');
    brainClosing.abort();
    const teardown = await closeBrain('shell.import-again', undefined);
    if (teardown.errors.length > 0)
      throw new AggregateError(
        teardown.errors,
        `The brain did not close for Import again: ${teardown.phaseErrors.join('; ')}`,
      );
    if (isClosing()) return;
    running = await startBrain();
    unpinLock();
    if (isClosing()) return;
    await mount(running);
    gap?.release(route);
    gap = undefined;
    log.info(
      {
        durationMs: Math.round(performance.now() - startedAt),
        replaced,
        serverInstanceId: running.serverInstanceId,
        brainId: running.brainId,
      },
      'Import again replaced the brain',
    );
  };
  const importAgain = (): void => {
    gap = createRestartGap(gapRoutes());
    lockPin = retainServerLock(lockDir);
    const swapped = swap();
    swapping = swapped;
    swapped.then(
      () => {
        swapping = undefined;
        send({ kind: 'import-again-finished' });
      },
      async (error: unknown) => {
        swapping = undefined;
        if (send({ kind: 'import-again-failed' }).kind !== 'move') {
          log.info({ err: error }, 'Import again stopped because the server closed');
          return;
        }
        log.error({ err: error }, 'Import again could not open the brain, so the server closed');
        await close().catch((closeError: unknown) =>
          log.error({ err: closeError }, 'The server did not close after Import again failed'),
        );
        options.onRestartFailed?.(error);
      },
    );
  };
  const send = (event: NodeBrainShellEvent): NodeBrainShellStep => {
    const from = state;
    const { step, next } = stepNodeBrainShell(from, event);
    if (step.kind === 'refuse') transitions.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return step;
    state = next;
    transitions.moved(event.kind, from.kind, next.kind);
    return step;
  };
  const restart = (): boolean => {
    if (send({ kind: 'import-again-requested' }).kind === 'move') importAgain();
    return state.kind === 'importing-again';
  };
  let forgetDevPageOrigin: (() => void) | undefined;
  const close = (reason: ServerExitReason = 'unspecified', detail: ServerExitDetail = {}) => {
    shutdown ??= (async () => {
      const listenerCloseDeadline =
        performance.now() + (options.shutdownTimeoutMs ?? BRAIN_SERVER_HTTP_CLOSE_TIMEOUT_MS);
      log.info(
        { reason, signal: detail.signal ?? null, pid: process.pid, lockDir },
        `[server] shutdown initiated (${reason})`,
      );
      closeSteps.runSync('shell.admission.drain', () => {
        send({ kind: 'close-requested' });
      });
      const booted = state.kind === 'closing' && state.booted;
      closeSteps.runSync('shell.closing.signal', () => brainClosing.abort());
      closeSteps.runSync('shell.idle.detach', () => idle?.detach());
      closeSteps.runSync('shell.collab-counter.detach', () => collabClients.detach());
      closeSteps.runSync('shell.lock.drain', () => {
        unpinLock();
        markServerLockDraining(lockDir);
      });
      closeSteps.runSync('shell.restart-gap.refuse', () => gap?.refuse());
      await swapping?.catch(() => undefined);
      closeSteps.runSync('shell.lock.redrain', () => markServerLockDraining(lockDir));
      gap = undefined;
      const { errors, phaseErrors } = await closeBrain('shell', listenerCloseDeadline);
      closeSteps.runSync('shell.dev-page-origin.forget', () => forgetDevPageOrigin?.());
      if (telemetry && booted) {
        const teardown = await shutDownTelemetry(log, options.onCloseStep);
        errors.push(...teardown.errors);
        phaseErrors.push(...teardown.phaseErrors);
      }
      try {
        if (retireEndpoint) {
          try {
            if (retireEndpoint.requested)
              await closeSteps.run('shell.retire-receipt.write', () =>
                writeShutdownReceipt(lockDir, { phaseErrors }),
              );
          } finally {
            await closeSteps.run('shell.retire-secret.remove', () => removeRetireSecret(lockDir));
          }
        }
      } finally {
        if (booted)
          closeSteps.runSync('shell.crash-capture.uninstall', () =>
            telemetry?.uninstallCrashCapture(),
          );
      }
      if (errors.length) throw new AggregateError(errors, 'SQLite shutdown failed');
    })();
    return shutdown;
  };
  const shellDir = options.reactShellDistDir;
  const shell = shellDir
    ? {
        files: createShellServeMiddleware(shellDir, { single: false }),
        app: createShellServeMiddleware(shellDir),
      }
    : undefined;
  try {
    const onRetireRequested = options.onRetireRequested;
    const secret = onRetireRequested ? await publishRetireSecret(lockDir) : undefined;
    const diagnosticsEndpoint =
      secret && recordingEnabled
        ? createServerDiagnosticsEndpoint(secret, setRecording)
        : undefined;
    if (onRetireRequested && secret)
      retireEndpoint = createLocalRetireEndpoint({
        secret,
        onAccepted: onRetireRequested,
      });
    const retire = retireEndpoint;
    await mount(running);
    server.prependListener('upgrade', (request, socket) => {
      if (gap !== undefined || isClosing()) {
        socket.destroy();
        return;
      }
      if (
        !isCollabUpgradePath(request.url?.split('?')[0]) &&
        !mounted().holdsClosingRefusal(socket)
      )
        socket.destroy();
    });
    server.on('request', (request, response) => {
      if (mounted().consumedByClosingRefusal(request)) return;
      const path = request.url?.split('?')[0] ?? '';
      if (path === HEALTH_PROBE_PATH) {
        if (fromAppOrigin(request)) grantAppOrigin(response);
        writeHealthResponse(request, response);
        return;
      }
      if (diagnosticsEndpoint && path === SERVER_DIAGNOSTICS_PATH) {
        if (isClosing()) {
          response.writeHead(404).end();
          return;
        }
        void diagnosticsEndpoint(request, response).catch((error: unknown) => {
          log.warn({ err: error, route: SERVER_DIAGNOSTICS_PATH }, 'The recording request failed');
          response.destroy();
        });
        return;
      }
      if (retire && path === LOCAL_SERVER_RETIRE_PATH) {
        if (!admitLocalRetireRequest(request, response)) return;
        void retire.handle(request, response).catch((error: unknown) => {
          log.warn({ err: error, route: LOCAL_SERVER_RETIRE_PATH }, 'The stop request failed');
          response.destroy();
        });
        return;
      }
      if (gap !== undefined) {
        if (mounted().refuseMismatchedBrain(request, response, running.brainId)) return;
        gap.hold(request, response);
        return;
      }
      route(request, response);
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    try {
      await listen(server, options.port ?? 0, host);
    } catch (error) {
      if (options.anyPortIfUnavailable !== true) throw error;
      log.info(
        { event: 'server-port-unavailable', port: options.port, host, lockDir, err: error },
        'The requested port could not be bound, so the server listens on a new port',
      );
      await listen(server, 0, host);
    }
    const listener = server.address();
    if (!listener || typeof listener === 'string') throw new Error('Expected a TCP listener');
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${listener.port}`;
    listening = { url, port: listener.port };
    if (options.devPageOrigin !== undefined)
      forgetDevPageOrigin = admitDevPageOrigin(listener.port, options.devPageOrigin);
    updateServerLockPort(lockDir, listener.port, url);
    log.info(
      {
        event: 'server-listening',
        pid: process.pid,
        port: listener.port,
        host,
        url,
        lockDir,
      },
      `[boot] listening on ${url}`,
    );
    const { idleShutdownMs, onIdle } = options;
    if (idleShutdownMs !== undefined && idleShutdownMs !== null && onIdle)
      idle = attachIdleShutdown({
        httpServer: server,
        counter: collabClients,
        thresholdMs: idleShutdownMs,
        log,
        onShutdown: onIdle,
      });
    send({ kind: 'listening' });
    serving.resolve();
    return {
      url,
      port: listener.port,
      httpServer: server,
      get brain() {
        return running;
      },
      close,
    };
  } catch (error) {
    console.error(error);
    await close();
    throw error;
  }
}
