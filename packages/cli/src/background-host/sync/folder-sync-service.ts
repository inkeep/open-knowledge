import { randomUUID } from 'node:crypto';
import { type Dirent, realpathSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { isReservedConfigSegment } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  type CloudFolderBindAdvice,
  type CloudFolderBindResult,
  type CloudFolderBranchProposal,
  type CloudFolderBranchSelection,
  type CloudFolderGitBlocker,
  type CloudFolderLinkedResult,
  type CloudFolderSafetyHold,
  type CloudFolderState,
  cloudFolderHoldCauses,
  cloudFolderLinked,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  FolderSyncBlocked,
  FolderSyncBlockedCode,
  FolderSyncBrain,
  FolderSyncOutcome,
  FolderSyncRefusal,
  FolderSyncRefusalCode,
  FolderSyncReply,
  FolderSyncReport,
  FolderSyncRequest,
  FolderSyncRetry,
} from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_CHANGED_REFUSAL,
  type CloudFolderBinding,
  type FolderPreflight,
  isPlainFolder,
  type LocalFolderBindingManager,
  settleFolderPass,
} from '@inkeep/openknowledge-daemon/bindings';
import { brainCliUpdateAdvice } from '../../brain/running-product.ts';
import { agentFolderPath } from '../children/local-brain-create.ts';
import type {
  CloudBrain,
  CloudCall,
  CloudWorkspace,
  FolderSyncCloud,
} from './folder-sync-cloud.ts';
import {
  folderSyncRecordsGuidance,
  folderSyncRecordsProblem,
  folderSyncRecordsText,
} from './folder-sync-records.ts';
import { commandWord } from './folder-sync-running.ts';
import type { PendingFolderBrain, PendingFolderBrains } from './pending-folder-brains.ts';

export type FolderSyncManager = Pick<
  LocalFolderBindingManager,
  'preflightFolder' | 'bind' | 'branchProposal' | 'syncPassState' | 'onState' | 'rescan'
>;

export type FolderSyncCallEvent = Readonly<{
  event: 'folder-sync.call';
  op: FolderSyncRequest['kind'];
  result: FolderSyncReport['result'] | 'refused' | 'threw';
  code?: string;
  brainId?: string;
  waitedMs: number;
  err?: unknown;
}>;

export interface FolderSyncServiceDeps {
  readonly home: string;
  readonly cliCommand: string;
  readonly productName: string;
  readonly hostKind: 'app' | 'cli';
  readonly appSignedIn: () => boolean;
  readonly manager: FolderSyncManager;
  readonly bindings: () => readonly CloudFolderBinding[];
  readonly syncing: <T>(work: () => Promise<T>) => Promise<T>;
  readonly ensureCredential: (brainUrl: string) => Promise<void>;
  readonly cloud: () => Promise<FolderSyncCloud | FolderSyncRefusal>;
  readonly pending: PendingFolderBrains;
  readonly lockHolder: (
    brainUrl: string,
    folder: string,
  ) => Promise<{ readonly pid: number; readonly lockPath: string } | null>;
  readonly event?: (fields: FolderSyncCallEvent, message: string) => void;
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly quietMs?: number;
}

export type FolderSyncService = (
  request: FolderSyncRequest,
  signal: AbortSignal,
) => Promise<FolderSyncReply>;

interface SyncedBrain extends FolderSyncBrain {
  readonly projectUrl: string;
  readonly uploadTo: string;
  readonly selector: string;
}

type CloudRefusal = Extract<CloudCall<never>, { kind: 'refused' }>;

const FOLDER_SIZE_ENTRY_LIMIT = 200_000;

function refused(
  code: FolderSyncRefusalCode,
  message: string,
  extra: Omit<FolderSyncRefusal, 'kind' | 'code' | 'message' | 'retryable'> = {},
  retryable = false,
): FolderSyncRefusal {
  return { kind: 'refused', code, message, retryable, ...extra };
}

function cloudRefused(
  refusal: CloudRefusal,
  extra: Omit<FolderSyncRefusal, 'kind' | 'code' | 'message' | 'retryable'> = {},
): FolderSyncRefusal {
  return refused(refusal.code, refusal.message, extra, refusal.retryable);
}

const CREATION_FAILED_MESSAGE = 'Cloud could not create the brain.';

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function newBrainIn(workspace: CloudWorkspace): string {
  if (workspace.kind === 'personal')
    return `a new Cloud brain in the personal workspace ${workspace.name}, which only you can open`;
  if (workspace.kind === 'team')
    return `a new Cloud brain in the workspace ${workspace.name}, which everyone in that workspace can open`;
  return `a new Cloud brain in the workspace ${workspace.name}`;
}

function existingBrain(qualifiedName: string, audience: CloudBrain['audience']): string {
  if (audience === 'team')
    return `the Cloud brain ${qualifiedName}, which everyone in its workspace can open`;
  if (audience === 'restricted')
    return `the Cloud brain ${qualifiedName}, which only the people added to it can open`;
  return `the Cloud brain ${qualifiedName}`;
}

function onDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export interface FolderSize {
  readonly files: number;
  readonly bytes: number;
  readonly complete: boolean;
}

export async function folderSize(folder: string): Promise<FolderSize> {
  let files = 0;
  let bytes = 0;
  let seen = 0;
  let complete = true;
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (++seen > FOLDER_SIZE_ENTRY_LIMIT) {
        complete = false;
        return;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && !isReservedConfigSegment(entry.name)) await walk(path);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += (await lstat(path)).size;
        } catch {
          complete = false;
        }
      }
    }
  };
  await walk(folder);
  return { files, bytes, complete };
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function folderContents(size: FolderSize): string {
  const counted = `${size.files} files (${sizeText(size.bytes)})`;
  return size.complete ? counted : `at least ${counted}`;
}

