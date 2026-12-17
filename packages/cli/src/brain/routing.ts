import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  findCloudFolderBinding,
  localBrainsFolder,
  readFederatedMcpPointer,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import {
  isAccountApiTool,
  isBrainHostedOp,
  isCloudApiCall,
  isFileApiTool,
  unscopedPagingError,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import {
  BRAIN_SELECTOR,
  type BrainResolution,
  type CallToolResult,
  dispatchFederatedTool,
  type FederatedBrain,
  FederatedBrainError,
  type FederatedBrains,
  type ForwardedToolCall,
  fillRelayedRecordIds,
  listFederatedBrains,
  namesLocalBrain,
  resolveBrain,
  resolveFederated,
  toolError,
  toolResult,
  unknownProject,
} from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedDeviceSettings } from '@inkeep/openknowledge-server/brain-mcp';
import type { GatewayStart, LiveGateway } from '../background-host/host/gateway-client.ts';
import type { LocalBrains, LocalBrainsOptions } from '../mcp/brain/local-brains.ts';
import {
  selectorOf as argumentSelector,
  type CallToRoute,
  listsBrains,
  olderProcessAnswer,
  placeOf,
  routeCall,
  servedByBrain,
  terminalCallNeed,
} from './call-route.ts';
import { createAppCloudBrains } from './cloud.ts';
import {
  blockedConnection,
  blockedConnectionError,
  GatewayRefusedError,
} from './connection-errors.ts';
import { deviceGatewayUnavailable } from './device-settings-route.ts';
import { downloadFilesRead, saveReadFile } from './files-read.ts';
import { bindingOnServer } from './folder-binding.ts';
import type { BrainGatewayRoute } from './gateway-route.ts';
import { type AgentEnvironment, resolveAgentIdentity } from './identity.ts';
import { brainCliProduct, brainCliProductName, DEVICE_ADVICE } from './running-product.ts';
import { object } from './schema.ts';
import { notSignedIn } from './sign-in-advice.ts';

export interface BrainRoutingOptions {
  readonly startupCwd: string;
  readonly home?: string;
  readonly brainsRoot?: string;
  readonly env?: AgentEnvironment;
  readonly launchEnv?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly tokenTimeoutMs?: number;
  readonly cliAuth?: Parameters<typeof createAppCloudBrains>[0]['cliAuth'];
  readonly prepareForward?: (call: ForwardedToolCall) => Promise<ForwardedToolCall>;
  readonly beforeForward?: (call: ForwardedToolCall) => void;
  readonly startFolder?: LocalBrainsOptions['startFolder'];
  readonly spawnFolderHost?: LocalBrainsOptions['spawnFolderHost'];
  readonly hostTimeoutMs?: number;
  readonly deviceSettings?: FederatedDeviceSettings;
  readonly openSignIn?: () => Promise<boolean>;
}

function localBrainsRoot(options: BrainRoutingOptions, home = options.home ?? homedir()) {
  return options.brainsRoot ?? localBrainsFolder(join(home, brainCliProduct().userHomeDirName));
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function selectorError(
  selector: string,
): { readonly code: ErrorName; readonly message: string } | undefined {
  const pieces = selector.split('/');
  if (pieces.length <= 2 && pieces.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part)))
    return undefined;
  return {
    code: 'invalid-brain',
    message: 'Name a brain using name or scope/name, without a filesystem path.',
  };
}

function pinnedEnv(env: Readonly<Record<string, string | undefined>>) {
  return {
    project: env.OK_BRAIN?.trim() || undefined,
    projectId: env.OK_BRAIN_ID?.trim() || undefined,
  };
}

const RETIRED_PIN_NAMES = ['OK_PROJECT', 'OK_PROJECT_ID'] as const;

