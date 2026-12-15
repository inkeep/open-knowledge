import {
  BrainFolderGoneError,
  describeGitFence,
  LocalFileSyncClosedError,
  type LocalFileSyncPass,
  passHolds,
  replacedFolderPaths,
  unwrittenPaths,
} from '@inkeep/openknowledge-local-brain';
import { getLogger } from '@inkeep/openknowledge-server';

interface Hold {
  readonly documents: readonly string[];
  readonly folders: readonly string[];
  readonly unwritten: readonly string[];
  readonly awaitingDiskChange: readonly string[];
  readonly unreadable: readonly string[];
  readonly namespaceChanges: readonly string[];
  readonly gitOperation?: readonly string[];
}

type PassResult =
  | { readonly kind: 'projected'; readonly hold: Hold | undefined }
  | { readonly kind: 'blocked'; readonly hold: Hold }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'abandoned' }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'folder-gone' };

export type PassScope = 'commits' | 'folder';

interface ProjectionPass {
  readonly result: Promise<PassResult>;
  lateCallers: number;
  scope: PassScope;
}

export type ProjectionVerdict =
  | { readonly settled: true }
  | { readonly settled: false; readonly reason: string };

export interface FolderProjection {
  readonly noteCommit: () => void;
  commits(): number;
  project(budgetMs: number, since: number | undefined): Promise<boolean>;
  projectVerdict(budgetMs: number, since: number | undefined): Promise<ProjectionVerdict>;
  close(budgetMs: number): Promise<void>;
  settle(budgetMs: number): Promise<boolean>;
}

type ProjectOutcome = PassResult['kind'] | 'current' | 'drain-failed' | 'late';

type PassAttempt =
  | { readonly outcome: 'current' }
  | { readonly outcome: 'projected' }
  | {
      readonly outcome: Exclude<ProjectOutcome, 'current' | 'projected'>;
      readonly reason: string;
    };

type BrainAttempt = PassAttempt & { readonly drained: boolean };

const HELD_ENTRIES_LOGGED = 20;

function holdOf(pass: LocalFileSyncPass): Hold | undefined {
  const unwrittenDocs = new Set(pass.projection.failedPublications?.map(({ docId }) => docId));
  const documents = passHolds(pass).documents.filter((docId) => !unwrittenDocs.has(docId));
  const folders = replacedFolderPaths(pass.projection);
  const { retried, awaitingDiskChange } = unwrittenPaths(pass.projection);
  const unreadable = pass.unreadable ?? [];
  if (
    documents.length === 0 &&
    folders.length === 0 &&
    retried.length === 0 &&
    awaitingDiskChange.length === 0 &&
    unreadable.length === 0 &&
    pass.namespaceChanges.length === 0 &&
    pass.fenced === undefined
  )
    return undefined;
  return {
    documents,
    folders,
    unwritten: retried,
    awaitingDiskChange,
    unreadable,
    namespaceChanges: pass.namespaceChanges,
    ...(pass.fenced === undefined ? {} : { gitOperation: pass.fenced.reasons }),
  };
}

