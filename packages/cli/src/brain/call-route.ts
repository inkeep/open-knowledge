import type { GatewayIdentity } from '@inkeep/openknowledge-core/server';
import {
  isAccountApiTool,
  isBrainHostedOp,
  isServableBrainHostedCall,
  isServableLocalOnlyCall,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import {
  BRAIN_SELECTOR,
  BRAINS_TOOL,
  type CallToolResult,
  type FederatedBrain,
  type FederatedBrains,
  resolveFederated,
  type ToolError,
  toolError,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { isLocalPathUpload } from './is-local-path-upload.ts';
import { refusesToolInput } from './output.ts';
import { backgroundProcessRestartAdvice, brainCliProduct } from './running-product.ts';

export type CallRoute =
  | { readonly kind: 'direct' }
  | { readonly kind: 'start' }
  | { readonly kind: 'refused'; readonly error: ToolError };

export type BrainPlace =
  | { readonly kind: 'local'; readonly callerOpens: boolean }
  | { readonly kind: 'cloud' }
  | { readonly kind: 'unsettled' }
  | { readonly kind: 'refused'; readonly error: ToolError };

export type CallNeed =
  | { readonly kind: 'settings-on-this-computer' }
  | { readonly kind: 'answered-by-caller' }
  | { readonly kind: 'brain-list' }
  | { readonly kind: 'cloud-account' }
  | { readonly kind: 'brain'; readonly place: BrainPlace; readonly sendsFilePath: boolean }
  | { readonly kind: 'unlisted' };

export interface SavedSignIn {
  readonly app: boolean;
}

const DIRECT: CallRoute = { kind: 'direct' };
const START: CallRoute = { kind: 'start' };

function brainRoute(place: BrainPlace, sendsFilePath: boolean, signedIn: SavedSignIn): CallRoute {
  switch (place.kind) {
    case 'refused':
      return place;
    case 'local':
      return place.callerOpens ? DIRECT : START;
    case 'cloud':
      return sendsFilePath || signedIn.app ? START : DIRECT;
    case 'unsettled':
      return signedIn.app ? START : DIRECT;
  }
}

export function routeCall(need: CallNeed, signedIn: SavedSignIn): CallRoute {
  switch (need.kind) {
    case 'answered-by-caller':
      return DIRECT;
    case 'brain-list':
    case 'cloud-account':
      return signedIn.app ? START : DIRECT;
    case 'brain':
      return brainRoute(need.place, need.sendsFilePath, signedIn);
    case 'settings-on-this-computer':
    case 'unlisted':
      return START;
  }
}

const REFUSED_EITHER_WAY: ReadonlySet<string> = new Set([
  'ambiguous-brain',
  'brain-required',
  'invalid-brain',
]);

export interface MarksCloudUnchecked {
  cloudUnchecked?(error: ToolError): boolean;
}

export async function placeOf(
  brains: FederatedBrains & MarksCloudUnchecked,
  selector: string | undefined,
  callerOpens: (brain: FederatedBrain) => Promise<boolean> = async () => true,
): Promise<BrainPlace> {
  let resolved: Awaited<ReturnType<typeof resolveFederated>>;
  try {
    resolved = await resolveFederated(brains, selector);
  } catch {
    return { kind: 'unsettled' };
  }
  if (resolved.ok)
    return resolved.project.id.startsWith('cloud:')
      ? { kind: 'cloud' }
      : { kind: 'local', callerOpens: await callerOpens(resolved.project) };
  return REFUSED_EITHER_WAY.has(resolved.error.code) &&
    brains.cloudUnchecked?.(resolved.error) !== true
    ? { kind: 'refused', error: resolved.error }
    : { kind: 'unsettled' };
}

const BRAIN_TOOLS: ReadonlySet<string> = new Set(
  brainToolDefinitions()
    .map((definition) => definition.name)
    .filter((name) => name !== BRAINS_TOOL),
);

function isBrainsTool(tool: string): boolean {
  return tool === BRAINS_TOOL;
}

export function servedByBrain(call: CallToRoute): boolean {
  return BRAIN_TOOLS.has(call.tool) || isBrainHostedOp(call.tool, call.arguments);
}

export function listsBrains(call: CallToRoute): boolean {
  const op = call.arguments.op;
  return (
    isBrainsTool(call.tool) &&
    (op === undefined ||
      (typeof op === 'object' && op !== null && 'kind' in op && op.kind === 'list'))
  );
}

export function selectorOf(args: Record<string, unknown>): string | undefined {
  const selector = args[BRAIN_SELECTOR];
  return typeof selector === 'string' ? selector : undefined;
}

export interface CallToRoute {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
}

export async function agentCallNeed(
  call: CallToRoute,
  facts: {
    readonly settingsOnThisComputer: boolean;
    readonly cloudOnly: boolean;
    readonly place: (selector: string | undefined) => Promise<BrainPlace>;
  },
): Promise<CallNeed> {
  if (facts.settingsOnThisComputer) return { kind: 'settings-on-this-computer' };
  if (facts.cloudOnly) return { kind: 'answered-by-caller' };
  if (listsBrains(call)) return { kind: 'brain-list' };
  if (!servedByBrain(call)) return { kind: 'unlisted' };
  return {
    kind: 'brain',
    place: await facts.place(selectorOf(call.arguments)),
    sendsFilePath: isLocalPathUpload(call.tool, call.arguments),
  };
}

export async function terminalCallNeed(
  call: CallToRoute,
  facts: {
    readonly settingsOnThisComputer: boolean;
    readonly cloudApi: boolean;
    readonly cloudAccount: boolean;
    readonly selector: string | undefined;
    readonly place: (selector: string | undefined) => Promise<BrainPlace>;
  },
): Promise<CallNeed> {
  if (facts.settingsOnThisComputer) return { kind: 'settings-on-this-computer' };
  if (facts.cloudAccount) return { kind: 'cloud-account' };
  if (listsBrains(call)) return { kind: 'brain-list' };
  if (!facts.cloudApi && !servedByBrain(call)) return { kind: 'unlisted' };
  const place = await facts.place(facts.selector);
  if (facts.cloudApi && place.kind === 'local') return { kind: 'answered-by-caller' };
  return { kind: 'brain', place, sendsFilePath: false };
}

const olderProcess = () =>
  `The ${brainCliProduct().productName} background process is older than this CLI and does not serve this op, so nothing ran. ${backgroundProcessRestartAdvice()}`;

export function olderProcessAnswer(
  call: CallToRoute,
  result: CallToolResult,
  service?: GatewayIdentity['service'],
): CallToolResult {
  const error = (result.structuredContent as { error?: { code?: unknown } } | undefined)?.error;
  const older =
    (error?.code === 'cloud-brain-required' &&
      (isBrainHostedOp(call.tool, call.arguments) ||
        (call.arguments.brain === undefined &&
          service?.kind !== 'device' &&
          isAccountApiTool(call.tool, call.arguments)))) ||
    (error?.code === 'invalid-arguments' && isServableLocalOnlyCall(call.tool, call.arguments)) ||
    (refusesToolInput(result) && isServableBrainHostedCall(call.tool, call.arguments));
  return older ? toolError('server-outdated', olderProcess(), false) : result;
}
