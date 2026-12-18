import {
  SYNC_GRAY_AFTER_MS,
  SYNC_GREEN_SHOWN_MS,
  SYNC_RED_AFTER_MS,
  type SyncTone,
} from '@inkeep/openknowledge-core/sync-tone';
import type { HeldNewPage } from './held-new-pages';
import type { CreateAttempt, RefusedPageKeptIn } from './page-create-refusals';

export type { SyncTone };

export const SAVING_SLOW_AFTER_MS = SYNC_GRAY_AFTER_MS;
export const SAVE_STUCK_AFTER_MS = SYNC_RED_AFTER_MS;
export const SYNC_SUCCESS_SHOWN_MS = SYNC_GREEN_SHOWN_MS;

export type SyncBrainKind = 'cloud' | 'local';

export type SyncConnection = 'connecting' | 'synced' | 'slow' | 'reconnecting' | 'offline';

export type SyncProblem =
  | { readonly kind: 'update-required' }
  | { readonly kind: 'device-save-failed' }
  | { readonly kind: 'no-edit-access'; readonly documentPaths: readonly string[] }
  | { readonly kind: 'save-refused'; readonly documentPaths: readonly string[] }
  | { readonly kind: 'storage-full'; readonly documentPath: string | null }
  | {
      readonly kind: 'create-failed';
      readonly documentPath: string;
      readonly detail: string | null;
      readonly keptIn: RefusedPageKeptIn;
      readonly attempt: CreateAttempt;
    };

export interface SyncFacts {
  readonly brain: SyncBrainKind;
  readonly connection: SyncConnection;
  readonly pending: readonly string[];
  readonly unreadable: readonly string[];
  readonly creating: readonly HeldNewPage[];
  readonly created: readonly HeldNewPage[];
  readonly settingUp: boolean;
  readonly setupFailed: boolean;
  readonly movingToCloud: boolean;
  readonly keptPages: readonly string[];
  readonly recoveryFailed: boolean;
  readonly problems: readonly SyncProblem[];
  readonly account: SyncAccountProblem | null;
  readonly accessPaused: boolean;
}

export type SyncAccountProblem = 'signed-out' | 'other-account';

export type SyncDotStatus =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'connecting' }
  | {
      readonly kind: 'reconnecting';
      readonly pages: readonly string[];
      readonly creating: readonly string[];
      readonly lastSyncedAt: number | null;
    }
  | {
      readonly kind: 'offline';
      readonly pages: readonly string[];
      readonly creating: readonly string[];
      readonly lastSyncedAt: number | null;
    }
  | { readonly kind: 'saving-slow' }
  | { readonly kind: 'creating'; readonly documentPaths: readonly string[] }
  | { readonly kind: 'setting-up' }
  | { readonly kind: 'moving-to-cloud' }
  | { readonly kind: 'restarting' }
  | { readonly kind: 'back-online'; readonly pages: number }
  | { readonly kind: 'brain-ready' }
  | { readonly kind: 'fixed' }
  | { readonly kind: 'stuck'; readonly pages: readonly string[]; readonly unreadable: boolean }
  | { readonly kind: 'access-paused'; readonly pages: readonly string[] }
  | { readonly kind: 'access-paused-unsaved'; readonly pages: readonly string[] }
  | { readonly kind: 'server-stopped' }
  | { readonly kind: 'edits-kept'; readonly documentPaths: readonly string[] }
  | { readonly kind: 'recovery-failed' }
  | SyncProblem;

export type SyncDotStatusKind = SyncDotStatus['kind'];

export type ShownSyncStatus = Exclude<SyncDotStatus, { kind: 'hidden' }>;

export type SyncToastDecision = 'non-dismissible' | 'dismissible' | 'none';

export type SyncAlert =
  | { readonly status: ShownSyncStatus; readonly dismissible: boolean }
  | { readonly account: SyncAccountProblem; readonly dismissible: false };

type SuccessStatus = Extract<SyncDotStatus, { kind: 'back-online' | 'brain-ready' | 'fixed' }>;