function retiredPinError(
  env: Readonly<Record<string, string | undefined>>,
): { readonly code: ErrorName; readonly message: string } | undefined {
  const pins = pinnedEnv(env);
  if (pins.project || pins.projectId) return undefined;
  const set = RETIRED_PIN_NAMES.filter((name) => env[name]?.trim());
  if (set.length === 0) return undefined;
  return {
    code: 'invalid-brain',
    message: `${set.join(' and ')} ${set.length === 1 ? 'is' : 'are'} set, but this version no longer reads OK_PROJECT or OK_PROJECT_ID, so nothing ran. Pin the brain with OK_BRAIN or OK_BRAIN_ID instead, or pass --brain.`,
  };
}

export function retiredPinRefusal(
  call: CallToRoute,
  options: Pick<BrainRoutingOptions, 'env' | 'deviceSettings'> & { readonly brain?: string },
): CallToolResult | undefined {
  if (options.brain !== undefined || argumentSelector(call.arguments) !== undefined)
    return undefined;
  if (
    !servedByBrain(call) ||
    isAccountApiTool(call.tool, call.arguments) ||
    isFileApiTool(call.tool, call.arguments) ||
    (call.tool === 'settings' && options.deviceSettings?.handles(call.arguments) === true)
  )
    return undefined;
  const retired = retiredPinError(options.env ?? process.env);
  if (retired === undefined) return undefined;
  const error = { ...retired, retryable: false };
  return toolResult({
    error: call.tool === 'exec' ? { ...error, data: { appliedNothing: true } } : error,
  });
}

function withoutImplicitDefault(result: CallToolResult): CallToolResult {
  const listed = result.structuredContent;
  if (!object(listed) || !Array.isArray(listed.brains)) return result;
  return toolResult({
    ...listed,
    brains: listed.brains.map((entry: unknown) =>
      object(entry)
        ? Object.fromEntries(
            Object.entries(entry).filter(([key]) => key !== 'pinned' && key !== 'folder'),
          )
        : entry,
    ),
  });
}

function startupBinding(cwd: string, stateRoot: string, env: AgentEnvironment) {
  const server = selectedCloudServer(env);
  if (server === null) return undefined;
  const binding = findCloudFolderBinding(cwd, stateRoot);
  return binding && bindingOnServer(binding.projectUrl, server) ? binding : undefined;
}

export async function hasBrainPin(options: BrainRoutingOptions): Promise<boolean> {
  const env = options.env ?? process.env;
  if (pinnedEnv(env).project || pinnedEnv(env).projectId || retiredPinError(env)) return true;
  const stateRoot = dirname(localBrainsRoot(options));
  if (startupBinding(options.startupCwd, stateRoot, env) !== undefined) return true;
  const { discoverLocalBrains } = await import('@inkeep/openknowledge-local-brain');
  const cwd = realpathOrSelf(options.startupCwd);
  return discoverLocalBrains({ stateRoot }).some((entry) => {
    if (entry.kind !== 'imported') return false;
    const root = realpathOrSelf(entry.contentRoot);
    return cwd === root || cwd.startsWith(`${root}${sep}`);
  });
}

const BRAIN_REQUIRED =
  'Choose a brain with --brain. The `brains` command lists the ones you can reach.';

type BrainOpenTarget = { readonly target: string };