function blockerText(blocker: CloudFolderGitBlocker): string {
  switch (blocker.kind) {
    case 'detached':
      return `the repository at ${blocker.coverageRoot || 'the top of the folder'} has no branch checked out`;
    case 'submodule':
      return `${blocker.path} is a Git submodule (${blocker.state}), which folder sync cannot follow`;
    case 'unverified':
      return `the repository at ${blocker.path ?? blocker.coverageRoot ?? 'the top of the folder'} could not be checked (${blocker.cause})`;
  }
}

type UnattendedBranches =
  | { readonly kind: 'none' }
  | { readonly kind: 'selections'; readonly selections: readonly CloudFolderBranchSelection[] }
  | { readonly kind: 'blocked'; readonly message: string };

function unattendedBranches(proposal: CloudFolderBranchProposal | null): UnattendedBranches {
  if (proposal === null || isPlainFolder(proposal)) return { kind: 'none' };
  if (!proposal.confirmable)
    return {
      kind: 'blocked',
      message: `A Git repository in that folder cannot be synced as it is: ${proposal.blockers.map(blockerText).join('; ')}. Change that, then try again.`,
    };
  if (proposal.blockers.some((blocker) => blocker.kind === 'detached')) return { kind: 'none' };
  return {
    kind: 'selections',
    selections: proposal.repositories.flatMap((repository) =>
      repository.suggestedRef === null
        ? []
        : [{ coverageRoot: repository.coverageRoot, branchRef: repository.suggestedRef }],
    ),
  };
}

const PREFLIGHT_CODES: Readonly<
  Record<Extract<FolderPreflight, { ok: false }>['reason'], FolderSyncRefusalCode>
> = {
  'folder-missing': 'folder-missing',
  'not-a-folder': 'not-a-folder',
  error: 'folder-unreadable',
  'unsafe-location': 'unsafe-location',
  'inside-project': 'inside-brain',
  'already-bound': 'already-bound',
  'non-empty': 'non-empty',
  'unsupported-project-filesystem': 'unsupported-project-filesystem',
  cancelled: 'upload-consent-required',
  locked: 'already-bound',
  cap: 'brain-create-failed',
  unavailable: 'cloud-unavailable',
  'branches-blocked': 'git-branches-required',
  'branch-selection-stale': 'git-branches-required',
  'not-original': 'already-bound',
};

const ADVICE_CODES: Readonly<
  Record<
    CloudFolderBindAdvice,
    { readonly code: FolderSyncRefusalCode; readonly retryable: boolean }
  >
> = {
  'choose-folder': { code: 'folder-unreadable', retryable: false },
  reconnect: { code: 'cloud-unavailable', retryable: true },
  'request-access': { code: 'brain-action-permission', retryable: false },
  'project-missing': { code: 'cloud-brain-required', retryable: false },
  update: { code: 'cloud-unavailable', retryable: false },
  retry: { code: 'cloud-unavailable', retryable: true },
};

const needsAppUpdate = (hold: CloudFolderSafetyHold): boolean =>
  hold.kind === 'protocol-upgrade-required' &&
  cloudFolderHoldCauses(hold).some((cause) => cause.detail.cause === 'client-outdated');

