import { createdEarlier } from '@/lib/created-earlier';
import {
  type LastOpenBrains,
  rememberedBrainOrder,
  THIS_COMPUTER_LAST_PLACE,
} from '@/lib/last-open-brain';
import { compareTimes } from '@/lib/time';
import type { ShellBrain, ShellWorkspace } from './shell-lists';

export type DoorwayRead = 'account' | 'workspaces' | 'brains';

export type ReadFreshness = 'cached' | 'fresh';

export type Unread = { readonly kind: 'unread' };

export const UNREAD: Unread = { kind: 'unread' };

export type AccountRead =
  | { readonly kind: 'signed-in'; readonly accountId: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'background-process-needs-you' }
  | { readonly kind: 'failed'; readonly cause: unknown };

export type WorkspacesRead =
  | { readonly kind: 'listed'; readonly workspaces: readonly ShellWorkspace[] }
  | { readonly kind: 'failed'; readonly cause: unknown };

export type BrainsOpened =
  | { readonly kind: 'opened'; readonly at: string }
  | { readonly kind: 'never' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unreadable'; readonly error: unknown };

export interface WorkspaceOpening {
  readonly workspace: ShellWorkspace;
  readonly opened: BrainsOpened;
}

export type LandingWorkspace =
  | { readonly kind: 'no-workspace' }
  | { readonly kind: 'this-computer' }
  | { readonly kind: 'chosen'; readonly workspace: ShellWorkspace }
  | { readonly kind: 'unverified'; readonly workspace: ShellWorkspace; readonly cause: unknown };

export type LandingWorkspaceChoice =
  | LandingWorkspace
  | { readonly kind: 'compare-openings'; readonly workspaces: readonly ShellWorkspace[] };

type BrainListFailure = {
  readonly kind: 'failed';
  readonly status: number | undefined;
  readonly cause: unknown;
};

export type BrainListRead =
  | { readonly kind: 'listed'; readonly brains: readonly ShellBrain[] }
  | BrainListFailure;

export type LandingBrainsRead =
  | {
      readonly kind: 'listed';
      readonly brains: readonly ShellBrain[];
      readonly remembered: LastOpenBrains;
    }
  | BrainListFailure;

export type WorkspaceLanding =
  | { readonly kind: 'home' }
  | { readonly kind: 'brain'; readonly brain: ShellBrain };

export interface HomeLink {
  readonly workspaceAlias: string | null;
  readonly guestAlias: string | null;
}

export type DoorwayEntry =
  | { readonly kind: 'bare' }
  | { readonly kind: 'workspace-by-id'; readonly workspaceId: string }
  | {
      readonly kind: 'workspace-settings-by-id';
      readonly workspaceId: string;
      readonly section: string;
    }
  | ({ readonly kind: 'home-link' } & HomeLink);

export interface DoorwayFacts {
  readonly account: AccountRead | Unread;
  readonly workspaces: WorkspacesRead | Unread;
  readonly landingWorkspace: LandingWorkspace | Unread;
  readonly landingBrains: LandingBrainsRead | Unread;
}

export const UNREAD_DOORWAY_FACTS: DoorwayFacts = {
  account: UNREAD,
  workspaces: UNREAD,
  landingWorkspace: UNREAD,
  landingBrains: UNREAD,
};

export function deriveAccountFact(
  accountId: string | undefined,
  ended: boolean,
  failure: Error | null,
): DoorwayFacts['account'] {
  if (accountId !== undefined) return { kind: 'signed-in', accountId };
  if (ended) return { kind: 'signed-out' };
  if (failure !== null) return { kind: 'failed', cause: failure };
  return UNREAD;
}

export function deriveWorkspacesFact(
  workspaces: readonly ShellWorkspace[] | undefined,
  failure: Error | null,
): DoorwayFacts['workspaces'] {
  if (workspaces !== undefined) return { kind: 'listed', workspaces };
  if (failure !== null) return { kind: 'failed', cause: failure };
  return UNREAD;
}

export type DoorwayDestination =
  | { readonly kind: 'account-workspaces' }
  | { readonly kind: 'brain'; readonly workspace: string; readonly brain: string }
  | { readonly kind: 'home'; readonly workspace: string }
  | { readonly kind: 'workspace-settings'; readonly workspace: string; readonly section: string }
  | { readonly kind: 'setup' }
  | { readonly kind: 'this-computer' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'background-process-needs-you' }
  | { readonly kind: 'read-failed'; readonly read: DoorwayRead; readonly cause: unknown };

export type NotListed = { readonly kind: 'not-listed'; readonly accountId: string };

type DoorwayReadStep =
  | { readonly kind: 'read-account' }
  | {
      readonly kind: 'read-workspaces';
      readonly accountId: string;
      readonly freshness: ReadFreshness;
    }
  | {
      readonly kind: 'read-landing-workspace';
      readonly accountId: string;
      readonly workspaces: readonly ShellWorkspace[];
    }
  | {
      readonly kind: 'read-landing-brains';
      readonly accountId: string;
      readonly workspace: ShellWorkspace;
    };

export type DoorwayStep = DoorwayReadStep | DoorwayDestination | NotListed;

const READ_STEP_KINDS: Record<DoorwayReadStep['kind'], true> = {
  'read-account': true,
  'read-workspaces': true,
  'read-landing-workspace': true,
  'read-landing-brains': true,
};

function isReadStep<S extends { readonly kind: string }>(
  step: DoorwayReadStep | S,
): step is DoorwayReadStep {
  return Object.hasOwn(READ_STEP_KINDS, step.kind);
}

const REFUSED_STATUSES: ReadonlySet<number> = new Set([403, 404]);

export function classifyBrainsOpened(read: BrainListRead): BrainsOpened {
  if (read.kind === 'failed')
    return read.status !== undefined && REFUSED_STATUSES.has(read.status)
      ? { kind: 'refused' }
      : { kind: 'unreadable', error: read.cause };
  let newest: string | null = null;
  for (const { lastOpenedAt } of read.brains)
    if (lastOpenedAt !== null && (newest === null || compareTimes(lastOpenedAt, newest) > 0))
      newest = lastOpenedAt;
  return newest === null ? { kind: 'never' } : { kind: 'opened', at: newest };
}

export function deriveLandingWorkspace(
  workspaces: readonly ShellWorkspace[],
  rememberedWorkspaceId: string | null,
): LandingWorkspaceChoice {
  if (rememberedWorkspaceId === THIS_COMPUTER_LAST_PLACE) return { kind: 'this-computer' };
  const remembered = workspaces.find(
    (workspace) => workspace.workspaceId === rememberedWorkspaceId,
  );
  if (remembered !== undefined) return { kind: 'chosen', workspace: remembered };
  const [first, second] = workspaces;
  if (first === undefined) return { kind: 'no-workspace' };
  if (second === undefined) return { kind: 'chosen', workspace: first };
  return { kind: 'compare-openings', workspaces };
}

function openedWorkspaceCreatedEarlier(left: WorkspaceOpening, right: WorkspaceOpening): number {
  return createdEarlier(
    { createdAt: left.workspace.createdAt, id: left.workspace.workspaceId },
    { createdAt: right.workspace.createdAt, id: right.workspace.workspaceId },
  );
}

export function deriveLandingByOpenings(openings: readonly WorkspaceOpening[]): LandingWorkspace {
  const oldestFirst = openings.toSorted(openedWorkspaceCreatedEarlier);
  let newest: { readonly workspace: ShellWorkspace; readonly at: string } | null = null;
  for (const { workspace, opened } of oldestFirst)
    if (opened.kind === 'opened' && (newest === null || compareTimes(opened.at, newest.at) > 0))
      newest = { workspace, at: opened.at };
  const workspace = newest?.workspace ?? oldestFirst[0]?.workspace;
  if (workspace === undefined) return { kind: 'no-workspace' };
  const unreadable = openings.find(({ opened }) => opened.kind === 'unreadable')?.opened;
  return unreadable?.kind === 'unreadable'
    ? { kind: 'unverified', workspace, cause: unreadable.error }
    : { kind: 'chosen', workspace };
}

export function landingWorkspaceOf(landing: LandingWorkspace): ShellWorkspace | null {
  switch (landing.kind) {
    case 'no-workspace':
    case 'this-computer':
      return null;
    case 'chosen':
    case 'unverified':
      return landing.workspace;
  }
}

function landingBrain(
  brains: readonly ShellBrain[],
  remembered: LastOpenBrains,
): ShellBrain | null {
  const openable = brains.filter((brain) => brain.availability === 'ready');
  for (const brainId of rememberedBrainOrder(remembered)) {
    const brain = openable.find((candidate) => candidate.brainId === brainId);
    if (brain !== undefined) return brain;
  }
  return openable.find((brain) => brain.lastOpenedAt !== null) ?? null;
}

export function deriveWorkspaceLanding(read: LandingBrainsRead): WorkspaceLanding {
  if (read.kind === 'failed') return { kind: 'home' };
  const brain = landingBrain(read.brains, read.remembered);
  return brain === null ? { kind: 'home' } : { kind: 'brain', brain };
}

function landIn(
  accountId: string,
  workspace: ShellWorkspace,
  brains: LandingBrainsRead | Unread,
): DoorwayReadStep | DoorwayDestination {
  if (brains.kind === 'unread') return { kind: 'read-landing-brains', accountId, workspace };
  const landing = deriveWorkspaceLanding(brains);
  switch (landing.kind) {
    case 'home':
      return { kind: 'home', workspace: workspace.alias };
    case 'brain':
      return { kind: 'brain', workspace: workspace.alias, brain: landing.brain.alias };
  }
}

function enterTheBareAddress(
  accountId: string,
  workspaces: readonly ShellWorkspace[],
  facts: DoorwayFacts,
): DoorwayReadStep | DoorwayDestination {
  const landing = facts.landingWorkspace;
  switch (landing.kind) {
    case 'unread':
      return { kind: 'read-landing-workspace', accountId, workspaces };
    case 'no-workspace':
      return workspaces.length === 0 ? { kind: 'setup' } : { kind: 'account-workspaces' };
    case 'this-computer':
      return landing;
    case 'unverified':
      return { kind: 'read-failed', read: 'brains', cause: landing.cause };
    case 'chosen':
      return landIn(accountId, landing.workspace, facts.landingBrains);
  }
}

function followHomeLink(
  link: HomeLink,
  accountId: string,
  workspaces: readonly ShellWorkspace[],
  landing: LandingWorkspace | Unread,
): DoorwayReadStep | DoorwayDestination {
  const named = workspaces.find((workspace) => workspace.alias === link.workspaceAlias);
  if (named !== undefined) return { kind: 'home', workspace: named.alias };
  if (link.guestAlias !== null) return { kind: 'home', workspace: link.guestAlias };
  switch (landing.kind) {
    case 'unread':
      return { kind: 'read-landing-workspace', accountId, workspaces };
    case 'no-workspace':
      return workspaces.length === 0 ? { kind: 'setup' } : { kind: 'account-workspaces' };
    case 'this-computer':
      return landing;
    case 'chosen':
    case 'unverified':
      return { kind: 'home', workspace: landing.workspace.alias };
  }
}

function deriveSignedInStep<S>(
  facts: DoorwayFacts,
  freshness: ReadFreshness,
  next: (accountId: string, workspaces: readonly ShellWorkspace[]) => S,
): DoorwayReadStep | DoorwayDestination | S {
  const { account, workspaces } = facts;
  if (account.kind === 'unread') return { kind: 'read-account' };
  if (account.kind === 'signed-out') return { kind: 'sign-in' };
  if (account.kind === 'background-process-needs-you') return account;
  if (account.kind === 'failed')
    return { kind: 'read-failed', read: 'account', cause: account.cause };
  const { accountId } = account;
  if (workspaces.kind === 'unread') return { kind: 'read-workspaces', accountId, freshness };
  if (workspaces.kind === 'failed')
    return { kind: 'read-failed', read: 'workspaces', cause: workspaces.cause };
  return next(accountId, workspaces.workspaces);
}

function deriveBareStep(facts: DoorwayFacts): DoorwayReadStep | DoorwayDestination {
  return deriveSignedInStep(facts, 'cached', (accountId, listed) =>
    enterTheBareAddress(accountId, listed, facts),
  );
}

function deriveHomeLinkStep(
  link: HomeLink,
  facts: DoorwayFacts,
): DoorwayReadStep | DoorwayDestination {
  return deriveSignedInStep(facts, 'cached', (accountId, listed) =>
    followHomeLink(link, accountId, listed, facts.landingWorkspace),
  );
}

export function deriveDoorwayStep(entry: DoorwayEntry, facts: DoorwayFacts): DoorwayStep {
  switch (entry.kind) {
    case 'bare':
      return deriveBareStep(facts);
    case 'workspace-by-id':
      return deriveSignedInStep(facts, 'fresh', (accountId, listed): DoorwayStep => {
        const found = listed.find((workspace) => workspace.workspaceId === entry.workspaceId);
        if (found === undefined) return { kind: 'not-listed', accountId };
        return landIn(accountId, found, facts.landingBrains);
      });
    case 'workspace-settings-by-id':
      return deriveSignedInStep(facts, 'fresh', (accountId, listed): DoorwayStep => {
        const found = listed.find((workspace) => workspace.workspaceId === entry.workspaceId);
        if (found === undefined) return { kind: 'not-listed', accountId };
        return { kind: 'workspace-settings', workspace: found.alias, section: entry.section };
      });
    case 'home-link':
      return deriveHomeLinkStep(entry, facts);
  }
}

export interface DoorwayReads {
  readonly account: () => Promise<AccountRead>;
  readonly workspaces: (accountId: string, freshness: ReadFreshness) => Promise<WorkspacesRead>;
  readonly landingWorkspace: (
    accountId: string,
    workspaces: readonly ShellWorkspace[],
  ) => Promise<LandingWorkspace>;
  readonly landingBrains: (
    accountId: string,
    workspace: ShellWorkspace,
  ) => Promise<LandingBrainsRead>;
}

async function readFact(
  step: DoorwayReadStep,
  reads: DoorwayReads,
  facts: DoorwayFacts,
): Promise<DoorwayFacts> {
  switch (step.kind) {
    case 'read-account':
      return { ...facts, account: await reads.account() };
    case 'read-workspaces':
      return { ...facts, workspaces: await reads.workspaces(step.accountId, step.freshness) };
    case 'read-landing-workspace':
      return {
        ...facts,
        landingWorkspace: await reads.landingWorkspace(step.accountId, step.workspaces),
      };
    case 'read-landing-brains':
      return {
        ...facts,
        landingBrains: await reads.landingBrains(step.accountId, step.workspace),
      };
  }
}

async function walkDoorway<S extends { readonly kind: string }>(
  derive: (facts: DoorwayFacts) => DoorwayReadStep | S,
  reads: DoorwayReads,
  facts: DoorwayFacts,
): Promise<S> {
  const step = derive(facts);
  if (!isReadStep(step)) return step;
  return walkDoorway(derive, reads, await readFact(step, reads, facts));
}

export function settleDoorway(
  entry: DoorwayEntry,
  reads: DoorwayReads,
): Promise<DoorwayDestination | NotListed> {
  return walkDoorway((facts) => deriveDoorwayStep(entry, facts), reads, UNREAD_DOORWAY_FACTS);
}

export function settleBareDoorway(reads: DoorwayReads): Promise<DoorwayDestination> {
  return walkDoorway(deriveBareStep, reads, UNREAD_DOORWAY_FACTS);
}

export type HomeDestination =
  | { readonly kind: 'doorway' }
  | { readonly kind: 'setup' }
  | { readonly kind: 'workspace'; readonly alias: string };

export function deriveHomeDestination(link: HomeLink, facts: DoorwayFacts): HomeDestination {
  const step = deriveHomeLinkStep(link, facts);
  switch (step.kind) {
    case 'home':
      return { kind: 'workspace', alias: step.workspace };
    case 'setup':
      return { kind: 'setup' };
    case 'account-workspaces':
    case 'read-account':
    case 'read-workspaces':
    case 'read-landing-workspace':
    case 'read-landing-brains':
    case 'sign-in':
    case 'this-computer':
    case 'background-process-needs-you':
    case 'read-failed':
    case 'brain':
    case 'workspace-settings':
      return { kind: 'doorway' };
  }
}