export function createBrainRouting(options: BrainRoutingOptions): FederatedBrains & {
  opens(brain: FederatedBrain): Promise<boolean>;
  openTarget(brain: FederatedBrain): Promise<BrainOpenTarget | undefined>;
  isCloudBrain(brain: FederatedBrain): boolean;
  callAccount(call: ForwardedToolCall): Promise<CallToolResult>;
  saveFilesRead(
    result: CallToolResult,
    selector: string | undefined,
    signal: AbortSignal,
  ): Promise<CallToolResult>;
  saveReadFile(
    result: CallToolResult,
    selector: string | undefined,
    file: string,
    signal: AbortSignal,
    version?: string,
  ): Promise<CallToolResult>;
} {
  const home = options.home ?? homedir();
  const brainsRoot = () => localBrainsRoot(options, home);
  const env = options.env ?? process.env;
  const device = selectedCloudServer(env) === null;
  const cloud = device
    ? undefined
    : createAppCloudBrains({
        home,
        env,
        fetch: options.fetch,
        tokenTimeoutMs: options.tokenTimeoutMs,
        cliAuth: options.cliAuth,
        openSignIn: options.openSignIn,
        onListed: async (catalog) => {
          const { refreshDiscoverySkill, skillRefreshLog } = await import(
            '../integrations/discovery-skill-index.ts'
          );
          const channel = brainCliProductName();
          refreshDiscoverySkill(home, skillRefreshLog(home, channel), catalog, channel);
        },
      });
  const stateRoot = dirname(brainsRoot());
  let opened: Promise<LocalBrains> | undefined;
  const openedFolders = () =>
    (opened ??= Promise.all([
      import('../mcp/brain/local-brains.ts'),
      import('@inkeep/openknowledge-local-brain'),
    ]).then(
      ([
        { createLocalBrains },
        { aliasClaimOwner, discoverLocalBrains, localBrainsRoot: brainsRoot },
      ]) =>
        createLocalBrains({
          stateRoot,
          keepalive: false,
          log: () => undefined,
          toolError,
          onConnectionError: (error) =>
            blockedConnection(error) ? blockedConnectionError(env) : undefined,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.startFolder ? { startFolder: options.startFolder } : {}),
          ...(options.spawnFolderHost ? { spawnFolderHost: options.spawnFolderHost } : {}),
          ...(options.launchEnv ? { launchEnv: options.launchEnv } : {}),
          ...(options.hostTimeoutMs !== undefined ? { hostTimeoutMs: options.hostTimeoutMs } : {}),
          discover: () =>
            discoverLocalBrains({ stateRoot }).filter((entry) => entry.kind === 'imported'),
          aliasOwner: (alias) => aliasClaimOwner(brainsRoot(stateRoot), alias),
        }),
    ));
  const fromId = async (id: string) => {
    const folder = await (await openedFolders()).pinnedFor(undefined, id);
    if (folder) return folder;
    return cloud?.configured() ? cloud.bound(id) : undefined;
  };
  const required = (): BrainResolution<FederatedBrain> => ({
    ok: false,
    error: { code: 'brain-required', message: BRAIN_REQUIRED },
  });
  const missingPin = (): BrainResolution<FederatedBrain> => ({
    ok: false,
    error: {
      code: 'unknown-brain',
      message:
        'The app’s brain pin names no reachable brain. Select a brain by name or scope/name.',
    },
  });
  const cloudFileResults = new WeakSet<CallToolResult>();
  const brains: FederatedBrains = {
    selectorError,
    get unknownProjectHint() {
      return !cloud ? DEVICE_ADVICE : cloud.configured() ? undefined : notSignedIn();
    },
    async qualified(selector) {
      const invalid = selectorError(selector);
      if (invalid) return { ok: false, error: invalid };
      if (!namesLocalBrain(selector))
        return cloud
          ? { ok: true, project: cloud.qualified(selector) }
          : {
              ok: false,
              error: { code: 'cloud-unavailable', message: DEVICE_ADVICE, retryable: false },
            };
      const folder = await (await openedFolders()).pinnedFor(selector);
      return folder ? { ok: true, project: folder } : resolveBrain(selector, []);
    },
    async formerAlias(selector) {
      if (selector.includes('/')) return undefined;
      return (await openedFolders()).pinnedFor(selector);
    },
    async list(listOptions) {
      const [folders, remote] = await Promise.all([
        openedFolders().then((folders) => folders.list()),
        cloud?.configured() ? cloud.list(listOptions) : [],
      ]);
      return [...folders, ...remote];
    },
    async defaultProject() {
      const pins = pinnedEnv(env);
      if (pins.project) return resolveFederated(brains, pins.project);
      if (pins.projectId) {
        const brain = await fromId(pins.projectId);
        return brain ? { ok: true, project: brain } : missingPin();
      }
      const retired = retiredPinError(env);
      if (retired) return { ok: false, error: retired };
      const binding = startupBinding(options.startupCwd, stateRoot, env);
      const folder = await (await openedFolders()).startupContextFor(options.startupCwd);
      if (
        folder !== undefined &&
        'brain' in folder &&
        (!binding || folder.depth > realpathOrSelf(binding.folder).length)
      )
        return { ok: true, project: folder.brain };
      if (!binding) return required();
      const brain = await cloud?.bound(binding.projectId);
      return brain ? { ok: true, project: { ...brain, folder: binding.folder } } : missingPin();
    },
    async current() {
      const resolved = await brains.defaultProject?.();
      return resolved?.ok ? resolved.project : undefined;
    },
    async call(target, requested) {
      const call = options.prepareForward ? await options.prepareForward(requested) : requested;
      options.beforeForward?.(call);
      if (cloud?.owns(target)) return cloud.call(target, call);
      if (isCloudApiCall(call.tool, call.arguments))
        return toolError(
          'cloud-brain-required',
          `${call.tool} works on OpenKnowledge Cloud brains only. Choose a Cloud brain with --brain.`,
          false,
        );
      const folders = await openedFolders();
      if (folders.owns(target)) return folders.call(target, call);
      return unknownProject(`${target.scope}/${target.name}`);
    },
  };
  return Object.assign(brains, {
    opens: async (brain: FederatedBrain) => {
      if (cloud?.owns(brain)) return true;
      if (options.startFolder) return true;
      return (await openedFolders()).hasLiveHost(brain.id);
    },
    openTarget: async (brain: FederatedBrain) => {
      if (cloud?.owns(brain)) return cloud.openTarget(brain);
      return brain.folder === undefined ? undefined : { target: brain.folder };
    },
    isCloudBrain: (brain: FederatedBrain) => cloud?.owns(brain) ?? false,
    async callAccount(requested: ForwardedToolCall) {
      const call = options.prepareForward ? await options.prepareForward(requested) : requested;
      options.beforeForward?.(call);
      if (!cloud) return toolError('cloud-unavailable', DEVICE_ADVICE, false);
      const result = await cloud.call(undefined, call);
      if (call.tool === 'read_asset') cloudFileResults.add(result);
      return result;
    },
    async saveFilesRead(result: CallToolResult, selector: string | undefined, signal: AbortSignal) {
      const body = result.structuredContent;
      if (!object(body) || !Array.isArray(body.filesRead) || body.filesRead.length === 0)
        return result;
      const unresolved = (message: string) =>
        downloadFilesRead(result, {
          access: async () => ({
            ok: false,
            message: `The file was not downloaded because the brain could not be resolved: ${message}`,
          }),
          fetch: options.fetch ?? fetch,
          signal,
        });
      let resolved: BrainResolution<FederatedBrain>;
      try {
        resolved = await resolveFederated(brains, selector);
      } catch (error) {
        if (!(error instanceof FederatedBrainError)) throw error;
        return unresolved(error.detail.message);
      }
      if (!resolved.ok) return unresolved(resolved.error.message);
      if (!cloud?.owns(resolved.project)) return result;
      return cloud.saveFilesRead(resolved.project, result, signal);
    },
    async saveReadFile(
      result: CallToolResult,
      selector: string | undefined,
      file: string,
      signal: AbortSignal,
      version?: string,
    ) {
      const unresolved = (message: string) =>
        saveReadFile(
          result,
          file,
          {
            access: async () => ({
              ok: false,
              message: `the brain could not be resolved: ${message}`,
            }),
            linkPolicy: {
              message: `the brain could not be resolved: ${message}`,
              retryable: true,
            },
            fetch: options.fetch ?? fetch,
            signal,
          },
          version,
        );
      if (cloud && cloudFileResults.has(result))
        return cloud.saveReadFile(undefined, result, file, signal, version);
      let resolved: BrainResolution<FederatedBrain>;
      try {
        resolved = await resolveFederated(brains, selector);
      } catch (error) {
        if (!(error instanceof FederatedBrainError)) throw error;
        return unresolved(error.detail.message);
      }
      if (!resolved.ok) return unresolved(resolved.error.message);
      if (!cloud?.owns(resolved.project)) return result;
      return cloud.saveReadFile(resolved.project, result, file, signal, version);
    },
  });
}