function sameHold(a: Hold | undefined, b: Hold | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function listed(label: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const shown = paths.slice(0, HELD_ENTRIES_LOGGED).join(', ');
  const more = paths.length - HELD_ENTRIES_LOGGED;
  return [`${label}: ${shown}${more > 0 ? ` and ${more} more` : ''}`];
}

function describeHold(hold: Hold): string {
  return [
    ...(hold.gitOperation === undefined ? [] : [describeGitFence(hold.gitOperation)]),
    ...listed('unplaced paths', hold.namespaceChanges),
    ...listed('held documents', hold.documents),
    ...listed('replaced folders', hold.folders),
    ...listed(
      'files and folders OpenKnowledge could not write, retried on every pass',
      hold.unwritten,
    ),
    ...listed(
      'files and folders OpenKnowledge cannot write until they change on disk',
      hold.awaitingDiskChange,
    ),
    ...listed('files that are not valid UTF-8', hold.unreadable),
  ].join('; ');
}

function describeRefusal(result: Exclude<PassResult, { readonly kind: 'projected' }>): string {
  switch (result.kind) {
    case 'blocked':
      return describeHold(result.hold);
    case 'failed':
      return `the projection pass failed: ${messageOf(result.error)}`;
    case 'abandoned':
      return 'the host closed before the projection pass ran';
    case 'stopped':
      return 'the host stopped the projection pass at shutdown';
    case 'folder-gone':
      return 'the folder this host serves is gone or is another folder, so nothing is written to it';
    default:
      return result satisfies never;
  }
}

export function createFolderProjection(options: {
  readonly drain: (budgetMs: number) => Promise<boolean>;
  readonly reconcile: (scope: PassScope) => Promise<LocalFileSyncPass>;
  readonly stop: () => void;
  readonly quiesce: () => Promise<unknown>;
}): FolderProjection {
  const log = getLogger('local-folder-host');
  let commits = 0;
  let running: ProjectionPass | undefined;
  let queued: ProjectionPass | undefined;
  let holding: Hold | undefined;
  let closed = false;

  const runPass = async (scope: PassScope): Promise<PassResult> => {
    if (closed) return { kind: 'abandoned' };
    try {
      const pass = await options.reconcile(scope);
      if (pass.projection.stopped === true) return { kind: 'stopped' };
      const hold = holdOf(pass);
      const blocked =
        pass.namespaceChanges.length > 0 ||
        pass.fenced !== undefined ||
        (pass.pendingRetirements?.blocked.length ?? 0) > 0;
      return hold && blocked ? { kind: 'blocked', hold } : { kind: 'projected', hold };
    } catch (error) {
      if (error instanceof BrainFolderGoneError) return { kind: 'folder-gone' };
      if (error instanceof LocalFileSyncClosedError) return { kind: 'stopped' };
      return { kind: 'failed', error };
    }
  };

  const reportHold = (hold: Hold | undefined, lateCallers: number): boolean => {
    const was = holding;
    holding = hold;
    if (hold === undefined) {
      if (was === undefined) return false;
      log.info(
        { outcome: 'projection-released', lateCallers },
        'No document is held back from disk any more',
      );
      return true;
    }
    if (sameHold(was, hold) && lateCallers === 0) return true;
    if (hold.gitOperation !== undefined) {
      log.warn(
        { outcome: 'projection-held-for-git', lateCallers, gitOperation: hold.gitOperation },
        `Committed changes wait to reach disk because ${describeGitFence(hold.gitOperation)}`,
      );
      return true;
    }
    log.warn(
      {
        outcome: 'projection-held',
        lateCallers,
        heldDocuments: hold.documents.length,
        documents: hold.documents.slice(0, HELD_ENTRIES_LOGGED),
        replacedFolders: hold.folders.length,
        folders: hold.folders.slice(0, HELD_ENTRIES_LOGGED),
        unreadableFiles: hold.unreadable.length,
        unreadable: hold.unreadable.slice(0, HELD_ENTRIES_LOGGED),
        unplacedPaths: hold.namespaceChanges.length,
        namespaceChanges: hold.namespaceChanges.slice(0, HELD_ENTRIES_LOGGED),
        ...(hold.unwritten.length === 0
          ? {}
          : {
              unwrittenPaths: hold.unwritten.length,
              unwritten: hold.unwritten.slice(0, HELD_ENTRIES_LOGGED),
            }),
        ...(hold.awaitingDiskChange.length === 0
          ? {}
          : {
              pathsAwaitingDiskChange: hold.awaitingDiskChange.length,
              awaitingDiskChange: hold.awaitingDiskChange.slice(0, HELD_ENTRIES_LOGGED),
            }),
      },
      'Unresolved disk changes hold some documents back, so their committed changes are not on disk yet',
    );
    return true;
  };

  const report = (result: PassResult, lateCallers: number): void => {
    switch (result.kind) {
      case 'projected':
        if (!reportHold(result.hold, lateCallers) && lateCallers > 0)
          log.info(
            { outcome: 'projection-projected-late', lateCallers },
            'A projection pass finished after a caller stopped waiting for it',
          );
        return;
      case 'blocked':
        reportHold(result.hold, lateCallers);
        return;
      case 'failed':
        log.warn(
          { err: result.error, outcome: 'projection-failed', lateCallers },
          'A projection pass failed, so committed changes may not be on disk yet; the next filesync pass retries',
        );
        return;
      case 'abandoned':
        log.warn(
          { outcome: 'projection-abandoned', lateCallers },
          'The host closed before a projection pass ran; the next boot projects the committed changes',
        );
        return;
      case 'stopped':
      case 'folder-gone':
        return;
      default:
        result satisfies never;
    }
  };

  const schedule = (after: Promise<unknown>, scope: PassScope): ProjectionPass => {
    const pass: ProjectionPass = {
      lateCallers: 0,
      scope,
      result: after.then(async () => {
        if (queued === pass) queued = undefined;
        running = pass;
        const result = await runPass(pass.scope);
        running = undefined;
        report(result, pass.lateCallers);
        return result;
      }),
    };
    return pass;
  };

  const join = (scope: PassScope): ProjectionPass => {
    if (queued) {
      if (scope === 'folder') queued.scope = 'folder';
      return queued;
    }
    if (running) {
      queued = schedule(running.result, scope);
      return queued;
    }
    running = schedule(Promise.resolve(), scope);
    return running;
  };

  const markLate = (pass: ProjectionPass): void => {
    pass.lateCallers += 1;
    if (pass.lateCallers === 1)
      log.warn(
        { outcome: 'projection-deferred-deadline' },
        "A projection pass outlived a caller's deadline; its outcome is logged when it settles",
      );
  };

  const attempt = async (budgetMs: number, since: number | undefined): Promise<BrainAttempt> => {
    let joined: ProjectionPass | undefined;
    let expired = false;
    let drained = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<PassAttempt>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        if (joined) markLate(joined);
        resolve({
          outcome: 'late',
          reason: `the projection pass did not finish within ${budgetMs} ms`,
        });
      }, budgetMs);
      timer.unref?.();
    });
    const work = (async (): Promise<PassAttempt> => {
      try {
        drained = await options.drain(budgetMs);
      } catch (error) {
        log.warn(
          { err: error, outcome: 'projection-drain-failed' },
          'Pending saves were not drained, so the committed change may not be on disk yet; the next filesync pass projects it',
        );
        return {
          outcome: 'drain-failed',
          reason: `pending saves were not drained: ${messageOf(error)}`,
        };
      }
      if (commits === since) return { outcome: 'current' };
      joined = join(since === undefined ? 'folder' : 'commits');
      if (expired) markLate(joined);
      const result = await joined.result;
      return result.kind === 'projected'
        ? { outcome: 'projected' }
        : { outcome: result.kind, reason: describeRefusal(result) };
    })();
    try {
      const settled = await Promise.race([work, deadline]);
      return { ...settled, drained };
    } finally {
      clearTimeout(timer);
    }
  };

  const projectVerdict = async (
    budgetMs: number,
    since: number | undefined,
  ): Promise<ProjectionVerdict> => {
    const attempted = await attempt(budgetMs, since);
    return attempted.outcome === 'current' || attempted.outcome === 'projected'
      ? { settled: true }
      : { settled: false, reason: attempted.reason };
  };

  return {
    noteCommit: () => {
      commits += 1;
    },
    commits: () => commits,
    projectVerdict,
    async project(budgetMs, since) {
      return (await projectVerdict(budgetMs, since)).settled;
    },
    async settle(budgetMs) {
      const { outcome, drained } = await attempt(budgetMs, undefined);
      return drained && (outcome === 'projected' || outcome === 'blocked');
    },
    async close(budgetMs) {
      closed = true;
      const finishedWithin = async (): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const overdue = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), budgetMs);
          timer.unref?.();
        });
        try {
          return await Promise.race([
            Promise.all([running?.result, queued?.result, options.quiesce()]).then(() => true),
            overdue,
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      if (await finishedWithin()) return;
      options.stop();
      if (await finishedWithin()) {
        log.warn(
          { outcome: 'projection-stopped-at-shutdown', timeoutMs: budgetMs },
          'The host stopped a projection pass that outlived its shutdown budget; the next boot projects the committed changes it had not reached',
        );
        return;
      }
      log.warn(
        { outcome: 'projection-stop-overdue', timeoutMs: budgetMs },
        'A projection pass did not stop within its shutdown budget, so projection stopped waiting for it; closing file sync still waits for the pass, a pass still running when the host teardown bound expires fails the close with a shutdown timeout, and the next boot projects the committed changes it had not reached',
      );
    },
  };
}