type OwedSuccess =
  | {
      readonly kind: 'back-online';
      readonly pages: ReadonlySet<string>;
      readonly saved: ReadonlySet<string>;
      readonly creating: ReadonlySet<string>;
    }
  | { readonly kind: 'brain-ready' }
  | Extract<SyncDotStatus, { kind: 'stuck' }>
  | { readonly kind: 'fixed' };

export interface SyncDotModel {
  readonly facts: SyncFacts;
  readonly status: SyncDotStatus;
  readonly issues: readonly ShownSyncStatus[];
  readonly settled: SyncDotStatus;
  readonly connectedSince: number | null;
  readonly lastSyncedAt: number | null;
  readonly waits: ReadonlyMap<string, { readonly since: number; readonly discarded: boolean }>;
  readonly creatingSince: ReadonlyMap<string, number>;
  readonly owed: OwedSuccess | null;
  readonly stuckPageSaved: boolean;
  readonly success: { readonly status: SuccessStatus; readonly until: number } | null;
  readonly settledAt: number;
}

export type SyncDotEvent =
  | { readonly kind: 'facts'; readonly facts: SyncFacts }
  | { readonly kind: 'committed' | 'discarded'; readonly documentPath: string }
  | { readonly kind: 'renamed'; readonly from: string; readonly to: string }
  | { readonly kind: 'tick' };

const HIDDEN: SyncDotStatus = { kind: 'hidden' };

const PROBLEM_RANK: Readonly<Record<SyncProblem['kind'], number>> = {
  'update-required': 0,
  'device-save-failed': 1,
  'no-edit-access': 2,
  'storage-full': 3,
  'save-refused': 4,
  'create-failed': 5,
};

const RESOLVED_WITH_SUCCESS: Readonly<Record<SyncDotStatusKind, boolean>> = {
  hidden: false,
  connecting: false,
  reconnecting: false,
  offline: false,
  'saving-slow': false,
  creating: false,
  'setting-up': false,
  'moving-to-cloud': false,
  restarting: false,
  'back-online': false,
  'brain-ready': false,
  fixed: false,
  stuck: false,
  'access-paused': false,
  'access-paused-unsaved': false,
  'server-stopped': true,
  'update-required': false,
  'recovery-failed': false,
  'device-save-failed': false,
  'no-edit-access': false,
  'storage-full': true,
  'save-refused': false,
  'edits-kept': false,
  'create-failed': true,
};

export function syncStatusKey(status: ShownSyncStatus): string {
  return status.kind === 'create-failed' ? `create-failed:${status.documentPath}` : status.kind;
}

export function syncStatusTone(kind: SyncDotStatusKind): SyncTone {
  switch (kind) {
    case 'hidden':
      return 'none';
    case 'connecting':
    case 'reconnecting':
    case 'offline':
    case 'saving-slow':
    case 'creating':
    case 'setting-up':
    case 'moving-to-cloud':
    case 'restarting':
    case 'access-paused':
      return 'gray';
    case 'back-online':
    case 'brain-ready':
    case 'fixed':
      return 'green';
    case 'stuck':
    case 'access-paused-unsaved':
    case 'server-stopped':
    case 'update-required':
    case 'recovery-failed':
    case 'device-save-failed':
    case 'no-edit-access':
    case 'save-refused':
    case 'edits-kept':
    case 'storage-full':
    case 'create-failed':
      return 'red';
  }
}

export function syncStatusToast(kind: SyncDotStatusKind): SyncToastDecision {
  switch (kind) {
    case 'hidden':
    case 'connecting':
    case 'reconnecting':
    case 'offline':
    case 'saving-slow':
    case 'creating':
    case 'setting-up':
    case 'moving-to-cloud':
    case 'restarting':
    case 'access-paused':
    case 'back-online':
    case 'brain-ready':
    case 'fixed':
    case 'storage-full':
    case 'device-save-failed':
      return 'none';
    case 'update-required':
    case 'server-stopped':
      return 'non-dismissible';
    case 'recovery-failed':
    case 'stuck':
    case 'access-paused-unsaved':
    case 'save-refused':
    case 'edits-kept':
    case 'create-failed':
    case 'no-edit-access':
      return 'dismissible';
  }
}