export async function resolveBrainOpenTarget(
  options: BrainRoutingOptions & {
    readonly brain?: string;
    readonly start?: () => Promise<GatewayStart>;
  },
): Promise<
  | ({ readonly ok: true; readonly brain: FederatedBrain } & BrainOpenTarget)
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly retryable?: boolean;
        readonly status?: number;
      };
    }
> {
  const brains = createBrainRouting(options);
  try {
    if (options.start !== undefined) {
      const route = routeCall(
        {
          kind: 'brain',
          place: await placeOf(brains, options.brain),
          sendsFilePath: false,
        },
        { app: readFederatedMcpPointer(options.home ?? homedir()) !== undefined },
      );
      if (route.kind === 'refused') return { ok: false, error: route.error };
      if (route.kind === 'start') {
        const started = await options.start();
        if (started.kind === 'failed')
          return {
            ok: false,
            error:
              started.code === 'older'
                ? { code: 'server-outdated', message: started.cause, retryable: false }
                : {
                    code:
                      started.code === 'blocked'
                        ? 'local-connection-blocked'
                        : 'gateway-unavailable',
                    message: started.cause,
                    retryable: started.code !== 'blocked' && started.code !== 'refused',
                  },
          };
      }
    }
    const resolved =
      options.brain !== undefined
        ? await resolveFederated(brains, options.brain)
        : await brains.defaultProject?.();
    if (resolved === undefined)
      return {
        ok: false,
        error: { code: 'brain-required', message: BRAIN_REQUIRED },
      };
    if (!resolved.ok) return resolved;
    const target = await brains.openTarget(resolved.project);
    if (target === undefined)
      return {
        ok: false,
        error: {
          code: 'unknown-brain',
          message: `That brain cannot be opened in ${brainCliProduct().productName} from here.`,
        },
      };
    return { ok: true, brain: resolved.project, ...target };
  } catch (error) {
    if (error instanceof FederatedBrainError) return { ok: false, error: error.detail };
    throw error;
  }
}

