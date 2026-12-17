import { isAbsolute } from 'node:path';
import { selectedCloudServer } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type CloudListReach,
  type CreateLocalBrainReply,
  type CreateLocalBrainRequest,
  type FolderSyncReply,
  type FolderSyncRequest,
  localStateRoot,
} from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import {
  LOCAL_BRAIN_SCOPE,
  namesLocalBrain,
  type ToolError,
} from '@inkeep/openknowledge-server/brain-forwarding';
import {
  type BrainResolution,
  type FederatedBrain,
  type FederatedBrains,
  type ForwardedToolCall,
  resolveBrain,
} from '@inkeep/openknowledge-server/brain-mcp';
import { bindingOnServer } from '../../brain/folder-binding.ts';
import {
  detectEarlierVersionSignal,
  earlierVersionMigrationNotice,
  hasCloudSignInPointer,
  hasLocalBrainRecords,
  homeDirForStateRoot,
} from './earlier-version-guidance.ts';
import { createLocalBrains, type LocalBrains, type LocalBrainsOptions } from './local-brains.ts';
import { type StartingPlace, startingPlaceAt } from './starting-place.ts';

export interface RemoteBrains {
  owns(brain: FederatedBrain): boolean;
  list(options?: {
    readonly signIn?: CloudSignIn;
    readonly fresh?: boolean;
  }): Promise<FederatedBrain[]>;
  notice(): string | undefined;
  readonly signedOutHint: string;
  complete(): boolean;
  settled(): CloudReachState | undefined;
  outcomeId(): number;
  committed(): readonly FederatedBrain[];
  bound(brainId: string, folder?: string): FederatedBrain | undefined;
  findById?(
    brainId: string,
  ): Promise<
    | BrainResolution<FederatedBrain>
    | 'not-found'
    | 'offline'
    | 'app-away'
    | 'signed-out'
    | undefined
  >;
  call(
    brain: FederatedBrain,
    call: ForwardedToolCall,
    options?: { readonly callerScope?: AbortSignal },
  ): ReturnType<FederatedBrains['call']>;
  callAccount?: FederatedBrains['callAccount'];
  target?(selector: string): Promise<FederatedBrain | undefined>;
  unreachable?(): boolean;
  snapshot?(): CloudSnapshot;
  readonly syncedFolder?: FederatedBrains['syncedFolder'];
}

export type CloudSignIn = 'never' | 'if-needed' | 'ask-again';

export type CloudReachState =
  | { readonly reach: Exclude<CloudListReach, 'unavailable'> }
  | {
      readonly reach: 'unavailable';
      readonly retryable: true;
      readonly code?: never;
      readonly appAway: true;
    }
  | {
      readonly reach: 'unavailable';
      readonly retryable: false;
      readonly code: 'client-outdated';
      readonly appAway?: never;
    }
  | {
      readonly reach: 'unavailable';
      readonly retryable: boolean;
      readonly code?: Exclude<ToolError['code'], 'client-outdated'>;
      readonly appAway?: never;
    };

export type CloudSnapshot = CloudReachState & {
  readonly listedAt: number | null;
  readonly origin: string | null;
  readonly brains: readonly { readonly backendId: string; readonly brain: FederatedBrain }[];
};

