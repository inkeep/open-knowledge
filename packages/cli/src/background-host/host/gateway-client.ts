import {
  type BackgroundHostPaths,
  type ControlClientKind,
  GATEWAY_DISCOVERY_VERSION,
  inspectGatewayDiscovery,
  inspectLiveGateway,
  type LiveGatewayState,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import { earlierBackgroundProcessAdvice } from '../../brain/running-product.ts';
import type { LaunchedHost } from './launch.ts';

export const GATEWAY_START_WAIT_MS = 6_000;
export const ENDING_WAIT_MS = 10_000;
const WAIT_STEP_MS = 150;

export interface LiveGateway {
  readonly url: string;
  readonly token: string;
  readonly version: string | undefined;
  readonly host: 'app' | 'cli';
}

type GatewayStartFailure =
  | 'too-new'
  | 'older'
  | 'not-started'
  | 'refused'
  | 'update-installing'
  | 'still-ending'
  | 'blocked';

export type GatewayStart =
  | { readonly kind: 'live'; readonly gateway: LiveGateway }
  | {
      readonly kind: 'failed';
      readonly code: GatewayStartFailure;
      readonly cause: string;
    };

export type GatewayClientStart =
  | (Extract<GatewayStart, { kind: 'live' }> & { readonly launchRequested: boolean })
  | Extract<GatewayStart, { kind: 'failed' }>;

export interface GatewayClientOptions {
  readonly paths: BackgroundHostPaths;
  readonly productName: string;
  readonly version: string;
  readonly client: ControlClientKind;
  readonly launch: () => LaunchedHost | undefined;
  readonly waitMs?: number;
  readonly endingWaitMs?: number;
  readonly onLive?: (gateway: LiveGateway) => void;
}

export interface GatewayClient {
  live(): Promise<LiveGateway | null>;
  start(): Promise<GatewayClientStart>;
}

export function createGatewayClient(options: GatewayClientOptions): GatewayClient {
  const waitMs = options.waitMs ?? GATEWAY_START_WAIT_MS;
  const endingWaitMs = options.endingWaitMs ?? ENDING_WAIT_MS;
  let launching: Promise<GatewayStart> | undefined;

  const blocked = (): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'blocked',
    cause: `An agent sandbox refused the connection to ${options.productName} on this computer.`,
  });
  const inspect = () =>
    inspectLiveGateway(options.paths, {
      client: options.client,
      version: options.version,
      timeoutMs: 1_000,
      lock: { assess: assessLockHolder, holds: verdictHoldsLock },
    });
  const adopt = ({ discovery, token }: Extract<LiveGatewayState, { kind: 'live' }>) => {
    const gateway: LiveGateway = {
      url: discovery.url,
      token,
      version: discovery.runtimeVersion,
      host: discovery.host,
    };
    options.onLive?.(gateway);
    return gateway;
  };
  const older = ({
    pid,
  }: Extract<LiveGatewayState, { kind: 'older' }>): Extract<GatewayStart, { kind: 'failed' }> => ({
    kind: 'failed',
    code: 'older',
    cause: `The ${options.productName} background process (pid ${pid}) is older than this CLI, so nothing ran. ${earlierBackgroundProcessAdvice()}`,
  });
  const live = async (): Promise<LiveGateway | null> => {
    const state = await inspect();
    return state.kind === 'live' ? adopt(state) : null;
  };

  const start = async (): Promise<GatewayClientStart> => {
    const state = await inspect();
    switch (state.kind) {
      case 'live':
        return { kind: 'live', gateway: adopt(state), launchRequested: false };
      case 'blocked':
        return blocked();
      case 'older':
        return older(state);
      case 'stopping':
      case 'none':
        break;
      default:
        state satisfies never;
    }
    const listed = inspectGatewayDiscovery(options.paths);
    if (listed.kind === 'too-new')
      return {
        kind: 'failed',
        code: 'too-new',
        cause: `A newer background process (pid ${listed.pid}) is running and writes discovery format ${listed.version}; this agent session reads format ${GATEWAY_DISCOVERY_VERSION}. Restart the agent session to use it.`,
      };
    const launchRequested = launching === undefined;
    launching ??= launchAndWait(state.kind === 'stopping' ? state.pid : null).finally(() => {
      launching = undefined;
    });
    const result = await launching;
    return result.kind === 'live' ? { ...result, launchRequested } : result;
  };

  const failed = (cause: string): GatewayStart => ({ kind: 'failed', code: 'not-started', cause });
  const details = `Details: ${options.paths.logPath}`;
  const notStarted = (logLine: string) =>
    failed(
      `${options.productName} didn't start within ${Math.round(waitMs / 1000)} seconds. ${logLine}`,
    );

  const launchAndWait = async (stoppingPid: number | null): Promise<GatewayStart> => {
    if (stoppingPid !== null && !(await waitForProcessExit(stoppingPid, Date.now() + endingWaitMs)))
      return {
        kind: 'failed',
        code: 'still-ending',
        cause: `${options.productName} was still ending after ${Math.round(endingWaitMs / 1000)} seconds, so the call was not sent to it. Try again in a moment.`,
      };
    const launched = options.launch();
    const deadline = Date.now() + waitMs;
    if (launched?.refused !== undefined)
      return {
        kind: 'failed',
        code: launched.updateInstalling === true ? 'update-installing' : 'refused',
        cause: launched.refused,
      };
    const logLine = () => {
      const unwritten = launched?.logWriteError();
      return unwritten === undefined ? details : `Its log could not be written: ${unwritten}.`;
    };
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      const state = await inspect();
      if (state.kind === 'blocked') return blocked();
      if (state.kind === 'older') return older(state);
      if (state.kind === 'live') return { kind: 'live', gateway: adopt(state) };
      const failure = launched?.failure();
      if (failure !== undefined) return failed(`${failure} ${logLine()}`);
      if (Date.now() >= deadline) return notStarted(logLine());
    }
  };

  return { live, start };
}