export function isToastedSyncStatus(status: SyncDotStatus): status is ShownSyncStatus {
  return syncStatusToast(status.kind) !== 'none';
}

export function syncAlerts(
  issues: readonly SyncDotStatus[],
  account: SyncAccountProblem | null,
): readonly SyncAlert[] {
  const alerts: SyncAlert[] = [];
  for (const status of issues)
    if (isToastedSyncStatus(status))
      alerts.push({ status, dismissible: syncStatusToast(status.kind) === 'dismissible' });
  if (account !== null) alerts.push({ account, dismissible: false });
  return alerts;
}

export function initialSyncStatus(facts: SyncFacts, now: number): SyncDotModel {
  return settle(
    {
      facts,
      status: HIDDEN,
      issues: [],
      settled: HIDDEN,
      connectedSince: answering(facts.connection) ? now : null,
      lastSyncedAt: null,
      waits: trackPending(new Map(), facts.pending, now),
      creatingSince: trackUnconfirmed(new Map(), pagesCreatingWithoutCard(facts), now),
      owed: null,
      stuckPageSaved: false,
      success: null,
      settledAt: now,
    },
    now,
  );
}

export function stepSyncStatus(
  model: SyncDotModel,
  event: SyncDotEvent,
  now: number,
): SyncDotModel {
  switch (event.kind) {
    case 'facts': {
      const signedBackIn = model.facts.account !== null && event.facts.account === null;
      const connectedSince = !answering(event.facts.connection)
        ? null
        : answering(model.facts.connection) && !signedBackIn
          ? model.connectedSince
          : now;
      const lastSyncedAt =
        event.facts.connection === 'synced'
          ? null
          : model.facts.connection === 'synced'
            ? lastAgreedAt(model, now)
            : model.lastSyncedAt;
      const pendingChanged = model.facts.pending !== event.facts.pending;
      return settle(
        {
          ...model,
          facts: event.facts,
          connectedSince,
          lastSyncedAt,
          waits: pendingChanged ? trackPending(model.waits, event.facts.pending, now) : model.waits,
          owed: pendingChanged
            ? owedAfterPendingRead(model.owed, model.waits, event.facts.pending)
            : model.owed,
          stuckPageSaved:
            model.stuckPageSaved ||
            (pendingChanged && stuckPageLeft(model.settled, model.waits, event.facts.pending)),
          creatingSince: trackUnconfirmed(
            model.creatingSince,
            pagesCreatingWithoutCard(event.facts),
            now,
          ),
        },
        now,
        signedBackIn,
        model.waits,
      );
    }
    case 'discarded':
    case 'committed': {
      const wait = model.waits.get(event.documentPath);
      if (wait === undefined || wait.discarded) return model;
      const waits = new Map(model.waits);
      if (event.kind === 'discarded') {
        waits.set(event.documentPath, { ...wait, discarded: true });
        return { ...model, waits, owed: owedAfterDiscard(model.owed, waits, event.documentPath) };
      }
      waits.set(event.documentPath, { since: now, discarded: false });
      return settle({ ...model, waits }, now);
    }
    case 'renamed': {
      const wait = model.waits.get(event.from);
      if (wait === undefined) return model;
      const waits = new Map(model.waits);
      waits.delete(event.from);
      waits.set(event.to, wait);
      return settle({ ...model, waits, owed: owedAfterRename(model.owed, event) }, now);
    }
    case 'tick':
      return settle(model, now);
  }
}

export function syncStatusWakeAt(model: SyncDotModel): number | null {
  const candidates: number[] = [];
  if (model.success !== null) candidates.push(model.success.until);
  const oldest = oldestUnconfirmed(model);
  if (oldest !== null) {
    if (model.owed === null) candidates.push(oldest + SAVING_SLOW_AFTER_MS);
    candidates.push(oldest + SAVE_STUCK_AFTER_MS);
  }
  const held = oldestHeldForAccess(model);
  if (held !== null) candidates.push(held + SAVE_STUCK_AFTER_MS);
  const creating = oldestCreating(model);
  if (creating !== null) candidates.push(creating + SAVING_SLOW_AFTER_MS);
  const pending = candidates.filter((at) => at > model.settledAt);
  return pending.length === 0 ? null : Math.min(...pending);
}