export interface FederatedLocalBrainsOptions {
  readonly startupCwd?: string;
  readonly selectedServer?: string | null;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly stateRoot?: string;
  readonly cloud?: RemoteBrains;
  readonly scopedCaller?: boolean;
  readonly discover?: () => LocalBrainEntry[] | Promise<LocalBrainEntry[]>;
  readonly startingPlace?: AskStartingPlace;
  readonly startFolder?: LocalBrainsOptions['startFolder'];
  readonly local?: LocalBrains;
  readonly deferRemoteCatalog?: boolean;
  readonly createLocalBrain?: (request: CreateLocalBrainRequest) => Promise<CreateLocalBrainReply>;
  readonly deleteLocalBrain?: FederatedBrains['deleteLocalBrain'];
  readonly folderSyncNotices?: (projectId: string) => readonly string[];
  readonly folderSync?: (
    request: FolderSyncRequest,
    signal: AbortSignal,
  ) => Promise<FolderSyncReply>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AskStartingPlace {
  readonly ask: (cwd: string, signal: AbortSignal) => Promise<StartingPlace | undefined>;
  readonly generation: () => string;
}

const BRAIN_NAMES_HINT = 'Call `brains` for the names you can use.';
type BrainRefusal = Extract<BrainResolution<FederatedBrain>, { ok: false }>;

function qualified(brain: FederatedBrain): string {
  return `${brain.scope}/${brain.name}`;
}

function cloudUnreachable(selector: string): BrainResolution<FederatedBrain> {
  return {
    ok: false,
    error: {
      code: 'cloud-offline',
      message: `OpenKnowledge Cloud could not be reached from this computer, so \`${selector}\` could not be looked up and nothing ran. Retrying is safe once the connection is back.`,
      retryable: true,
    },
  };
}

function cloudAppAway(selector: string): BrainRefusal {
  return {
    ok: false,
    error: {
      code: 'cloud-unavailable',
      message: `OpenKnowledge is not running, so \`${selector}\` could not be looked up and nothing ran. Open the app and retry.`,
      retryable: true,
    },
  };
}

export function createFederatedLocalBrains(
  options: FederatedLocalBrainsOptions,
): FederatedBrains & { close(): Promise<void>; cloudUnchecked(error: ToolError): boolean } {
  const selectedServer =
    options.selectedServer === undefined ? selectedCloudServer() : options.selectedServer;
  const stateRoot =
    options.stateRoot ??
    localStateRoot(process.env, (message) => process.stderr.write(`[mcp] ${message}\n`));
  let discover = options.discover;
  let aliasOwner: ((alias: string) => string | undefined) | undefined;
  let discoveryUnavailable: string | undefined;
  let asked:
    | {
        readonly generation: string | undefined;
        readonly controller: AbortController;
        readonly answer: Promise<StartingPlace | undefined>;
      }
    | undefined;
  let lastPlace: StartingPlace | undefined;
  let dropped = false;
  const startingPlace = (): Promise<StartingPlace | undefined> => {
    const cwd = options.startupCwd;
    if (cwd === undefined || dropped) return Promise.resolve(undefined);
    const generation = options.startingPlace?.generation();
    if (asked !== undefined && generation !== undefined && asked.generation === generation)
      return asked.answer;
    asked?.controller.abort();
    const controller = new AbortController();
    const answer = (
      options.startingPlace
        ? options.startingPlace.ask(cwd, controller.signal)
        : Promise.resolve().then(() => startingPlaceAt(cwd, options.stateRoot))
    ).then(
      (place) => {
        if (place?.synced && !bindingOnServer(place.synced.projectUrl, selectedServer)) {
          const { synced: _dormant, ...local } = place;
          lastPlace = local;
        } else lastPlace = place;
        return lastPlace;
      },
      () => undefined,
    );
    const current = { generation, controller, answer };
    void answer.then((place) => {
      if (place === undefined && !controller.signal.aborted && asked === current) asked = undefined;
    });
    asked = current;
    return answer;
  };
  const local =
    options.local ??
    createLocalBrains({
      ...(options.startupCwd !== undefined ? { startupCwd: options.startupCwd } : {}),
      ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
      ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
      stateRoot,
      ...(options.startFolder ? { startFolder: options.startFolder } : {}),
      discover: () => {
        if (!discover) throw new Error('Local brain discovery is still loading.');
        return discover();
      },
      aliasOwner: (alias) => aliasOwner?.(alias),
    });
  const ready = (async () => {
    try {
      const module = await import('@inkeep/openknowledge-local-brain');
      const brainsRoot = module.localBrainsRoot(stateRoot);
      aliasOwner = (alias) => module.aliasClaimOwner(brainsRoot, alias);
      await startingPlace();
      if (discover) return;
      await module.backfillLocalBrainMetadata({ stateRoot }).catch((error: unknown) => {
        process.stderr.write(
          `[mcp] imported local brains could not be named: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
      discover = () => module.discoverLocalBrains({ stateRoot });
    } catch (error) {
      discoveryUnavailable =
        'Local brains are not listed: this build cannot open them. Update OpenKnowledge or open them in the OpenKnowledge app.';
      process.stderr.write(
        `[mcp] local brains are unavailable in this build: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      discover ??= () => [];
    }
  })();

  let localObservedEmpty = false;
  let localBrainCreated = false;
  let cloudBrainReached = false;
  const localList = async (purpose?: 'delete') => {
    await ready;
    const list = await local.list(purpose);
    if (purpose === undefined) {
      if (list.length > 0) localBrainCreated = false;
      localObservedEmpty = list.length === 0 && local.notices().length === 0;
    }
    return list;
  };

  let remoteCatalogRefresh: Promise<void> | undefined;
  let remoteCatalogSignIn: CloudSignIn | undefined;
  let remoteCatalogQueuedAskAgain = false;
  let remoteCatalogShowPendingNotice = false;
  let remoteCatalogFailure: { readonly outcomeId: number; readonly notice: string } | undefined;
  const refreshRemoteCatalog = (signIn: CloudSignIn, showPendingNotice: boolean) => {
    const cloud = options.cloud;
    if (cloud === undefined) return;
    if (remoteCatalogRefresh !== undefined) {
      if (signIn === 'ask-again' && remoteCatalogSignIn !== 'ask-again')
        remoteCatalogQueuedAskAgain = true;
      return;
    }
    const outcomeId = cloud.outcomeId();
    remoteCatalogSignIn = signIn;
    remoteCatalogShowPendingNotice = showPendingNotice;
    remoteCatalogRefresh = Promise.resolve()
      .then(() => cloud.list({ signIn }))
      .then(() => {
        remoteCatalogFailure = undefined;
      })
      .catch((error: unknown) => {
        remoteCatalogFailure = {
          outcomeId,
          notice:
            'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
        };
        process.stderr.write(
          `[mcp] cloud brain relist failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`,
        );
      })
      .finally(() => {
        const retry = remoteCatalogQueuedAskAgain;
        remoteCatalogRefresh = undefined;
        remoteCatalogSignIn = undefined;
        remoteCatalogQueuedAskAgain = false;
        remoteCatalogShowPendingNotice = false;
        if (retry) {
          refreshRemoteCatalog('ask-again', cloud.settled() === undefined);
        }
      });
  };

  const lookUpCloud = async (fresh = false) =>
    (await options.cloud?.list({ signIn: 'never', fresh })) ?? [];
  const cloudNamesKnown = () =>
    options.cloud === undefined ||
    options.cloud.complete() ||
    options.cloud.settled()?.reach === 'signed-out';
  const appAway = () => {
    const settled = options.cloud?.settled();
    return settled?.reach === 'unavailable' && settled.appAway === true;
  };
  const unavailableSelector = async (
    selector: string,
    localNames: readonly FederatedBrain[],
    away: boolean,
  ): Promise<BrainResolution<FederatedBrain>> => {
    const unavailable = away ? cloudAppAway(selector) : cloudUnreachable(selector);
    const known = options.cloud?.committed() ?? [];
    if (known.some((brain) => brain.projectId === selector)) return unavailable;
    const cloudNames = known.filter((brain) => brain.name === selector);
    if (localNames.length > 0 && cloudNames.length > 0)
      return resolveBrain(selector, [...localNames, ...cloudNames]);
    if (
      !away &&
      localNames.length === 1 &&
      (options.pinned !== undefined || options.pinnedId !== undefined)
    ) {
      const pin = await local.pinned();
      if (pin && pin.id === localNames[0]?.id) return { ok: true, project: pin };
    }
    return unavailable;
  };
  const uncheckedRefusals = new WeakSet<ToolError>();
  const unchecked = (resolution: BrainResolution<FederatedBrain>) => {
    if (!resolution.ok) uncheckedRefusals.add(resolution.error);
    return resolution;
  };

  let pinUnresolved: string | undefined;
  const unionPin = async (
    selector: string,
  ): Promise<BrainResolution<FederatedBrain> | undefined> => {
    const [locals, cloud] = await Promise.all([localList(), lookUpCloud()]);
    if (appAway()) {
      pinUnresolved = undefined;
      const exactLocal = locals.find(
        (brain) => brain.id === selector || brain.projectId === selector,
      );
      return exactLocal === undefined
        ? unavailableSelector(
            selector,
            locals.filter((brain) => brain.name === selector),
            true,
          )
        : { ok: true, project: exactLocal };
    }
    const scoped = selector.includes('/');
    if (scoped && options.cloud?.settled()?.reach === 'unavailable') {
      pinUnresolved = undefined;
      return brainListFailed(selector);
    }
    if (!cloudNamesKnown() && !scoped && locals.some((brain) => brain.name === selector)) {
      pinUnresolved = `\`--brain ${selector}\` is a local brain, but cloud brains could not be checked for the same name, so no brain is the default; pin \`${LOCAL_BRAIN_SCOPE}/${selector}\` to always use the local one.`;
      return undefined;
    }
    const current = resolveBrain(selector, [...locals, ...cloud]);
    const former =
      !current.ok && current.error.code === 'unknown-brain' && !scoped
        ? await local.pinnedFor(selector)
        : undefined;
    if (former !== undefined && !cloudNamesKnown()) {
      pinUnresolved = `\`--brain ${selector}\` was a local brain's alias, but cloud brains could not be checked for the same name, so no brain is the default; pin \`${LOCAL_BRAIN_SCOPE}/${former.name}\` to always use the local one.`;
      return undefined;
    }
    const resolved: BrainResolution<FederatedBrain> =
      former === undefined ? current : { ok: true, project: former };
    pinUnresolved = resolved.ok
      ? undefined
      : resolved.error.code === 'ambiguous-brain'
        ? `\`--brain ${selector}\` names more than one brain, so no brain is the default; pass its \`scope/name\` as \`brain\`.`
        : `\`--brain ${selector}\` names no reachable brain, so no brain is the default; pass \`brain\` on each call.`;
    return resolved.ok ? resolved : undefined;
  };

  const startupPin = async (place: StartingPlace | undefined) => {
    const nearest = place === undefined ? undefined : await local.startupContextAt(place.cwd);
    const found = place?.synced;
    const depth = found ? found.folder.length : -1;
    return {
      nearest: nearest && nearest.depth > depth ? nearest : undefined,
      binding: found && (!nearest || nearest.depth < depth) ? found : undefined,
    };
  };

  const selected = (
    project: FederatedBrain | undefined,
  ): BrainResolution<FederatedBrain> | undefined =>
    project === undefined ? undefined : { ok: true, project };

  const boundDefault = async (projectId: string, folder?: string) => {
    const cloud = options.cloud;
    if (cloud === undefined) return undefined;
    if (cloud.bound(projectId) === undefined) await lookUpCloud();
    const brain = cloud.bound(projectId, folder);
    if (brain !== undefined) return selected(brain);
    if (cloud.settled()?.reach !== 'unavailable') return undefined;
    const refusal = brainListFailed(projectId);
    const notices = options.folderSyncNotices?.(projectId);
    if (refusal === undefined || !notices?.length) return refusal;
    return {
      ok: false,
      error: { ...refusal.error, message: [refusal.error.message, ...notices].join(' ') },
    } as const;
  };

  const resolveCurrent = async (): Promise<BrainResolution<FederatedBrain> | undefined> => {
    await ready;
    if (options.pinned !== undefined) {
      const localOnly = options.cloud === undefined || namesLocalBrain(options.pinned);
      if (!localOnly) return unionPin(options.pinned);
      const pinned = await local.pinned();
      pinUnresolved = pinned
        ? undefined
        : `\`--brain ${options.pinned}\` names no single local brain, so no brain is the default; pass \`brain\` on each call.`;
      return selected(pinned);
    }
    if (options.pinnedId !== undefined) {
      const pinned = await local.pinned();
      return pinned === undefined ? boundDefault(options.pinnedId) : selected(pinned);
    }
    const { nearest, binding } = await startupPin(await startingPlace());
    if (nearest) return 'brain' in nearest ? selected(nearest.brain) : undefined;
    return binding === undefined ? undefined : boundDefault(binding.projectId, binding.folder);
  };

  let callerScope = options.scopedCaller ? new AbortController() : undefined;
  let resolvingDefault = 0;
  let previousDefault: string | undefined;
  const resolveDefault = async (): Promise<BrainResolution<FederatedBrain> | undefined> => {
    const read = ++resolvingDefault;
    const resolution = await resolveCurrent();
    if (read !== resolvingDefault || !callerScope || !resolution?.ok) return resolution;
    const brain = resolution.project;
    const id = brain.projectId ?? brain.id;
    if (previousDefault !== undefined && previousDefault !== id) {
      callerScope.abort();
      callerScope = new AbortController();
    }
    previousDefault = id;
    return resolution;
  };
  const current = async () => {
    const resolution = await resolveDefault();
    return resolution?.ok ? resolution.project : undefined;
  };

  const folderBound = async (brain: FederatedBrain): Promise<boolean> => {
    if (options.pinned !== undefined || options.pinnedId !== undefined || !options.cloud)
      return false;
    await ready;
    const place = await startingPlace();
    const synced = place?.synced;
    if (synced === undefined || synced.projectId !== brain.projectId) return false;
    return (await startupPin(place)).binding !== undefined;
  };

  const brainListFailed = (selector: string): BrainRefusal | undefined => {
    const settled = options.cloud?.settled?.();
    if (settled?.reach === 'signed-out')
      return {
        ok: false,
        error: {
          code: 'cloud-sign-in-required',
          message:
            `\`${selector}\` could not be looked up, so nothing ran. ${options.cloud?.notice() ?? ''}`.trimEnd(),
          retryable: true,
        },
      };
    if (settled?.reach !== 'unavailable') return undefined;
    if (settled.appAway) return cloudAppAway(selector);
    return {
      ok: false,
      error: {
        code: settled.code ?? 'cloud-unavailable',
        message:
          `\`${selector}\` could not be looked up, so nothing ran. ${options.cloud?.notice() ?? ''}`.trimEnd(),
        retryable: settled.retryable,
        ...(settled.code === 'cloud-cli-auth-unavailable'
          ? { data: { appliedNothing: true } }
          : {}),
      },
    };
  };

  const unknownName = (
    selector: string,
    reachable: readonly FederatedBrain[],
  ): BrainResolution<FederatedBrain> => {
    const resolved = resolveBrain(selector, reachable);
    if (resolved.ok) return resolved;
    const { cloud } = options;
    return {
      ok: false,
      error: {
        ...resolved.error,
        message:
          cloud !== undefined && cloud.settled()?.reach === 'signed-out'
            ? `${resolved.error.message} ${cloud.signedOutHint}`
            : `${resolved.error.message} ${BRAIN_NAMES_HINT}`,
      },
    };
  };

  const resolveEarly = async (
    selector: string | undefined,
    purpose?: 'delete',
  ): Promise<BrainResolution<FederatedBrain> | undefined> => {
    if (selector === undefined) {
      const resolution = await resolveDefault();
      if (resolution !== undefined) return resolution;
      if (options.cloud === undefined) return undefined;
      const [locals, cloud] = await Promise.all([localList(), lookUpCloud()]);
      const resolved = resolveBrain(undefined, [...locals, ...cloud]);
      return cloudNamesKnown() ? resolved : unchecked(resolved);
    }
    const slash = selector.indexOf('/');
    if (slash !== -1) {
      if (namesLocalBrain(selector)) {
        const resolved = resolveBrain(selector, await localList(purpose));
        if (resolved.ok || resolved.error.code !== 'unknown-brain') return resolved;
        const former = await local.pinnedFor(selector);
        return former ? { ok: true, project: former } : resolved;
      }
      const [target] = await Promise.all([options.cloud?.target?.(selector), ready]);
      if (target) return { ok: true, project: target };
      if (options.cloud === undefined) return undefined;
      const failed = brainListFailed(selector);
      if (failed) return failed;
      const relisted = await lookUpCloud(true);
      const found = relisted.filter((brain) => qualified(brain) === selector);
      return found.length > 0
        ? resolveBrain(selector, found)
        : unknownName(selector, [...(await localList()), ...relisted]);
    }
    const allLocal = await localList(purpose);
    const exactLocal = allLocal.find(
      (brain) => brain.id === selector || brain.projectId === selector,
    );
    if (exactLocal !== undefined) return { ok: true, project: exactLocal };
    const locals = allLocal.filter((brain) => brain.name === selector);
    const formerLocal = async (): Promise<BrainResolution<FederatedBrain> | undefined> => {
      const former = await local.pinnedFor(selector);
      return former && { ok: true, project: former };
    };
    if (options.cloud === undefined)
      return locals.length === 0 ? formerLocal() : resolveBrain(selector, locals);
    const exact = await options.cloud.findById?.(selector);
    if (exact === 'signed-out')
      return locals.length === 0
        ? ((await formerLocal()) ?? unknownName(selector, allLocal))
        : resolveBrain(selector, locals);
    if (exact === 'app-away' || exact === 'offline')
      return unavailableSelector(selector, locals, exact === 'app-away');
    if (exact !== undefined && exact !== 'not-found') return exact;
    const listForSelector = async (fresh = false) => {
      const brains = await lookUpCloud(fresh);
      return exact === 'not-found'
        ? brains.filter((brain) => brain.projectId !== selector)
        : brains;
    };
    const allCloud = await listForSelector();
    const exactCloud = allCloud.find(
      (brain) => brain.id === selector || brain.projectId === selector,
    );
    if (exactCloud !== undefined) return { ok: true, project: exactCloud };
    const cloud = allCloud.filter((brain) => brain.name === selector);
    if (locals.length > 0 && cloud.length > 0) return resolveBrain(selector, [...locals, ...cloud]);
    if (cloud.length > 0) return resolveBrain(selector, cloud);
    if (locals.length === 0) {
      const former = await formerLocal();
      if (former?.ok) {
        const relisted =
          cloudNamesKnown() && options.cloud.settled()?.reach !== 'signed-out'
            ? await listForSelector(true)
            : [];
        const taken = relisted.filter((brain) => brain.name === selector);
        if (taken.length > 0) return resolveBrain(selector, taken);
        return cloudNamesKnown()
          ? former
          : unchecked({
              ok: false,
              error: {
                code: 'ambiguous-brain',
                message: `\`${selector}\` was a local brain's alias, but cloud brains could not be checked for the same name. Pass \`${LOCAL_BRAIN_SCOPE}/${former.project.name}\` to use the local one.`,
              },
            });
      }
      if (options.cloud.unreachable?.() === true) return cloudUnreachable(selector);
      if (options.cloud.settled()?.reach === 'unavailable') return brainListFailed(selector);
      if (options.cloud.settled()?.reach === 'signed-out') return unknownName(selector, allLocal);
      const relisted = await listForSelector(true);
      const found = relisted.filter(
        (brain) => brain.name === selector || brain.id === selector || brain.projectId === selector,
      );
      return found.length > 0
        ? resolveBrain(selector, found)
        : unknownName(selector, [...allLocal, ...relisted]);
    }
    if (!cloudNamesKnown()) {
      const known = options.cloud
        .committed()
        .filter(
          (brain) =>
            brain.name === selector && (exact !== 'not-found' || brain.projectId !== selector),
        );
      if (known.length > 0) return resolveBrain(selector, [...locals, ...known]);
      const pin = await current();
      if (locals.length === 1 && pin?.id === locals[0]?.id) return { ok: true, project: pin };
      return unchecked({
        ok: false,
        error: {
          code: 'ambiguous-brain',
          message: `\`${selector}\` is a local brain, but cloud brains could not be checked for the same name. Pass \`${LOCAL_BRAIN_SCOPE}/${selector}\` to use the local one.`,
        },
      });
    }
    return resolveBrain(selector, locals);
  };

  const homeForCheck = homeDirForStateRoot(stateRoot);
  const earlierVersionNotice = () => {
    if (
      discoveryUnavailable !== undefined ||
      localBrainCreated ||
      !localObservedEmpty ||
      local.notices().length > 0
    )
      return undefined;
    if (options.cloud !== undefined) {
      const reach = options.cloud.settled()?.reach;
      if (cloudBrainReached || options.cloud.committed().length > 0) return undefined;
      const empty =
        reach === 'online' ||
        ((reach === 'signed-out' || reach === undefined) &&
          homeForCheck !== undefined &&
          !hasCloudSignInPointer(homeForCheck));
      if (!empty) return undefined;
    }
    if (hasLocalBrainRecords(stateRoot)) return undefined;
    const signal = detectEarlierVersionSignal({
      ...(homeForCheck !== undefined ? { home: homeForCheck } : {}),
      ...(callerCwd !== undefined ? { startupCwd: callerCwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    return signal === undefined ? undefined : earlierVersionMigrationNotice(signal);
  };

  const notices = (selector?: string) => {
    const namesCloudBrain = selector?.includes('/') && !namesLocalBrain(selector);
    const remoteFailure =
      options.cloud?.complete() !== true &&
      remoteCatalogFailure !== undefined &&
      remoteCatalogFailure.outcomeId === options.cloud?.outcomeId()
        ? remoteCatalogFailure.notice
        : undefined;
    return [
      pinUnresolved,
      lastPlace?.unimported &&
        `${lastPlace.unimported} is not one of your brains yet. To make it one when the user asks, call \`brains\` with \`op.kind\` \`create_local\`, \`op.source\` \`existing\` and this folder as \`op.folder\`.`,
      discoveryUnavailable,
      earlierVersionNotice(),
      remoteCatalogRefresh !== undefined &&
      remoteCatalogShowPendingNotice &&
      remoteFailure === undefined
        ? 'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.'
        : undefined,
      remoteFailure,
      ...(namesCloudBrain ? [] : local.notices()),
      selector !== undefined && options.cloud?.settled()?.reach === 'signed-out'
        ? undefined
        : options.cloud?.notice(),
    ].filter((notice): notice is string => notice !== undefined);
  };
  let delivered = '';
  const createLocalBrain = options.createLocalBrain;
  const folderSync = options.folderSync;
  const callerCwd =
    options.startupCwd !== undefined && isAbsolute(options.startupCwd)
      ? options.startupCwd
      : undefined;

  return {
    unknownProjectHint: BRAIN_NAMES_HINT,
    notices,
    takeNotices() {
      const now = notices();
      const key = now.join('\n');
      if (key === delivered) return [];
      delivered = key;
      return now;
    },
    async list(listOptions) {
      const locals = await localList();
      if (options.cloud === undefined) return locals;
      if (options.deferRemoteCatalog === true && !options.cloud.complete()) {
        const cached = options.cloud.committed();
        refreshRemoteCatalog(
          listOptions?.fresh === true ? 'ask-again' : 'if-needed',
          options.cloud.settled() === undefined,
        );
        return [...locals, ...cached];
      }
      remoteCatalogFailure = undefined;
      const cloud = await options.cloud.list({
        signIn: listOptions?.fresh === true ? 'ask-again' : 'if-needed',
      });
      return [...locals, ...cloud];
    },
    current,
    folderBound,
    cloudUnchecked: (error) => uncheckedRefusals.has(error),
    resolve: resolveEarly,
    ...(createLocalBrain === undefined
      ? {}
      : {
          createLocalBrain: async (request: CreateLocalBrainRequest) => {
            const reply = await createLocalBrain(
              request.cwd === undefined && callerCwd !== undefined
                ? { ...request, cwd: callerCwd }
                : request,
            );
            if (reply.kind !== 'refused') {
              localBrainCreated = true;
              localObservedEmpty = false;
              asked?.controller.abort();
              asked = undefined;
              lastPlace = undefined;
            }
            return reply;
          },
        }),
    ...(options.deleteLocalBrain === undefined
      ? {}
      : { deleteLocalBrain: options.deleteLocalBrain }),
    ...(options.cloud?.syncedFolder === undefined
      ? {}
      : { syncedFolder: options.cloud.syncedFolder }),
    ...(options.cloud?.callAccount === undefined ? {} : { callAccount: options.cloud.callAccount }),
    ...(folderSync === undefined
      ? {}
      : {
          folderSync: (request: FolderSyncRequest, signal: AbortSignal) =>
            folderSync(
              request.cwd === undefined && callerCwd !== undefined
                ? { ...request, cwd: callerCwd }
                : request,
              signal,
            ),
        }),
    async call(target, call) {
      if (options.cloud?.owns(target)) {
        cloudBrainReached = true;
        return callerScope
          ? options.cloud.call(target, call, { callerScope: callerScope.signal })
          : options.cloud.call(target, call);
      }
      await ready;
      return local.call(target, call);
    },
    close: () => {
      dropped = true;
      callerScope?.abort();
      callerScope = undefined;
      asked?.controller.abort();
      return local.close();
    },
  };
}