export function createFolderSyncService(deps: FolderSyncServiceDeps): FolderSyncService {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 1_000;
  const { manager, cliCommand } = deps;
  const signInCode: FolderSyncRefusalCode =
    deps.hostKind === 'app' ? 'cloud-sign-in-required' : 'cloud-cli-sign-in-required';

  const syncCommand = (folder: string) =>
    `${cliCommand} brains sync_folder --op.folder ${commandWord(folder)}`;

  const keepsSyncing = (folder: string) =>
    `The ${deps.productName} app keeps this folder in sync while it is open or its icon is on. With both off, sync stops about two minutes after this call: call \`sync_folder\` again for another pass, run \`${syncCommand(folder)} --watch\` in a terminal to keep it syncing until Ctrl-C, or open the app.`;

  const whileRunning = (folder: string) =>
    `It works while sync runs, which this call keeps on for about two minutes; after that, call \`sync_folder\` (\`${syncCommand(folder)}\`) first.`;

  const blockedStep = (code: FolderSyncBlockedCode, brain: SyncedBrain, folder: string) => {
    const brainFlag = `--brain ${commandWord(brain.selector)}`;
    switch (code) {
      case 'review-pending':
        return `Sync paused before a large change. Review it with \`${cliCommand} folder-sync review ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'conflict':
        return `A page changed on both sides. See which pages and what each needs with \`${cliCommand} folder-sync status ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'git-branches-required':
        return `Git needs a branch choice. See what it needs with \`${cliCommand} folder-sync status ${brainFlag}\`; when it names \`branch\`, \`${cliCommand} folder-sync branch ${brainFlag}\` syncs the brain with the checked-out branch. ${whileRunning(folder)}`;
      case 'auth-expired':
        return `Sign in again with \`${cliCommand} login\`, then run \`${syncCommand(folder)}\`.`;
      case 'locked':
        return 'Another program syncs this folder now. Close it, then run the sync again.';
      case 'folder-missing':
        return `The folder is gone. Put it back where it was, then run \`${cliCommand} folder-sync reconnect ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'disk-full':
        return `The disk is full. Free some space, then run \`${syncCommand(folder)}\`.`;
      case 'offline':
        return `Cloud cannot be reached. Run \`${syncCommand(folder)}\` once you are online.`;
      case 'needs-attention':
      case 'error':
        return `See what stops it with \`${cliCommand} folder-sync status ${brainFlag}\`. ${whileRunning(folder)}`;
    }
  };

  const updateStep = (brain: SyncedBrain, folder: string) =>
    `OpenKnowledge Cloud needs a newer version of this app to sync this folder, so sync is paused. Ask the user to do this: ${brainCliUpdateAdvice()}. The folder stays linked to the Cloud brain ${brain.qualifiedName}, so do not make another brain for it: after the update, call \`sync_folder\` or run \`${syncCommand(folder)}\` to finish syncing with that brain.`;

  const report = async (
    outcome: FolderSyncOutcome,
    state: CloudFolderState | null,
    brain: SyncedBrain,
    folder: string,
    created: boolean,
  ): Promise<FolderSyncReport> => {
    const { projectUrl: _brainUrl, uploadTo: _uploadTo, selector: _selector, ...shown } = brain;
    const pass = {
      created,
      brain: shown,
      folder,
      phase: state?.phase ?? null,
      pending: state?.pending ?? 0,
    };
    if (outcome.kind === 'settled')
      return { result: 'synced', ...pass, next: `Synced. ${keepsSyncing(folder)}` };
    if (outcome.kind === 'progressing')
      return {
        result: 'syncing',
        ...pass,
        next: `Sync is still working, and keeps working for about two minutes after this call. Call \`sync_folder\` again, or run \`${syncCommand(folder)}\`, to wait for it.`,
      };
    const holder =
      outcome.code === 'locked' ? await deps.lockHolder(brain.projectUrl, folder) : null;
    const problem = state === null ? null : folderSyncRecordsProblem(state);
    const step =
      problem === null
        ? state?.pauseReason === null && state.safety?.holds.some(needsAppUpdate)
          ? updateStep(brain, folder)
          : blockedStep(outcome.code, brain, folder)
        : folderSyncRecordsText(
            folderSyncRecordsGuidance(problem, { brainUrl: brain.projectUrl, folder, cliCommand }),
          ).join('\n');
    const blocked: FolderSyncBlocked = {
      code: outcome.code,
      message:
        holder === null
          ? step
          : `Process ${holder.pid} holds the folder lock ${holder.lockPath}. ${step}`,
      ...(holder === null ? {} : { holderPid: holder.pid, lockPath: holder.lockPath }),
    };
    return { result: 'blocked', ...pass, blocked, next: blocked.message };
  };

  const settle = async (
    brain: SyncedBrain,
    folder: string,
    created: boolean,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReport> => {
    const { outcome, state } = await settleFolderPass(manager, brain.projectUrl, {
      deadline,
      signal,
      now,
      ...(deps.quietMs === undefined ? {} : { quietMs: deps.quietMs }),
    });
    return report(outcome, state, brain, folder, created);
  };

  const consentText = (size: FolderSize, uploadTo: string) =>
    `The folder has ${folderContents(size)}, to be uploaded to ${uploadTo}. That needs the user's consent: tell the user the folder, the file count, the size and who will be able to open the files, ask, and only after a yes call again with uploadConsent.`;

  const consentRefusal = async (folder: string, uploadTo: string): Promise<FolderSyncRefusal> => {
    const size = await folderSize(folder);
    return refused('upload-consent-required', consentText(size, uploadTo), {
      folder,
      files: size.files,
      bytes: size.bytes,
      countComplete: size.complete,
      uploadTo,
    });
  };

  const retryOf = (
    qualifiedName: string,
    folder: string,
    uploadConsent: boolean,
  ): FolderSyncRetry => ({
    command: `${cliCommand} brains bind_folder --brain ${commandWord(qualifiedName)} --op.folder ${commandWord(folder)}${uploadConsent ? ' --op.uploadConsent' : ''}`,
    brain: qualifiedName,
    op: { kind: 'bind_folder', folder, uploadConsent },
  });

  const bindRefusal = (
    bound: Exclude<CloudFolderBindResult, CloudFolderLinkedResult>,
    consentWithheld: boolean,
    branchesBlockedText: string | null,
  ): {
    readonly code: FolderSyncRefusalCode;
    readonly retryable: boolean;
    readonly message: string;
  } => {
    if (consentWithheld)
      return { code: 'upload-consent-required', retryable: false, message: bound.message };
    if (branchesBlockedText !== null)
      return { code: 'git-branches-required', retryable: false, message: branchesBlockedText };
    if (bound.reason === 'cancelled')
      return { code: 'git-branches-required', retryable: false, message: bound.message };
    if (bound.reason === 'error' && bound.advice !== undefined)
      return { ...ADVICE_CODES[bound.advice], message: bound.message };
    if (bound.reason === 'unavailable')
      return bound.message === ACCOUNT_CHANGED_REFUSAL.message
        ? { code: 'cloud-unavailable', retryable: true, message: bound.message }
        : { code: signInCode, retryable: false, message: bound.message };
    return { code: PREFLIGHT_CODES[bound.reason], retryable: false, message: bound.message };
  };

  const bindAndSettle = (
    brain: SyncedBrain,
    folder: string,
    uploadConsent: () => boolean,
    created: boolean,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> =>
    deps.syncing(async (): Promise<FolderSyncReply> => {
      await deps.ensureCredential(brain.projectUrl);
      let consentWithheld = false;
      let branchesBlockedText: string | null = null;
      const bound = await manager.bind(brain.projectUrl, brain.name, folder, {
        confirmSeedFolder: async () => {
          const given = uploadConsent();
          consentWithheld = !given;
          return given;
        },
        chooseBranches: async ({ proposal }) => {
          const choice = unattendedBranches(proposal);
          if (choice.kind === 'blocked') branchesBlockedText = choice.message;
          return choice.kind === 'selections' ? choice.selections : null;
        },
      });
      if (!cloudFolderLinked(bound)) {
        const failure = bindRefusal(bound, consentWithheld, branchesBlockedText);
        if (!created) {
          if (failure.code === 'upload-consent-required')
            return consentRefusal(folder, brain.uploadTo);
          return refused(
            failure.code,
            failure.message,
            {
              folder,
              ...(bound.unsafeLocation === undefined
                ? {}
                : { unsafeLocation: bound.unsafeLocation }),
            },
            failure.retryable,
          );
        }
        const retry = retryOf(brain.qualifiedName, folder, uploadConsent());
        const { projectUrl: _brainUrl, uploadTo: _uploadTo, selector: _selector, ...shown } = brain;
        const consent =
          failure.code === 'upload-consent-required'
            ? consentText(await folderSize(folder), brain.uploadTo)
            : null;
        return {
          kind: 'report',
          report: {
            result: 'created-not-synced',
            created: true,
            brain: shown,
            folder,
            failure: { code: failure.code, message: consent ?? failure.message },
            retry,
            next:
              consent === null
                ? `The Cloud brain exists but the folder is not syncing with it. Fix what the failure names, then run \`${retry.command}\`, or call \`bind_folder\` with \`retry.brain\` and \`retry.op\`; it uses the same brain.`
                : `The Cloud brain exists, but the folder now holds files and nothing was uploaded. ${consent} Only if the user agrees, finish by running \`${retry.command} --op.uploadConsent\` or by calling \`bind_folder\` with \`retry.brain\` and \`retry.op\` with uploadConsent true; it uses the same brain.`,
          },
        };
      }
      if (deps.pending.get(bound.folder) !== null) deps.pending.drop(bound.folder);
      deps.pending.forgetDestination(bound.folder);
      return {
        kind: 'report',
        report: await settle(brain, bound.folder, created, deadline, signal),
      };
    });

  const syncedBrain = (
    brain: CloudBrain,
    knownWorkspaceAlias: string | null,
  ): SyncedBrain | FolderSyncRefusal => {
    const workspaceAlias = knownWorkspaceAlias ?? brain.workspaceId;
    if (brain.projectUrl === null)
      return refused(
        'cloud-unavailable',
        'The Cloud brain has no address yet. Try again shortly.',
        {},
        true,
      );
    return {
      id: brain.id,
      name: brain.name,
      alias: brain.alias,
      qualifiedName: `${workspaceAlias}/${brain.alias}`,
      url: brain.url ?? brain.projectUrl,
      projectUrl: brain.projectUrl,
      uploadTo: existingBrain(`${workspaceAlias}/${brain.alias}`, brain.audience),
      selector:
        knownWorkspaceAlias === null ? brain.projectUrl : `${workspaceAlias}/${brain.alias}`,
    };
  };

  const resolveFolder = (folder: string, cwd: string | undefined): string | FolderSyncRefusal =>
    agentFolderPath(folder, cwd, deps.home) ??
    refused(
      'folder-not-absolute',
      `The folder ${folder} is not an absolute path. Pass the full path to the folder.`,
    );

  const checkedFolder = async (
    folder: string,
    cwd: string | undefined,
  ): Promise<Extract<FolderPreflight, { ok: true }> | FolderSyncRefusal> => {
    const path = resolveFolder(folder, cwd);
    if (typeof path !== 'string') return path;
    const checked = await manager.preflightFolder(path);
    if (checked.ok) return checked;
    return refused(PREFLIGHT_CODES[checked.reason], checked.message, {
      folder: path,
      ...(checked.unsafeLocation === undefined ? {} : { unsafeLocation: checked.unsafeLocation }),
    });
  };

  const waitForBrain = async (
    cloud: FolderSyncCloud,
    accepted: { readonly brainId: string },
    deadline: number,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'ready'; readonly brain: CloudBrain }
    | { readonly kind: 'failed'; readonly message: string }
    | { readonly kind: 'refused'; readonly refusal: CloudRefusal }
    | { readonly kind: 'pending'; readonly lastRefusal: CloudRefusal | null }
  > => {
    for (;;) {
      let lastRefusal: CloudRefusal | null = null;
      const creation = await cloud.creation(accepted.brainId);
      if (creation.kind === 'refused') {
        if (!creation.retryable) return { kind: 'refused', refusal: creation };
        lastRefusal = creation;
      }
      if (creation.kind === 'answered' && creation.value.status === 'failed')
        return { kind: 'failed', message: CREATION_FAILED_MESSAGE };
      if (creation.kind === 'answered' && creation.value.status === 'succeeded') {
        const brain = await cloud.brain(accepted.brainId);
        if (brain.kind === 'refused') {
          if (!brain.retryable) return { kind: 'refused', refusal: brain };
          lastRefusal = brain;
        }
        if (brain.kind === 'answered' && brain.value.projectUrl !== null)
          return { kind: 'ready', brain: brain.value };
      }
      if (now() + pollMs > deadline || signal.aborted) return { kind: 'pending', lastRefusal };
      await sleep(pollMs, undefined, { signal }).catch(() => undefined);
    }
  };

  const recordedDestination = (origin: string, folder: string) => {
    const recorded = deps.pending.destination(folder);
    return recorded !== null && recorded.origin === origin ? recorded : null;
  };

  const recordDestination = (
    origin: string,
    folder: string,
    workspaceId: string,
    nameRequired?: boolean,
  ): string => {
    const asked = randomUUID();
    deps.pending.setDestination({
      folder,
      origin,
      workspaceId,
      nameRequired: nameRequired ?? recordedDestination(origin, folder)?.nameRequired ?? false,
      asked,
    });
    return asked;
  };

  const lastAsked = (origin: string, folder: string) =>
    recordedDestination(origin, folder)?.asked ?? null;

  const recordDestinationIfUnmoved = (
    origin: string,
    folder: string,
    askedBefore: string | null,
    workspaceId: string,
    nameRequired?: boolean,
  ): string | null =>
    lastAsked(origin, folder) === askedBefore
      ? recordDestination(origin, folder, workspaceId, nameRequired)
      : askedBefore;

  const askedAboutAnother = (
    origin: string,
    folder: string,
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
    workspaceId: string,
  ) =>
    request.workspaceId === undefined &&
    (recordedDestination(origin, folder)?.workspaceId ?? workspaceId) !== workspaceId;

  const dropOwned = (record: PendingFolderBrain) => {
    if (deps.pending.get(record.folder)?.idempotencyKey === record.idempotencyKey)
      deps.pending.drop(record.folder);
  };

  const ASK_WHICH =
    'Ask the user which workspace to use instead, then call again with its ID as workspaceId; for a folder with files, set uploadConsent only after the user agrees to upload it to that workspace.';

  const CHOOSE_AGAIN = `Nothing was uploaded there. ${ASK_WHICH}`;

  const DESTINATION_GONE = `The workspace this folder was going to is no longer available. ${CHOOSE_AGAIN}`;

  const listedChoices = async (
    cloud: FolderSyncCloud,
    refusal: FolderSyncRefusal,
    lost: string,
    signal?: AbortSignal,
    noneCanHold: string = sentence(refusal.message),
  ): Promise<FolderSyncRefusal> => {
    if (signal?.aborted) return { ...refusal, message: lost };
    const listed = await cloud.workspaces().catch(
      (): CloudRefusal => ({
        kind: 'refused',
        code: 'cloud-unavailable',
        message: '',
        sent: 'not-applied',
        retryable: true,
      }),
    );
    if (listed.kind === 'refused')
      return {
        ...refusal,
        message: `${lost} ${
          isSignInRefusal(listed.code)
            ? 'Sign in again to see the workspaces this account can use.'
            : 'The workspaces this account can use could not be listed right now; call again shortly to see them.'
        }`,
      };
    const workspaces = listed.value
      .filter((workspace) => workspace.canCreateBrains)
      .map((workspace) => ({ id: workspace.id, name: workspace.name }));
    return workspaces.length === 0
      ? {
          ...refusal,
          message: `${noneCanHold} No other workspace this account belongs to can hold a new brain.`,
        }
      : { ...refusal, message: lost, workspaces };
  };

  const withWorkspaceChoices = async (
    cloud: FolderSyncCloud,
    refusal: FolderSyncRefusal,
    folder: string,
    workspaceId: string,
    askedBefore: string | null,
    signal?: AbortSignal,
  ): Promise<FolderSyncRefusal> => {
    if (refusal.code !== 'workspace-required') return refusal;
    recordDestinationIfUnmoved(cloud.origin, folder, askedBefore, workspaceId, true);
    return listedChoices(cloud, refusal, `${sentence(refusal.message)} ${CHOOSE_AGAIN}`, signal);
  };

  const workspaceFor = async (
    cloud: FolderSyncCloud,
    requested: string | undefined,
    folder: string,
    consented: boolean,
  ): Promise<CloudWorkspace | FolderSyncRefusal> => {
    const listed = await cloud.workspaces();
    if (listed.kind === 'refused') return cloudRefused(listed);
    const able = listed.value.filter((workspace) => workspace.canCreateBrains);
    const candidates = able.map((workspace) => ({ id: workspace.id, name: workspace.name }));
    const recorded = recordedDestination(cloud.origin, folder);
    if (requested === undefined && recorded?.nameRequired === true)
      return refused('workspace-required', DESTINATION_GONE, { workspaces: candidates });
    if (requested !== undefined) {
      const named = able.find(
        (workspace) => workspace.id === requested || workspace.alias === requested,
      );
      if (named !== undefined) return named;
      return refused(
        'workspace-required',
        `No workspace named ${requested} can hold a new brain for this account. Pass one of the listed workspaces as workspaceId.`,
        { workspaces: candidates },
      );
    }
    const only = able.length === 1 ? able[0] : undefined;
    if (only !== undefined && consented && recorded !== null && recorded.workspaceId !== only.id)
      return refused('workspace-required', DESTINATION_GONE, { workspaces: candidates });
    if (only !== undefined) return only;
    return refused(
      'workspace-required',
      able.length === 0
        ? 'No workspace this account belongs to can hold a new brain.'
        : 'More than one workspace can hold the brain. Ask the user which, then pass its ID as workspaceId.',
      { workspaces: candidates },
    );
  };

  const asksForRecorded = (
    recorded: PendingFolderBrain,
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
  ) =>
    (request.workspaceId === undefined ||
      request.workspaceId === recorded.workspaceId ||
      request.workspaceId === recorded.workspaceAlias) &&
    (request.name === undefined || request.name === recorded.name) &&
    (request.alias === undefined || request.alias === recorded.alias);

  const recordStands = async (
    cloud: FolderSyncCloud,
    brainId: string,
  ): Promise<boolean | 'failed' | FolderSyncRefusal> => {
    if (
      deps
        .bindings()
        .some((binding) => parseCloudBrainUrl(binding.projectUrl)?.projectId === brainId)
    )
      return false;
    const brain = await cloud.brain(brainId);
    if (brain.kind === 'answered') return brain.value.creationFailed ? 'failed' : true;
    if (brain.code === 'cloud-brain-required') return false;
    return cloudRefused(brain);
  };

  const namesDestination = (request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>) =>
    request.workspaceId !== undefined || request.name !== undefined || request.alias !== undefined;

  const askedElsewhereRefusal = (
    cloud: FolderSyncCloud,
    recorded: PendingFolderBrain,
    elsewhere: string,
    signal?: AbortSignal,
  ): Promise<FolderSyncRefusal> => {
    const refusal = refused('workspace-required', elsewhere);
    if (recorded.brainId === null)
      return listedChoices(cloud, refusal, `${elsewhere} ${ASK_WHICH}`, signal);
    const made = `${recorded.workspaceAlias}/${recorded.alias}`;
    const finish = `${elsewhere} Cloud already made the brain ${made} from this folder. To finish it, call again with ${recorded.workspaceId} as workspaceId, setting uploadConsent only after the user agrees to upload the folder there.`;
    return listedChoices(
      cloud,
      refusal,
      `${finish} For another workspace, ask the user to delete ${made} in OpenKnowledge Cloud first, then call again with that workspace's ID as workspaceId, setting uploadConsent only after the user agrees to upload the folder to that workspace.`,
      signal,
      finish,
    );
  };

  const replayed = async (
    cloud: FolderSyncCloud,
    recorded: PendingFolderBrain,
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
  ): Promise<
    { readonly record: PendingFolderBrain; readonly fromEarlierCall: true } | FolderSyncRefusal
  > => {
    if (!askedAboutAnother(recorded.origin, recorded.folder, request, recorded.workspaceId))
      return { record: recorded, fromEarlierCall: true };
    return askedElsewhereRefusal(
      cloud,
      recorded,
      `An earlier call started making a brain from this folder in ${recorded.workspaceAlias}, but the user was last asked about uploading it to another workspace, so nothing was uploaded.`,
    );
  };

  const pendingRecord = async (
    cloud: FolderSyncCloud,
    folder: string,
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
    askedBefore: string | null,
  ): Promise<
    { readonly record: PendingFolderBrain; readonly fromEarlierCall: boolean } | FolderSyncRefusal
  > => {
    const recorded = deps.pending.get(folder);
    if (recorded !== null && recorded.origin === cloud.origin) {
      const asks = asksForRecorded(recorded, request);
      if (recorded.brainId === null) {
        if (asks) return replayed(cloud, recorded, request);
      } else {
        const stands = await recordStands(cloud, recorded.brainId);
        if (stands === 'failed' && !namesDestination(request))
          return refused(
            'brain-create-failed',
            `The Cloud brain ${recorded.workspaceAlias}/${recorded.alias} that an earlier call started making from this folder failed and was not made. To make a new brain from this folder, call again with its workspaceId, name or alias.`,
            { folder },
          );
        if (typeof stands === 'object') return stands;
        if (stands === true && asks) return replayed(cloud, recorded, request);
        if (stands === true)
          return refused(
            'invalid-arguments',
            `This folder is already being made into the Cloud brain ${recorded.workspaceAlias}/${recorded.alias}, named ${recorded.name}. Call again without name, alias and workspaceId to finish that brain. For a different brain, ask the user to delete ${recorded.workspaceAlias}/${recorded.alias} in OpenKnowledge Cloud first, then call again.`,
            { folder },
          );
      }
      dropOwned(recorded);
    }
    const workspace = await workspaceFor(cloud, request.workspaceId, folder, true);
    if (workspace.kind === 'refused') return workspace;
    const name = request.name ?? basename(folder).trim();
    let alias = request.alias;
    if (alias === undefined) {
      const preview = await cloud.previewAlias(workspace.id, name);
      if (preview.kind === 'refused')
        return withWorkspaceChoices(
          cloud,
          cloudRefused(preview),
          folder,
          workspace.id,
          askedBefore,
        );
      if (askedAboutAnother(cloud.origin, folder, request, workspace.id)) {
        const askedMeanwhile =
          'While this call was preparing the brain, the user was asked about uploading this folder to another workspace, so nothing was uploaded.';
        return listedChoices(
          cloud,
          refused('workspace-required', askedMeanwhile),
          `${askedMeanwhile} ${ASK_WHICH}`,
        );
      }
      alias = preview.value;
    }
    const record: PendingFolderBrain = {
      folder,
      origin: cloud.origin,
      workspaceId: workspace.id,
      workspaceAlias: workspace.alias,
      name,
      alias,
      idempotencyKey: randomUUID(),
      brainId: null,
    };
    deps.pending.put(record);
    return { record, fromEarlierCall: false };
  };

  const newBrainDestination = async (
    cloud: FolderSyncCloud,
    folder: string,
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
  ): Promise<string | FolderSyncRefusal> => {
    const recorded = deps.pending.get(folder);
    const workspace = await workspaceFor(
      cloud,
      recorded !== null && recorded.origin === cloud.origin && asksForRecorded(recorded, request)
        ? recorded.workspaceId
        : request.workspaceId,
      folder,
      false,
    );
    if (workspace.kind === 'refused') return workspace;
    recordDestination(cloud.origin, folder, workspace.id);
    return newBrainIn(workspace);
  };

  const isSignInRefusal = (code: FolderSyncRefusalCode) =>
    code === 'cloud-sign-in-required' || code === 'cloud-cli-sign-in-required';

  const createRefused = (
    refusal: CloudRefusal,
    record: PendingFolderBrain,
    fromEarlierCall: boolean,
    uploadConsent: boolean,
  ): FolderSyncRefusal => {
    const { folder } = record;
    if (!fromEarlierCall) {
      if (refusal.sent === 'not-applied') dropOwned(record);
      return cloudRefused(refusal, { folder });
    }
    if (refusal.retryable || isSignInRefusal(refusal.code) || refusal.code === 'workspace-required')
      return cloudRefused(refusal, { folder });
    const made = `${record.workspaceAlias}/${record.alias}`;
    if (refusal.code === 'client-outdated')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} ${record.brainId === null ? `An earlier call from this folder may already have made the brain ${made}` : `The brain ${made}, which an earlier call made from this folder, exists`}. After the update, call again with the same arguments: that call finishes this brain instead of making another.`,
        { folder },
      );
    if (refusal.sent === 'unknown')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} Cloud may still have made the brain ${made} from this folder, so the next call resends the same request and finishes that brain if it exists.`,
        { folder },
      );
    const bindRoute = `call \`bind_folder\` with brain ${made}, folder ${folder}${uploadConsent ? ' and uploadConsent true' : ''}, or run \`${retryOf(made, folder, uploadConsent).command}\``;
    if (record.brainId !== null) {
      if (refusal.code === 'cloud-brain-required') {
        dropOwned(record);
        return refused(
          refusal.code,
          `${sentence(refusal.message)} The brain ${made}, which an earlier call made from this folder, is gone, so the next call makes a new one.`,
          { folder },
        );
      }
      return refused(
        refusal.code,
        `${sentence(refusal.message)} The brain ${made}, which an earlier call made from this folder, exists. To sync the folder with it, ${bindRoute}.`,
        { folder },
      );
    }
    dropOwned(record);
    if (refusal.code === 'alias-taken')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} No brain was made from this folder. Call again without alias to take a free one, or pass another alias.`,
        { folder },
      );
    return refused(
      refusal.code,
      `${sentence(refusal.message)} An earlier call from this folder may already have made the brain ${made} before this answer. If listing brains shows it, ${bindRoute}; otherwise fix what the message names and call again.`,
      { folder },
    );
  };

  const createFromFolder = async (
    request: Extract<FolderSyncRequest, { kind: 'create_from_folder' }>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const checked = await checkedFolder(request.folder, request.cwd);
    if ('kind' in checked) return checked;
    const { folder } = checked;
    const branches = unattendedBranches(await manager.branchProposal(folder));
    if (branches.kind === 'blocked')
      return refused('git-branches-required', `${branches.message} No Cloud brain was created.`, {
        folder,
      });
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    if (checked.populated && !request.uploadConsent) {
      const destination = await newBrainDestination(cloud, folder, request);
      if (typeof destination !== 'string') return destination;
      return consentRefusal(folder, destination);
    }
    const askedBefore = lastAsked(cloud.origin, folder);
    const pendingBrain = await pendingRecord(cloud, folder, request, askedBefore);
    if ('kind' in pendingBrain) return pendingBrain;
    const { record, fromEarlierCall } = pendingBrain;
    const asked = recordDestinationIfUnmoved(cloud.origin, folder, askedBefore, record.workspaceId);
    const accepted = await cloud.createBrain({
      workspaceId: record.workspaceId,
      name: record.name,
      alias: record.alias,
      idempotencyKey: record.idempotencyKey,
    });
    if (accepted.kind === 'refused')
      return withWorkspaceChoices(
        cloud,
        createRefused(accepted, record, fromEarlierCall, request.uploadConsent),
        record.folder,
        record.workspaceId,
        asked,
        signal,
      );
    recordDestinationIfUnmoved(cloud.origin, folder, asked, record.workspaceId, false);
    const { failed } = accepted.value;
    const made = { ...record, brainId: accepted.value.brainId };
    if (failed === undefined && deps.pending.get(folder)?.idempotencyKey === record.idempotencyKey)
      deps.pending.put(made);
    const ready =
      failed === undefined
        ? await waitForBrain(cloud, accepted.value, deadline, signal)
        : ({ kind: 'failed', message: CREATION_FAILED_MESSAGE } as const);
    if (ready.kind === 'failed') {
      dropOwned(record);
      return refused('brain-create-failed', ready.message, { folder }, true);
    }
    if (ready.kind === 'refused') {
      if (ready.refusal.code === 'cloud-brain-required') {
        dropOwned(record);
        return refused(
          'cloud-brain-required',
          'The Cloud brain this folder was being made into is gone, so nothing was synced. Call again to make a new one.',
          { folder },
          true,
        );
      }
      return cloudRefused(ready.refusal, { folder });
    }
    const stillAsked = () => !askedAboutAnother(cloud.origin, folder, request, record.workspaceId);
    if (!stillAsked())
      return askedElsewhereRefusal(
        cloud,
        made,
        'While this call was making the brain, the user was asked about uploading this folder to another workspace, so nothing was uploaded.',
        signal,
      );
    if (ready.kind === 'pending') {
      const op = {
        kind: 'create_from_folder' as const,
        folder,
        name: record.name,
        alias: record.alias,
        workspaceId: record.workspaceId,
        uploadConsent: request.uploadConsent,
      };
      const command = `${cliCommand} brains create_from_folder --op.folder ${commandWord(folder)} --op.workspaceId ${commandWord(record.workspaceId)} --op.name ${commandWord(record.name)} --op.alias ${commandWord(record.alias)}${request.uploadConsent ? ' --op.uploadConsent' : ''}`;
      return {
        kind: 'report',
        report: {
          result: 'created-not-synced',
          created: true,
          brain: {
            id: accepted.value.brainId,
            name: record.name,
            alias: record.alias,
            qualifiedName: `${record.workspaceAlias}/${record.alias}`,
            url: cloud.origin,
          },
          folder,
          failure:
            ready.lastRefusal === null
              ? { code: 'brain-not-ready', message: 'Cloud is still preparing the brain.' }
              : { code: ready.lastRefusal.code, message: ready.lastRefusal.message },
          retry: { command, op },
          next: `${
            ready.lastRefusal === null
              ? 'Cloud is still preparing the brain.'
              : `Cloud could not be read while the brain was being made: ${sentence(ready.lastRefusal.message)}`
          } Shortly, call \`create_from_folder\` again with \`retry.op\`, or run \`${command}\`; either finishes the same brain.`,
        },
      };
    }
    const brain = syncedBrain(ready.brain, record.workspaceAlias);
    if ('kind' in brain) return brain;
    return bindAndSettle(
      brain,
      folder,
      () => request.uploadConsent && stillAsked(),
      true,
      deadline,
      signal,
    );
  };

  const brainById = async (
    cloud: FolderSyncCloud,
    brainId: string,
  ): Promise<SyncedBrain | FolderSyncRefusal> => {
    const found = await cloud.brain(brainId);
    if (found.kind === 'refused') return cloudRefused(found);
    const named = await cloud.workspaceAlias(found.value.workspaceId);
    return syncedBrain(found.value, named.kind === 'answered' ? named.value : null);
  };

  const bindFolder = async (
    request: Extract<FolderSyncRequest, { kind: 'bind_folder' }>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const folder = resolveFolder(request.folder, request.cwd);
    if (typeof folder !== 'string') return folder;
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    const brain = await brainById(cloud, request.brainId);
    if ('kind' in brain) return brain;
    return bindAndSettle(brain, folder, () => request.uploadConsent, false, deadline, signal);
  };

  const notBound = () =>
    refused(
      'not-bound',
      `That folder or brain is not synced on this computer. Sync a folder first with \`${cliCommand} brains create_from_folder\` or \`${cliCommand} brains bind_folder\`.`,
    );

  const syncFolder = async (
    request: Extract<FolderSyncRequest, { kind: 'sync_folder' }>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    let binding: CloudFolderBinding | undefined;
    if ('folder' in request.target) {
      const path = resolveFolder(request.target.folder, request.cwd);
      if (typeof path !== 'string') return path;
      const real = onDisk(path);
      binding = deps
        .bindings()
        .find((entry) => entry.folder === path || onDisk(entry.folder) === real);
    } else {
      const { brainId } = request.target;
      binding = deps
        .bindings()
        .find((entry) => parseCloudBrainUrl(entry.projectUrl)?.projectId === brainId);
    }
    if (binding === undefined) return notBound();
    const brainId = parseCloudBrainUrl(binding.projectUrl)?.projectId;
    if (brainId === undefined) return notBound();
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    const brain = await brainById(cloud, brainId);
    if ('kind' in brain) return brain;
    const { folder } = binding;
    return deps.syncing(async () => {
      await deps.ensureCredential(brain.projectUrl);
      return {
        kind: 'report' as const,
        report: await settle(brain, folder, false, deadline, signal),
      };
    });
  };

  const answer = (request: FolderSyncRequest, signal: AbortSignal): Promise<FolderSyncReply> => {
    if (deps.hostKind === 'cli' && deps.appSignedIn())
      return Promise.resolve(
        refused(
          'app-account-owns-sync',
          `The ${deps.productName} app is signed in on this computer, so its folders sync with its account, while the app is open or its icon is on. Ask the user to open the app, then try again.`,
        ),
      );
    const deadline = now() + request.waitMs;
    switch (request.kind) {
      case 'create_from_folder':
        return createFromFolder(request, deadline, signal);
      case 'bind_folder':
        return bindFolder(request, deadline, signal);
      case 'sync_folder':
        return syncFolder(request, deadline, signal);
    }
  };

  const record = (
    request: FolderSyncRequest,
    startedAt: number,
    reply: FolderSyncReply | undefined,
    thrown: unknown,
  ) => {
    const waitedMs = Math.max(0, Math.round(now() - startedAt));
    const base = { event: 'folder-sync.call' as const, op: request.kind, waitedMs };
    if (reply === undefined) {
      deps.event?.(
        { ...base, result: 'threw', err: thrown },
        `folder sync ${request.kind} threw after ${waitedMs} ms`,
      );
      return;
    }
    if (reply.kind === 'refused') {
      deps.event?.(
        { ...base, result: 'refused', code: reply.code },
        `folder sync ${request.kind} refused (${reply.code}) after ${waitedMs} ms`,
      );
      return;
    }
    const { report: answered } = reply;
    const code =
      answered.result === 'blocked'
        ? answered.blocked.code
        : answered.result === 'created-not-synced'
          ? answered.failure.code
          : undefined;
    deps.event?.(
      {
        ...base,
        result: answered.result,
        brainId: answered.brain.id,
        ...(code === undefined ? {} : { code }),
      },
      `folder sync ${request.kind} answered ${answered.result} in ${waitedMs} ms`,
    );
  };

  return async (request, signal) => {
    const startedAt = now();
    let reply: FolderSyncReply | undefined;
    let thrown: unknown;
    try {
      reply = await answer(request, signal);
      return reply;
    } catch (error) {
      thrown = error;
      throw error;
    } finally {
      record(request, startedAt, reply, thrown);
    }
  };
}