function stuckPageLeft(
  stuck: SyncDotStatus | OwedSuccess | null,
  waits: SyncDotModel['waits'],
  pending: readonly string[],
): boolean {
  if (stuck?.kind !== 'stuck') return false;
  for (const [documentPath, wait] of waits)
    if (!wait.discarded && !pending.includes(documentPath) && stuck.pages.includes(documentPath))
      return true;
  return false;
}

function owedAfterPendingRead(
  owed: OwedSuccess | null,
  waits: SyncDotModel['waits'],
  pending: readonly string[],
): OwedSuccess | null {
  if (stuckPageLeft(owed, waits, pending)) return { kind: 'fixed' };
  if (owed?.kind !== 'back-online') return owed;
  const saved = new Set(owed.saved);
  for (const page of owed.pages)
    if (waits.get(page)?.discarded === false && !pending.includes(page)) saved.add(page);
  return saved.size === owed.saved.size ? owed : { ...owed, saved };
}

function owedAfterDiscard(
  owed: OwedSuccess | null,
  waits: SyncDotModel['waits'],
  documentPath: string,
): OwedSuccess | null {
  if (
    owed?.kind === 'back-online' &&
    owed.pages.has(documentPath) &&
    !owed.saved.has(documentPath)
  ) {
    const pages = new Set(owed.pages);
    pages.delete(documentPath);
    return { ...owed, pages };
  }
  const discardedRecovery =
    owed?.kind === 'stuck' &&
    owed.pages.includes(documentPath) &&
    !owed.pages.some((page) => waits.get(page)?.discarded === false);
  return discardedRecovery ? null : owed;
}

function owedAfterRename(
  owed: OwedSuccess | null,
  { from, to }: { readonly from: string; readonly to: string },
): OwedSuccess | null {
  if (owed?.kind === 'stuck')
    return { ...owed, pages: owed.pages.map((page) => (page === from ? to : page)) };
  if (owed?.kind === 'back-online' && owed.pages.has(from)) {
    const pages = new Set(owed.pages);
    pages.delete(from);
    pages.add(to);
    if (!owed.saved.has(from)) return { ...owed, pages };
    const saved = new Set(owed.saved);
    saved.delete(from);
    saved.add(to);
    return { ...owed, pages, saved };
  }
  return owed;
}

function trackPending(
  current: SyncDotModel['waits'],
  pending: readonly string[],
  now: number,
): SyncDotModel['waits'] {
  return new Map(
    pending.map((name) => {
      const wait = current.get(name);
      return [name, wait && !wait.discarded ? wait : { since: now, discarded: false }];
    }),
  );
}

function trackUnconfirmed(
  current: ReadonlyMap<string, number>,
  pending: readonly string[],
  now: number,
): ReadonlyMap<string, number> {
  const next = new Map<string, number>();
  for (const documentPath of pending) next.set(documentPath, current.get(documentPath) ?? now);
  return next;
}

function lastAgreedAt(model: SyncDotModel, now: number): number {
  const oldest = oldestUnconfirmed(model);
  return oldest !== null && now - oldest >= SAVE_STUCK_AFTER_MS ? oldest : now;
}

export function firstUnconfirmedAt(model: SyncDotModel): number | null {
  if (model.waits.size === 0) return null;
  return Math.min(...Array.from(model.waits.values(), (wait) => wait.since));
}

function oldestUnconfirmed(model: SyncDotModel): number | null {
  const first = firstUnconfirmedAt(model);
  if (model.connectedSince === null || first === null) return null;
  return Math.max(first, model.connectedSince);
}

function oldestHeldForAccess(model: SyncDotModel): number | null {
  if (!model.facts.accessPaused) return null;
  const held = Array.from(model.waits.values()).filter((wait) => !wait.discarded);
  return held.length === 0 ? null : Math.min(...held.map((wait) => wait.since));
}

function pagesLongestWaitingFirst(model: SyncDotModel): readonly string[] {
  return [...model.waits]
    .toSorted(([, first], [, second]) => first.since - second.since)
    .map(([documentPath]) => documentPath);
}

