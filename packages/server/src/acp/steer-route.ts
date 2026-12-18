import type { ContentBlock, InitializeResponse } from '@agentclientprotocol/sdk';
import type { SteerMode } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { compareAppVersions } from '@inkeep/openknowledge-core/cloud-constants';
import type { AgentCapabilities } from './new-chat-settings/agent-capabilities/index.ts';

export type SteerRoute = 'steering-extension' | 'concurrent-prompt' | 'cancel-and-resend';

const STEERING_METHOD = '_session/steering';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const STEERING_LIFECYCLE_SINCE: Readonly<Record<string, string>> = {
  '@agentclientprotocol/claude-agent-acp': '0.65.0',
  '@agentclientprotocol/codex-acp': '2.4.0',
};

function honoursSteeringLifecycle(init: InitializeResponse): boolean {
  const info = init.agentInfo;
  if (info === null || info === undefined) return true;
  const floor = STEERING_LIFECYCLE_SINCE[info.name];
  if (floor === undefined) return true;
  const order = compareAppVersions(info.version, floor);
  return order !== null && order >= 0;
}

function advertisesSteering(init: InitializeResponse): boolean {
  const meta: unknown = init._meta;
  if (!isRecord(meta)) return false;
  return (
    isRecord(meta.steering) && meta.steering.supported === true && honoursSteeringLifecycle(init)
  );
}

export function steerRouteFor(
  init: InitializeResponse | null,
  declared: AgentCapabilities['steering'],
): SteerRoute {
  if (init === null) return 'cancel-and-resend';
  if (advertisesSteering(init)) return 'steering-extension';
  return declared ?? 'cancel-and-resend';
}

export function steerModeOf(route: SteerRoute): SteerMode {
  return route === 'cancel-and-resend' ? 'stop-and-send' : 'into-turn';
}

export type SteeringOutcome =
  | { readonly kind: 'delivered' }
  | {
      readonly kind: 'returned';
      readonly why: 'prompt-required' | 'failed' | 'rejected' | 'unrecognised' | 'unanswered';
      readonly detail?: string;
    };

interface SteeringParams {
  readonly sessionId: string;
  readonly prompt: readonly ContentBlock[];
  readonly _meta: { readonly steering: { readonly idleBehavior: 'promptRequired' } };
}

function steeringOutcome(result: unknown): SteeringOutcome {
  const outcome = isRecord(result) ? result.outcome : undefined;
  if (outcome === 'injected' || outcome === 'startedNewTurn') return { kind: 'delivered' };
  if (outcome === 'promptRequired') return { kind: 'returned', why: 'prompt-required' };
  if (outcome === 'failed') return { kind: 'returned', why: 'failed' };
  return { kind: 'returned', why: 'unrecognised' };
}

export function requestSteering(
  agent: { request<Res, Params>(method: string, params: Params): Promise<Res> },
  sessionId: string,
  prompt: readonly ContentBlock[],
): Promise<SteeringOutcome> {
  let sent: Promise<unknown>;
  try {
    sent = agent.request<unknown, SteeringParams>(STEERING_METHOD, {
      sessionId,
      prompt,
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    });
  } catch (err) {
    sent = Promise.reject(err);
  }
  return sent.then(
    steeringOutcome,
    (err: unknown): SteeringOutcome => ({
      kind: 'returned',
      why: 'rejected',
      detail: err instanceof Error ? err.message : String(err),
    }),
  );
}