export type CloudBrainSelection =
  | { readonly ok: true; readonly qualified: string; readonly brainId?: string }
  | {
      readonly ok: false;
      readonly code: ErrorName;
      readonly message: string;
      readonly retryable?: boolean;
      readonly status?: number;
    };

export async function resolveCloudBrain(
  options: BrainRoutingOptions & { readonly brain?: string },
): Promise<CloudBrainSelection> {
  const brains = createBrainRouting(options);
  try {
    const resolved =
      options.brain !== undefined
        ? await resolveFederated(brains, options.brain)
        : await brains.defaultProject?.();
    if (resolved === undefined)
      return { ok: false, code: 'brain-required', message: BRAIN_REQUIRED };
    if (!resolved.ok) return { ok: false, ...resolved.error };
    const { project: brain } = resolved;
    if (!brain.id.startsWith('cloud:'))
      return {
        ok: false,
        code: 'cloud-brain-required',
        message: `${brain.scope}/${brain.name} is a local brain, and this command works on OpenKnowledge Cloud brains only. Choose a Cloud brain with --brain.`,
      };
    return {
      ok: true,
      qualified: `${brain.scope}/${brain.name}`,
      ...(brain.projectId === undefined ? {} : { brainId: brain.projectId }),
    };
  } catch (error) {
    if (error instanceof FederatedBrainError) return { ok: false, ...error.detail };
    throw error;
  }
}

type Reached =
  | { readonly kind: 'process'; readonly gateway: LiveGateway }
  | { readonly kind: 'direct' }
  | { readonly kind: 'answered'; readonly result: CallToolResult };