function pagesCreatingWithoutCard(facts: SyncFacts): readonly string[] {
  return namesOf(facts.creating).filter(
    (documentPath) =>
      !facts.problems.some(
        (problem) => problem.kind === 'create-failed' && problem.documentPath === documentPath,
      ),
  );
}

function namesOf(pages: readonly HeldNewPage[]): readonly string[] {
  return pages.map(({ documentPath }) => documentPath);
}

function oldestCreating(model: SyncDotModel): number | null {
  const since = pagesCreatingWithoutCard(model.facts).flatMap((documentPath) => {
    const at = model.creatingSince.get(documentPath);
    return at === undefined ? [] : [at];
  });
  return since.length === 0 ? null : Math.min(...since);
}

function creatingStatus(
  model: SyncDotModel,
  now: number,
): Extract<ShownSyncStatus, { kind: 'creating' }> | null {
  const { facts } = model;
  if (facts.connection === 'offline' || facts.connection === 'reconnecting') return null;
  const oldest = oldestCreating(model);
  if (oldest === null || now - oldest < SAVING_SLOW_AFTER_MS) return null;
  return { kind: 'creating', documentPaths: pagesCreatingWithoutCard(facts) };
}

function answering(connection: SyncConnection): boolean {
  return connection === 'synced' || connection === 'slow';
}

function settledIssues(model: SyncDotModel, now: number): readonly ShownSyncStatus[] {
  const { facts } = model;
  const red: ShownSyncStatus[] = facts.problems.toSorted(
    (first, second) => PROBLEM_RANK[first.kind] - PROBLEM_RANK[second.kind],
  );
  const later: ShownSyncStatus[] = [];
  const connection = connectionStatus(model, now);
  if (connection.kind !== 'hidden')
    (syncStatusTone(connection.kind) === 'red' ? red : later).push(connection);
  const creating = creatingStatus(model, now);
  if (creating !== null) later.push(creating);
  if (facts.keptPages.length > 0) red.push({ kind: 'edits-kept', documentPaths: facts.keptPages });
  if (facts.recoveryFailed) red.push({ kind: 'recovery-failed' });
  return [...red, ...later];
}

function connectionStatus(model: SyncDotModel, now: number): SyncDotStatus {
  const { facts } = model;
  if (facts.movingToCloud && !answering(facts.connection)) return { kind: 'moving-to-cloud' };
  if (facts.brain === 'local') {
    if (facts.connection === 'offline') return { kind: 'server-stopped' };
    if (facts.connection === 'reconnecting') return { kind: 'restarting' };
  }
  if (facts.settingUp) return { kind: 'setting-up' };
  if (facts.connection === 'offline')
    return {
      kind: 'offline',
      pages: facts.pending,
      creating: namesOf(facts.creating),
      lastSyncedAt: model.lastSyncedAt,
    };
  if (facts.connection === 'reconnecting') {
    if (facts.pending.length === 0 && facts.creating.length === 0) return HIDDEN;
    return {
      kind: 'reconnecting',
      pages: facts.pending,
      creating: namesOf(facts.creating),
      lastSyncedAt: model.lastSyncedAt,
    };
  }
  const oldest = oldestUnconfirmed(model);
  if (facts.accessPaused && facts.account === null) {
    const pages = pagesLongestWaitingFirst(model);
    const held = oldestHeldForAccess(model);
    return held !== null && now - held >= SAVE_STUCK_AFTER_MS
      ? { kind: 'access-paused-unsaved', pages }
      : { kind: 'access-paused', pages };
  }
  if (oldest !== null && now - oldest >= SAVE_STUCK_AFTER_MS && facts.account === null) {
    const pages = pagesLongestWaitingFirst(model);
    return {
      kind: 'stuck',
      pages,
      unreadable: pages.length > 0 && pages.every((page) => facts.unreadable.includes(page)),
    };
  }
  if (facts.connection === 'slow') return { kind: 'connecting' };
  if (oldest === null) return HIDDEN;
  if (model.owed !== null || now - oldest >= SAVING_SLOW_AFTER_MS) return { kind: 'saving-slow' };
  return HIDDEN;
}

