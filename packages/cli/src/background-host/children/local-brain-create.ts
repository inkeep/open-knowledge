import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type BrainServerStartFailure,
  type BrainServerStartFailureKind,
  type CreatedLocalBrain,
  type CreateLocalBrainRefusal,
  type CreateLocalBrainReply,
  type CreateLocalBrainRequest,
  isTransientStartFailure,
  type LocalBrainSource,
} from '@inkeep/openknowledge-core/server';
import { aliasBase, type LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { REJECTION_REASON_COPY, type RejectionReason } from '@inkeep/openknowledge-server';
import type { BrainCheckOutcome } from '../../brain-checks/ask.ts';
import type {
  FolderMade,
  FolderPreparation,
  FolderPreparationRequest,
} from '../../brain-checks/brain-folder-preparation.ts';
import type { CheckedBrain } from '../../brain-checks/questions.ts';
import {
  type FolderSystem,
  folderPermissionNotice,
  type ProtectedFolder,
  protectedFolderOf,
} from './protected-folder.ts';
import type { BrainSupervisor } from './supervisor.ts';

export const FOLDER_CHECK_BOUND_MS = 30_000;

type Rollback = 'undone' | 'not-undone' | 'unfinished';

interface CreateTrace {
  check?: Exclude<BrainCheckOutcome<unknown>['kind'], 'answered'>;
  rollback?: Rollback;
  listingFailed?: true;
}

export type LocalBrainCreateEvent = Readonly<{
  event: 'local-brain.create';
  via: 'agent';
  folderSource: LocalBrainSource;
  result: CreateLocalBrainReply['kind'] | 'threw';
  reason?: CreateLocalBrainRefusal;
  failure?: { readonly kind: BrainServerStartFailureKind };
  check?: CreateTrace['check'];
  rollback?: Rollback;
  listingFailed?: true;
  waitedMs: number;
}>;

export interface LocalBrainCreatorOptions {
  readonly supervisor: Pick<BrainSupervisor, 'openFolderForAgent'>;
  readonly prepare: (
    request: FolderPreparationRequest,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<FolderPreparation>>;
  readonly undo: (
    folder: string,
    made: FolderMade,
    signal: AbortSignal,
  ) => Promise<BrainCheckOutcome<{ readonly undone: boolean }>>;
  readonly discover: () => Promise<readonly CheckedBrain[]>;
  readonly checkBound?: () => Promise<void>;
  readonly now?: () => number;
  readonly event?: (fields: LocalBrainCreateEvent, message: string) => void;
  readonly protectedFolderSystem?: FolderSystem;
}

export interface LocalBrainCreator {
  create(request: CreateLocalBrainRequest): Promise<CreateLocalBrainReply>;
}

function refused(reason: CreateLocalBrainRefusal, message: string): CreateLocalBrainReply {
  return { kind: 'refused', reason, message };
}

function homeRelative(folder: string, home: string): string | undefined {
  if (folder === '~') return home;
  if (folder.startsWith('~/') || folder.startsWith('~\\')) return join(home, folder.slice(2));
  return folder.startsWith('~') ? undefined : folder;
}

export function agentFolderPath(
  folder: string,
  cwd: string | undefined,
  home = homedir(),
): string | undefined {
  const named = homeRelative(folder, home);
  if (named === undefined) return undefined;
  if (isAbsolute(named)) return resolve(named);
  return cwd === undefined ? undefined : resolve(cwd, named);
}

function unsafeRefusal(reason: RejectionReason): CreateLocalBrainReply {
  return reason === 'unreadable'
    ? refused('folder-unreadable', REJECTION_REASON_COPY.unreadable)
    : refused('unsafe-location', REJECTION_REASON_COPY[reason]);
}

function brainOf(entry: LocalBrainEntry | undefined): CreatedLocalBrain | undefined {
  if (entry === undefined || entry.kind !== 'imported') return undefined;
  return {
    id: entry.projectId,
    alias: entry.alias,
    qualifiedName: `${entry.scope}/${entry.alias}`,
    folder: entry.contentRoot,
    name: entry.name ?? basename(entry.contentRoot),
  };
}

function openFailure(failure: BrainServerStartFailure): CreateLocalBrainReply {
  if (failure.kind === 'project-database-missing')
    return refused(
      'brain-files-missing',
      "This folder's brain has lost its stored files, so it was not opened.",
    );
  return {
    kind: 'refused',
    reason: 'open-failed',
    message: failure.message,
    failure: failure.kind,
  };
}

function stillImporting(folder: string, brain?: CreatedLocalBrain): CreateLocalBrainReply {
  return {
    kind: 'opening',
    folder,
    ...(brain === undefined ? {} : { brain }),
    message: `The brain for ${folder} is still opening: its first import is running. Call brains again shortly to read it.`,
  };
}

function importsAgain(checked: CheckedBrain): boolean {
  const { entry } = checked;
  return (
    (entry.kind === 'imported' && entry.opening === true) ||
    (entry.kind === 'unavailable' &&
      (entry.reason === 'import-incomplete' || entry.reason === 'not-yet-named'))
  );
}

function askBeforeRetry(folder: ProtectedFolder): string {
  return `${folderPermissionNotice(folder)} Check with the user before retrying: ask them to answer any macOS request from OpenKnowledge to access this folder.`;
}

function checkUnfinished(folder: string): CreateLocalBrainReply {
  return refused(
    'folder-check-unavailable',
    `Checking ${folder} did not finish, so no brain was made or opened. Retry shortly.`,
  );
}

function prepareUnfinished(
  folder: string,
  source: LocalBrainSource,
  protectedFolder: ProtectedFolder | null,
): CreateLocalBrainReply {
  const mayRemain =
    source === 'new'
      ? 'The folder, and part of its set-up as a brain, may have been made'
      : 'Part of its set-up as a brain may have been made';
  return refused(
    'folder-check-unavailable',
    protectedFolder === null
      ? `Checking and setting up ${folder} did not finish, so no brain was opened. ${mayRemain}; retry shortly to finish it.`
      : `Checking and setting up ${folder} did not finish, so no brain was opened. ${mayRemain}. ${askBeforeRetry(protectedFolder)} Retrying then finishes it.`,
  );
}

const LEFTOVER: Record<Exclude<Rollback, 'undone'>, (folder: string) => string> = {
  'not-undone': (folder) => `Some of what this request set up for ${folder} could not be removed.`,
  unfinished: (folder) =>
    `Removing what this request set up for ${folder} did not finish, so some of it may remain.`,
};

function withLeftover(
  reply: CreateLocalBrainReply,
  folder: string,
  rollback: Exclude<Rollback, 'undone'>,
): CreateLocalBrainReply {
  if (reply.kind !== 'refused') return reply;
  return { ...reply, message: `${reply.message} ${LEFTOVER[rollback](folder)}` };
}

export function createLocalBrainCreator(options: LocalBrainCreatorOptions): LocalBrainCreator {
  const now = options.now ?? Date.now;
  const folderSystem = options.protectedFolderSystem ?? {
    platform: process.platform,
    userHome: homedir(),
  };
  const protectedFolder = (folder: string) => protectedFolderOf(folder, folderSystem);

  const bounded = async <Answer>(
    ask: (signal: AbortSignal) => Promise<BrainCheckOutcome<Answer>>,
  ): Promise<BrainCheckOutcome<Answer>> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound =
      options.checkBound?.() ??
      new Promise<void>((done) => {
        timer = setTimeout(done, FOLDER_CHECK_BOUND_MS);
        timer.unref();
      });
    void bound.then(() => controller.abort());
    try {
      return await ask(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };

  const listed = async (
    match: (checked: CheckedBrain) => boolean,
  ): Promise<CheckedBrain | undefined> => (await options.discover()).find(match);

  const listedBrain = async (trace: CreateTrace, match: (entry: LocalBrainEntry) => boolean) => {
    try {
      return brainOf((await listed((checked) => match(checked.entry)))?.entry);
    } catch {
      trace.listingFailed = true;
      return undefined;
    }
  };

  const open = async (
    trace: CreateTrace,
    brainRoot: string,
    name: string | undefined,
    brainId?: string,
  ): Promise<{ readonly reply: CreateLocalBrainReply; readonly failed: boolean }> => {
    const opened = await options.supervisor.openFolderForAgent(
      {
        kind: 'folder',
        brainRoot,
        lockDir: brainLockDir(brainRoot, 'folder'),
        alias: aliasBase(brainRoot),
        ...(brainId === undefined ? {} : { brainId }),
      },
      name === undefined ? undefined : { initialName: name },
    );
    if (opened.kind === 'failed')
      return {
        reply: openFailure(opened.failure),
        failed: !isTransientStartFailure(opened.failure),
      };
    const openedId = opened.kind === 'ready' ? opened.projectId : (brainId ?? null);
    const find = () =>
      listedBrain(
        trace,
        (entry) =>
          entry.kind === 'imported' &&
          (entry.projectId === openedId || entry.contentRoot === brainRoot),
      );
    if (opened.kind === 'importing')
      return { reply: stillImporting(brainRoot, await find()), failed: false };
    const brain = (await find()) ?? (await find());
    if (brain !== undefined) return { reply: { kind: 'created', brain }, failed: false };
    return {
      reply: {
        kind: 'opening',
        folder: brainRoot,
        message: `The brain for ${brainRoot} opened but is not listed on this computer yet. Call brains again shortly to read it.`,
      },
      failed: false,
    };
  };

  const answerRecorded = async (
    trace: CreateTrace,
    folder: string,
    brainId: string,
    brainRoot: string,
    name: string | undefined,
  ): Promise<CreateLocalBrainReply> => {
    let checked: CheckedBrain | undefined;
    try {
      checked = await listed((candidate) => candidate.entry.projectId === brainId);
    } catch {
      trace.listingFailed = true;
      return checkUnfinished(folder);
    }
    const entry = checked?.entry;
    if (checked !== undefined && importsAgain(checked)) {
      if (checked.firstImport === 'running') return stillImporting(folder);
      return (await open(trace, brainRoot, undefined, brainId)).reply;
    }
    const brain = brainOf(entry);
    if (brain !== undefined)
      return name === undefined || name === brain.name
        ? { kind: 'already-a-brain', brain }
        : {
            kind: 'already-a-brain',
            brain,
            message: `This folder is already the brain ${brain.qualifiedName}, named ${brain.name}; its name was not changed to ${name}. Use brains update to change it.`,
          };
    return refused(
      'brain-unavailable',
      entry?.kind === 'unavailable'
        ? entry.message
        : `${folder} is already a brain, but that brain is not listed on this computer.`,
    );
  };

  const insideBrain = async (
    trace: CreateTrace,
    brainDir: string,
  ): Promise<CreateLocalBrainReply> => {
    const brain = await listedBrain(
      trace,
      (entry) => entry.kind === 'imported' && entry.contentRoot === brainDir,
    );
    const named = brain === undefined ? 'a brain' : `the brain ${brain.qualifiedName}`;
    return refused(
      'inside-brain',
      `This folder is inside ${named} at ${brainDir}. Use that brain, or choose a folder outside it.`,
    );
  };

  const undo = async (trace: CreateTrace, folder: string, made: FolderMade): Promise<Rollback> => {
    const outcome = await bounded((signal) => options.undo(folder, made, signal));
    trace.rollback =
      outcome.kind !== 'answered' ? 'unfinished' : outcome.value.undone ? 'undone' : 'not-undone';
    return trace.rollback;
  };

  const prepared = async (
    trace: CreateTrace,
    request: CreateLocalBrainRequest,
    folder: string,
    preparation: FolderPreparation,
  ): Promise<CreateLocalBrainReply> => {
    switch (preparation.kind) {
      case 'not-a-folder':
        return refused('not-a-folder', `${folder} is a file, not a folder.`);
      case 'unreadable':
        return refused(
          'folder-unreadable',
          `The folder ${folder} could not be read (${preparation.detail}).`,
        );
      case 'missing':
        return refused(
          'folder-missing',
          `The folder ${folder} does not exist. Pass a folder that holds your notes, or use source new to make one.`,
        );
      case 'not-empty':
        return refused(
          'folder-not-empty',
          `The folder ${folder} already has files, so a new brain was not made there. Use source existing to import it, or choose an empty folder.`,
        );
      case 'brain':
        return answerRecorded(
          trace,
          folder,
          preparation.brainId,
          preparation.projectRoot,
          request.name,
        );
      case 'owner-unreadable':
        return refused(
          'folder-unreadable',
          `What OpenKnowledge records about ${folder} could not be read (${preparation.detail}), so no brain was made or opened.`,
        );
      case 'cloud-folder':
        return refused(
          'inside-brain',
          `This folder is synced to the OpenKnowledge Cloud brain ${preparation.projectUrl} at ${preparation.folder}. Use that brain, or choose a folder outside it.`,
        );
      case 'inside-brain':
        return insideBrain(trace, preparation.projectDir);
      case 'unsafe':
        return unsafeRefusal(preparation.reason);
      case 'not-created':
        return refused(
          'folder-not-created',
          `The folder ${folder} could not be made (${preparation.detail}).`,
        );
      case 'setup-failed':
        trace.rollback = preparation.undone ? 'undone' : 'not-undone';
        return refused(
          'folder-not-created',
          preparation.undone
            ? `The folder ${folder} could not be set up as a brain (${preparation.detail}), and what this request made there was removed.`
            : `The folder ${folder} could not be set up as a brain (${preparation.detail}). ${LEFTOVER['not-undone'](folder)}`,
        );
      case 'ready': {
        let opened: Awaited<ReturnType<typeof open>>;
        try {
          opened = await open(trace, preparation.projectRoot, request.name);
        } catch (error) {
          await undo(trace, folder, preparation.made);
          throw error;
        }
        if (!opened.failed) return opened.reply;
        const rollback = await undo(trace, folder, preparation.made);
        return rollback === 'undone' ? opened.reply : withLeftover(opened.reply, folder, rollback);
      }
    }
  };

  const decide = async (
    trace: CreateTrace,
    request: CreateLocalBrainRequest,
    folder: string,
  ): Promise<CreateLocalBrainReply> => {
    const asked = await bounded((signal) =>
      options.prepare({ folder, source: request.source }, signal),
    );
    if (asked.kind !== 'answered') {
      trace.check = asked.kind;
      return prepareUnfinished(
        folder,
        request.source,
        asked.kind === 'aborted' ? protectedFolder(folder) : null,
      );
    }
    return prepared(trace, request, folder, asked.value);
  };

  const inFlight = new Map<string, Promise<void>>();

  const serialized = async (
    trace: CreateTrace,
    request: CreateLocalBrainRequest,
  ): Promise<CreateLocalBrainReply> => {
    const folder = agentFolderPath(request.folder, request.cwd);
    if (folder === undefined)
      return refused(
        'folder-not-absolute',
        `The folder ${request.folder} is not an absolute path. Pass the full path to the folder.`,
      );
    const before = inFlight.get(folder) ?? Promise.resolve();
    const answer = before.then(() => decide(trace, request, folder));
    const settled = answer.then(
      () => undefined,
      () => undefined,
    );
    inFlight.set(folder, settled);
    try {
      return await answer;
    } finally {
      if (inFlight.get(folder) === settled) inFlight.delete(folder);
    }
  };

  return {
    async create(request) {
      const startedAt = now();
      let answer: CreateLocalBrainReply | undefined;
      const trace: CreateTrace = {};
      try {
        answer = await serialized(trace, request);
        return answer;
      } finally {
        const waitedMs = Math.max(0, Math.round(now() - startedAt));
        const refusal = answer?.kind === 'refused' ? answer : undefined;
        options.event?.(
          {
            event: 'local-brain.create',
            via: 'agent',
            folderSource: request.source,
            result: answer?.kind ?? 'threw',
            ...(refusal === undefined ? {} : { reason: refusal.reason }),
            ...(refusal?.failure === undefined ? {} : { failure: { kind: refusal.failure } }),
            ...trace,
            waitedMs,
          },
          answer === undefined
            ? `local brain create threw after ${waitedMs} ms`
            : refusal === undefined
              ? `local brain create answered ${answer.kind} in ${waitedMs} ms`
              : `local brain create refused (${refusal.reason}) after ${waitedMs} ms`,
        );
      }
    },
  };
}