export function gatewayStartToolError(
  started: Extract<GatewayStart, { kind: 'failed' }>,
  deviceSettings: boolean,
  env?: AgentEnvironment,
): CallToolResult {
  if (started.code === 'blocked') return blockedConnectionError(env);
  if (started.code === 'older') return toolError('server-outdated', started.cause);
  const retryable = started.code !== 'refused' && started.code !== 'too-new';
  return deviceSettings
    ? deviceGatewayUnavailable(started.cause, retryable)
    : toolError('gateway-unavailable', started.cause, retryable);
}

export function createBrainDispatcher(
  options: BrainRoutingOptions & {
    readonly brain?: string;
    readonly gateway?: () => Promise<BrainGatewayRoute>;
    readonly saveTo?: string;
  },
) {
  const brains = createBrainRouting(options);
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const selected = selectedCloudServer(env);
  const identity = resolveAgentIdentity(env, 'cli');
  const pins = pinnedEnv(env);
  const pinnedBrain = options.brain ?? (pins.project || undefined);
  const pinnedBrainId = pinnedBrain === undefined ? pins.projectId || undefined : undefined;
  const selectorOf = (call: ForwardedToolCall) =>
    options.brain ??
    (typeof call.arguments[BRAIN_SELECTOR] === 'string'
      ? call.arguments[BRAIN_SELECTOR]
      : undefined);
  const hostedOnCloudBrain = async (call: ForwardedToolCall) => {
    if (!isBrainHostedOp(call.tool, call.arguments)) return false;
    try {
      const resolved = await resolveFederated(brains, selectorOf(call));
      return resolved.ok && brains.isCloudBrain(resolved.project);
    } catch (error) {
      if (error instanceof FederatedBrainError) return false;
      throw error;
    }
  };
  const settingsOnThisComputer = (call: ForwardedToolCall) =>
    call.tool === 'settings' && options.deviceSettings?.handles(call.arguments) === true;
  const cloudApiCall = (call: ForwardedToolCall) =>
    isCloudApiCall(call.tool, call.arguments) || isFileApiTool(call.tool, call.arguments);
  const routeOf = async (call: ForwardedToolCall) =>
    routeCall(
      await terminalCallNeed(call, {
        settingsOnThisComputer: settingsOnThisComputer(call),
        cloudApi: cloudApiCall(call),
        cloudAccount:
          isAccountApiTool(call.tool, call.arguments) || isFileApiTool(call.tool, call.arguments),
        selector: selectorOf(call),
        place: (selector) => placeOf(brains, selector, brains.opens),
      }),
      { app: readFederatedMcpPointer(home) !== undefined },
    );
  const startFailed = (
    call: ForwardedToolCall,
    started: Extract<GatewayStart, { kind: 'failed' }>,
  ): CallToolResult => gatewayStartToolError(started, settingsOnThisComputer(call), env);
  const throughProcess = async (
    call: ForwardedToolCall,
    route: BrainGatewayRoute,
  ): Promise<CallToolResult | undefined> => {
    const reach = async (): Promise<Reached> => {
      let live: LiveGateway | null;
      try {
        live = await route.live(call.signal);
      } catch (error) {
        if (!(error instanceof GatewayRefusedError)) throw error;
        return { kind: 'answered', result: startFailed(call, error.refusal) };
      }
      if (live) return { kind: 'process', gateway: live };
      if (selected !== undefined) {
        const started = await route.start();
        return started.kind === 'live'
          ? { kind: 'process', gateway: started.gateway }
          : { kind: 'answered', result: startFailed(call, started) };
      }
      const decided = await routeOf(call);
      if (decided.kind === 'direct') return { kind: 'direct' };
      if (decided.kind === 'refused')
        return { kind: 'answered', result: toolResult({ error: decided.error }) };
      const started = await route.start(call.signal);
      return started.kind === 'live'
        ? { kind: 'process', gateway: started.gateway }
        : { kind: 'answered', result: startFailed(call, started) };
    };
    let forwarded: ForwardedToolCall | undefined;
    const send = async (gateway: LiveGateway) => {
      if (forwarded === undefined) {
        let prepared: ForwardedToolCall = { ...call, identity, readOnly: call.readOnly ?? false };
        if (options.prepareForward) prepared = await options.prepareForward(prepared);
        options.beforeForward?.(prepared);
        forwarded = prepared;
      }
      const sent = await route.send(gateway, forwarded, pinnedBrain, pinnedBrainId);
      if (sent.kind === 'not-sent') return undefined;
      return call.tool === 'exec'
        ? brains.saveFilesRead(sent.result, selectorOf(call), call.signal)
        : olderProcessAnswer(
            call,
            fillRelayedRecordIds(call.tool, sent.result, call.arguments),
            gateway.owner?.service,
          );
    };
    for (const attempt of [1, 2]) {
      const reached = await reach();
      if (reached.kind === 'direct') return undefined;
      if (reached.kind === 'answered') return reached.result;
      if (cloudApiCall(call) || (await hostedOnCloudBrain(call))) return undefined;
      const answered = await send(reached.gateway);
      if (answered !== undefined) return answered;
      if (attempt === 2 && (selected !== undefined || (await routeOf(call)).kind !== 'direct'))
        return startFailed(call, {
          kind: 'failed',
          code: 'not-started',
          cause: 'The background process stopped answering.',
        });
    }
    return undefined;
  };
  const answer = async (call: ForwardedToolCall): Promise<CallToolResult> => {
    const selector = selectorOf(call) ?? pinnedBrain;
    if (
      selected === null &&
      !settingsOnThisComputer(call) &&
      (cloudApiCall(call) ||
        isAccountApiTool(call.tool, call.arguments) ||
        (selector?.includes('/') && !namesLocalBrain(selector)))
    )
      return toolError('cloud-unavailable', DEVICE_ADVICE, false);
    const strayPaging = listsBrains(call) ? unscopedPagingError(call.arguments) : undefined;
    if (strayPaging) return toolResult({ error: strayPaging });
    if (options.gateway) {
      const answered = await throughProcess(call, await options.gateway());
      if (answered !== undefined) return answered;
    }
    if (settingsOnThisComputer(call))
      return deviceGatewayUnavailable('This command ran without the background process.');
    if (isAccountApiTool(call.tool, call.arguments) || isFileApiTool(call.tool, call.arguments))
      return brains.callAccount({ ...call, identity, readOnly: call.readOnly ?? false });
    if (listsBrains(call) && options.brain !== undefined) {
      try {
        const resolved = await resolveFederated(brains, options.brain);
        if (!resolved.ok)
          return toolError(resolved.error.code, resolved.error.message, resolved.error.retryable);
        return listFederatedBrains({ ...brains, current: async () => resolved.project });
      } catch (error) {
        if (error instanceof FederatedBrainError) return toolResult({ error: error.detail });
        return toolError(
          'brains-unavailable',
          'Brains could not be listed. Check the running app and try again.',
          true,
        );
      }
    }
    let thrown: { readonly error: unknown } | undefined;
    const result = await dispatchFederatedTool(
      {
        ...brains,
        call: (target, forwarded) =>
          brains.call(target, forwarded).catch((error: unknown) => {
            thrown = { error };
            throw error;
          }),
      },
      {
        ...call,
        identity,
        arguments:
          options.brain === undefined
            ? call.arguments
            : { ...call.arguments, [BRAIN_SELECTOR]: options.brain },
      },
    );
    if (thrown) throw thrown.error;
    return result;
  };
  const retiredOnly = options.brain === undefined && retiredPinError(env) !== undefined;
  return async (call: ForwardedToolCall) => {
    const refused = retiredPinRefusal(call, { ...options, env });
    if (refused) return refused;
    const result = await answer(call);
    if (retiredOnly && listsBrains(call) && selectorOf(call) === undefined)
      return withoutImplicitDefault(result);
    return options.saveTo !== undefined && call.tool === 'read_asset'
      ? brains.saveReadFile(
          result,
          selectorOf(call),
          options.saveTo,
          call.signal,
          typeof call.arguments.version === 'string' ? call.arguments.version : undefined,
        )
      : result;
  };
}