function owedAfter(
  previous: SyncDotStatus,
  next: SyncDotStatus,
  owed: OwedSuccess | null,
  facts: SyncFacts,
  signedBackIn: boolean,
  previousWaits: SyncDotModel['waits'],
  waits: SyncDotModel['waits'],
  stuckPageSaved: boolean,
): OwedSuccess | null {
  if (
    (next.kind === 'offline' && next.pages.length + next.creating.length > 0) ||
    owed?.kind === 'back-online'
  ) {
    const pages = new Set(owed?.kind === 'back-online' ? owed.pages : []);
    const saved = owed?.kind === 'back-online' ? owed.saved : new Set<string>();
    const creating = new Set(owed?.kind === 'back-online' ? owed.creating : []);
    for (const page of facts.pending) if (waits.get(page)?.discarded === false) pages.add(page);
    for (const { holdId } of facts.creating) creating.add(holdId);
    if (
      owed?.kind === 'back-online' &&
      pages.size === owed.pages.size &&
      creating.size === owed.creating.size
    )
      return owed;
    return { kind: 'back-online', pages, saved, creating };
  }
  if (previous.kind === next.kind && !signedBackIn) return owed;
  if ((RESOLVED_WITH_SUCCESS[previous.kind] || signedBackIn) && syncStatusTone(next.kind) !== 'red')
    return { kind: 'fixed' };
  if (previous.kind === 'stuck' && syncStatusTone(next.kind) !== 'red') {
    if (owed?.kind === 'fixed') return owed;
    if (stuckPageSaved) return { kind: 'fixed' };
    return Array.from(previousWaits.values()).some((wait) => !wait.discarded) ? previous : owed;
  }
  if (previous.kind === 'access-paused-unsaved' && syncStatusTone(next.kind) !== 'red')
    return Array.from(previousWaits.values()).some((wait) => !wait.discarded)
      ? { kind: 'stuck', pages: previous.pages, unreadable: false }
      : owed;
  if (previous.kind === 'setting-up' && syncStatusTone(next.kind) !== 'red')
    return facts.setupFailed ? null : { kind: 'brain-ready' };
  return owed;
}

function successOf(owed: OwedSuccess, facts: SyncFacts): SuccessStatus | null {
  if (owed.kind === 'stuck') return { kind: 'fixed' };
  if (owed.kind !== 'back-online') return owed;
  const saved = new Set(owed.pages);
  for (const { documentPath, holdId } of facts.created)
    if (owed.creating.has(holdId)) saved.add(documentPath);
  return saved.size === 0 ? null : { kind: 'back-online', pages: saved.size };
}

function settle(
  model: SyncDotModel,
  now: number,
  signedBackIn = false,
  previousWaits = model.waits,
): SyncDotModel {
  const firstIssues = settledIssues(model, now);
  const owed = owedAfter(
    model.settled,
    firstIssues.at(0) ?? HIDDEN,
    model.owed,
    model.facts,
    signedBackIn,
    previousWaits,
    model.waits,
    model.stuckPageSaved,
  );
  const issues = owed === model.owed ? firstIssues : settledIssues({ ...model, owed }, now);
  const settled = issues.at(0) ?? HIDDEN;
  let success = model.success !== null && model.success.until > now ? model.success : null;
  let nextOwed = owed;
  const clean =
    settled.kind === 'hidden' &&
    model.facts.connection === 'synced' &&
    model.facts.pending.length === 0 &&
    model.facts.creating.length === 0;
  if (nextOwed !== null && clean) {
    const status = successOf(nextOwed, model.facts);
    if (status !== null) success = { status, until: now + SYNC_SUCCESS_SHOWN_MS };
    nextOwed = null;
  }
  if (settled.kind !== 'hidden') success = null;
  const status = success?.status ?? settled;
  return {
    ...model,
    settled,
    owed: nextOwed,
    stuckPageSaved: model.stuckPageSaved && issues.some((issue) => issue.kind === 'stuck'),
    success,
    status,
    issues: success === null ? issues : [success.status],
    settledAt: now,
  };
}
