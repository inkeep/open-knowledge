import { isAbsolute, join } from 'node:path';
import type {
  CloudFolderBranchProblem,
  CloudFolderBranchProblemKind,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderConfirmBranchesRequest,
  CloudFolderConfirmBranchesResult,
  CloudFolderGitAssociationEligibility,
  CloudFolderGitBlocker,
  CloudFolderGitCoverage,
  CloudFolderGitCoverageResult,
  CloudFolderGitEligibilityState,
  CloudFolderGitHead,
  CloudFolderGitRefusalReason,
  CloudFolderGitRepository,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_FOLDER_SAFETY_REFUSAL_REASONS } from '@inkeep/openknowledge-core/desktop-bridge';
import { GIT_INDEX_LOCK, GIT_OPERATION_MARKERS } from '@inkeep/openknowledge-core/git-repository';
import { plainFolderView } from '../binding-safety/git-coverage-guard.ts';
import {
  type DiscoverGitCoverageOptions,
  discoverGitCoverage,
  type GitCoverageDiscovery,
} from '../git-coverage/discovery.ts';
import { observeGitCoverageFromFiles } from '../git-coverage/file-discovery.ts';
import { confirmBranchSelection, proposeBranchSelection } from '../git-coverage/policy.ts';
import { isReviewRelayMethod, reviewRelayArgsValid } from './folder-review.ts';
import {
  folderSafetyOf,
  isBrainUrlArgument,
  MAX_BINDING_ID_LENGTH,
  relayedFolderArgsValid,
} from './folder-safety.ts';

const MAX_COVERAGE_REVISION_LENGTH = 128;
const MAX_BRANCH_SELECTIONS = 256;
const MAX_SELECTION_FIELD_LENGTH = 4096;
const MAX_LISTED_REFS = 2000;
const MAX_REFS_PER_REPOSITORY = 500;
const MIN_REFS_PER_REPOSITORY = 20;
const MAX_TEXT_LENGTH = 4096;

const GIT_REFUSAL_REASONS: ReadonlySet<string> = new Set<CloudFolderGitRefusalReason>([
  ...CLOUD_FOLDER_SAFETY_REFUSAL_REASONS,
  'root-unavailable',
  'coverage-changed',
  'selection-rejected',
]);

const ELIGIBILITY_STATES: ReadonlySet<string> = new Set<CloudFolderGitEligibilityState>([
  'eligible',
  'selection-required',
  'branch-mismatch',
  'detached',
  'established-ref-missing',
  'repository-unavailable',
  'unverified',
  'submodule-unsupported',
]);

const PROBLEM_KINDS: ReadonlySet<string> = new Set<CloudFolderBranchProblemKind>([
  'blocked',
  'missing-selection',
  'unknown-coverage',
  'duplicate-selection',
  'invalid-ref',
  'ref-not-found',
]);

const RELATIONS: ReadonlySet<string> = new Set(['enclosing', 'root', 'child']);
const LAYOUTS: ReadonlySet<string> = new Set(['main', 'linked-worktree']);

const UNREADABLE_ANSWER = 'Cloud sync returned an unreadable answer.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = MAX_TEXT_LENGTH): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, MAX_TEXT_LENGTH) : null;
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBindingId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_BINDING_ID_LENGTH;
}

function isCoverageRevision(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_COVERAGE_REVISION_LENGTH;
}

function selectionOf(value: unknown): CloudFolderBranchSelection | null {
  if (!isRecord(value)) return null;
  const coverageRoot = text(value.coverageRoot, MAX_SELECTION_FIELD_LENGTH);
  const branchRef = text(value.branchRef, MAX_SELECTION_FIELD_LENGTH);
  if (coverageRoot === null || branchRef === null || branchRef === '') return null;
  return { coverageRoot, branchRef };
}

export function parseBranchSelections(value: unknown): CloudFolderBranchSelection[] | null {
  if (!Array.isArray(value) || value.length > MAX_BRANCH_SELECTIONS) return null;
  const selections: CloudFolderBranchSelection[] = [];
  for (const entry of value as readonly unknown[]) {
    const selection = selectionOf(entry);
    if (selection === null) return null;
    selections.push(selection);
  }
  return selections;
}

export function parseConfirmBranchesRequest(
  value: unknown,
): CloudFolderConfirmBranchesRequest | null {
  if (!isRecord(value)) return null;
  const { bindingId, generation, coverageRevision } = value;
  if (!isBindingId(bindingId) || !isGeneration(generation)) return null;
  if (!isCoverageRevision(coverageRevision)) return null;
  const selections = parseBranchSelections(value.selections);
  if (selections === null) return null;
  return { bindingId, generation, coverageRevision, selections };
}

function headOf(value: unknown): CloudFolderGitHead | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'branch': {
      const ref = text(value.ref);
      return ref === null || typeof value.resolved !== 'boolean'
        ? null
        : { kind: 'branch', ref, resolved: value.resolved };
    }
    case 'detached':
      return { kind: 'detached' };
    case 'unreadable': {
      const reason = text(value.reason);
      return reason === null
        ? null
        : { kind: 'unreadable', reason, detail: optionalText(value.detail) };
    }
    default:
      return null;
  }
}

function blockerOf(value: unknown): CloudFolderGitBlocker | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'detached': {
      const coverageRoot = text(value.coverageRoot);
      return coverageRoot === null ? null : { kind: 'detached', coverageRoot };
    }
    case 'submodule': {
      const finding = isRecord(value.finding) ? value.finding : value;
      const path = text(finding.path);
      const state = text(finding.state);
      if (path === null || state === null || typeof finding.containsRoot !== 'boolean') return null;
      return { kind: 'submodule', path, containsRoot: finding.containsRoot, state };
    }
    case 'unverified': {
      const cause = text(value.cause);
      if (cause === null) return null;
      return {
        kind: 'unverified',
        cause,
        coverageRoot: optionalText(value.coverageRoot),
        path: optionalText(value.absPath ?? value.path),
      };
    }
    default:
      return null;
  }
}

function refsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const refs: string[] = [];
  for (const entry of value as readonly unknown[]) {
    const ref = text(entry);
    if (ref === null) return null;
    refs.push(ref);
  }
  return refs;
}

interface RawRepository {
  readonly coverageRoot: string;
  readonly relation: CloudFolderGitRepository['relation'];
  readonly layout: CloudFolderGitRepository['layout'];
  readonly worktreeRoot: string;
  readonly head: CloudFolderGitHead;
  readonly suggestedRef: string | null;
  readonly selectableRefs: readonly string[];
}

function rawRepositoryOf(value: unknown): RawRepository | null {
  if (!isRecord(value)) return null;
  const coverageRoot = text(value.coverageRoot);
  const worktreeRoot = text(value.worktreeRoot);
  const head = headOf(value.head);
  const selectableRefs = refsOf(value.selectableRefs);
  const { relation, layout, suggestedRef } = value;
  if (coverageRoot === null || worktreeRoot === null || head === null || selectableRefs === null)
    return null;
  if (typeof relation !== 'string' || !RELATIONS.has(relation)) return null;
  if (typeof layout !== 'string' || !LAYOUTS.has(layout)) return null;
  if (suggestedRef !== null && text(suggestedRef) === null) return null;
  return {
    coverageRoot,
    relation: relation as CloudFolderGitRepository['relation'],
    layout: layout as CloudFolderGitRepository['layout'],
    worktreeRoot,
    head,
    suggestedRef: suggestedRef as string | null,
    selectableRefs,
  };
}

function boundedRefs(
  repository: RawRepository,
  chosenRef: string | null,
  budget: number,
): { readonly refs: readonly string[]; readonly omitted: number } {
  const all = repository.selectableRefs;
  if (all.length <= budget) return { refs: all, omitted: 0 };
  const pinned = new Set<string>();
  for (const ref of [repository.suggestedRef, chosenRef])
    if (ref !== null && all.includes(ref)) pinned.add(ref);
  const kept = all.filter((ref) => pinned.has(ref));
  for (const ref of all) {
    if (kept.length >= budget) break;
    if (!pinned.has(ref)) kept.push(ref);
  }
  return { refs: kept, omitted: all.length - kept.length };
}

function repositoriesOf(
  raw: readonly RawRepository[],
  chosen: ReadonlyMap<string, string>,
): CloudFolderGitRepository[] {
  const budget = Math.min(
    MAX_REFS_PER_REPOSITORY,
    Math.max(MIN_REFS_PER_REPOSITORY, Math.floor(MAX_LISTED_REFS / Math.max(1, raw.length))),
  );
  return raw.map((repository) => {
    const chosenRef = chosen.get(repository.coverageRoot) ?? null;
    const { refs, omitted } = boundedRefs(repository, chosenRef, budget);
    return {
      coverageRoot: repository.coverageRoot,
      relation: repository.relation,
      layout: repository.layout,
      worktreeRoot: repository.worktreeRoot,
      head: repository.head,
      suggestedRef: repository.suggestedRef,
      chosenRef,
      selectableRefs: refs,
      omittedRefs: omitted,
    };
  });
}

function proposalOf(
  value: unknown,
  chosen: ReadonlyMap<string, string>,
): CloudFolderBranchProposal | null {
  if (!isRecord(value) || typeof value.confirmable !== 'boolean') return null;
  if (!Array.isArray(value.associations) || !Array.isArray(value.blockers)) return null;
  if (value.associations.length > MAX_BRANCH_SELECTIONS) return null;
  const raw: RawRepository[] = [];
  for (const entry of value.associations as readonly unknown[]) {
    const repository = rawRepositoryOf(entry);
    if (repository === null) return null;
    raw.push(repository);
  }
  const blockers: CloudFolderGitBlocker[] = [];
  for (const entry of value.blockers as readonly unknown[]) {
    const blocker = blockerOf(entry);
    if (blocker !== null && blockers.length < MAX_BRANCH_SELECTIONS) blockers.push(blocker);
  }
  return {
    confirmable: value.confirmable,
    repositories: repositoriesOf(raw, chosen),
    blockers,
  };
}

export function branchProposalView(proposal: unknown): CloudFolderBranchProposal | null {
  return proposalOf(proposal, new Map());
}

function viewRepositoryOf(value: unknown): CloudFolderGitRepository | null {
  const raw = rawRepositoryOf(value);
  if (raw === null || !isRecord(value)) return null;
  const { chosenRef, omittedRefs } = value;
  if (chosenRef !== null && text(chosenRef) === null) return null;
  if (!isGeneration(omittedRefs)) return null;
  return { ...raw, chosenRef: chosenRef as string | null, omittedRefs };
}

export function parseBranchProposal(value: unknown): CloudFolderBranchProposal | null {
  if (!isRecord(value) || typeof value.confirmable !== 'boolean') return null;
  if (!Array.isArray(value.repositories) || !Array.isArray(value.blockers)) return null;
  if (value.repositories.length > MAX_BRANCH_SELECTIONS) return null;
  if (value.blockers.length > MAX_BRANCH_SELECTIONS) return null;
  const repositories: CloudFolderGitRepository[] = [];
  for (const entry of value.repositories as readonly unknown[]) {
    const repository = viewRepositoryOf(entry);
    if (repository === null) return null;
    repositories.push(repository);
  }
  const blockers: CloudFolderGitBlocker[] = [];
  for (const entry of value.blockers as readonly unknown[]) {
    const blocker = blockerOf(entry);
    if (blocker === null) return null;
    blockers.push(blocker);
  }
  return { confirmable: value.confirmable, repositories, blockers };
}

function chosenRefsOf(policy: unknown): Map<string, string> {
  const chosen = new Map<string, string>();
  if (!isRecord(policy) || !Array.isArray(policy.associations)) return chosen;
  for (const entry of policy.associations as readonly unknown[]) {
    if (!isRecord(entry)) continue;
    const coverageRoot = text(entry.coverageRoot);
    const branchRef = text(entry.branchRef);
    if (coverageRoot !== null && branchRef !== null) chosen.set(coverageRoot, branchRef);
  }
  return chosen;
}

function eligibilityRowOf(value: unknown): CloudFolderGitAssociationEligibility | null {
  if (!isRecord(value)) return null;
  const { state } = value;
  if (typeof state !== 'string' || !ELIGIBILITY_STATES.has(state)) return null;
  return {
    coverageRoot: optionalText(value.coverageRoot),
    state: state as CloudFolderGitEligibilityState,
    expectedRef: optionalText(value.expectedRef),
    actualRef: optionalText(value.actualRef),
    cause: optionalText(value.cause),
    path: optionalText(value.path),
  };
}

export function eligibilityRowsOf(value: unknown): CloudFolderGitAssociationEligibility[] {
  if (!Array.isArray(value)) return [];
  const rows: CloudFolderGitAssociationEligibility[] = [];
  for (const entry of value as readonly unknown[]) {
    const row = eligibilityRowOf(entry);
    if (row !== null && rows.length < MAX_BRANCH_SELECTIONS) rows.push(row);
  }
  return rows;
}

export function gitCoverageView(value: unknown): CloudFolderGitCoverage | null {
  if (!isRecord(value)) return null;
  const { coverageRevision, policyRevision, policyState, eligibility } = value;
  if (!isCoverageRevision(coverageRevision) || !isGeneration(policyRevision)) return null;
  if (policyState !== 'none' && policyState !== 'confirmed' && policyState !== 'unreadable')
    return null;
  const proposal = proposalOf(value.proposal, chosenRefsOf(value.policy));
  if (proposal === null || !isRecord(eligibility)) return null;
  const kind = eligibility.kind;
  if (kind !== 'eligible' && kind !== 'held' && kind !== 'unknown') return null;
  return {
    ...proposal,
    coverageRevision,
    policyRevision,
    policyState,
    eligibility: kind,
    associations: eligibilityRowsOf(eligibility.associations),
  };
}

function refusalReasonOf(value: unknown): CloudFolderGitRefusalReason {
  return typeof value === 'string' && GIT_REFUSAL_REASONS.has(value)
    ? (value as CloudFolderGitRefusalReason)
    : 'unreadable-answer';
}

function refusalMessageOf(value: unknown): string {
  return typeof value === 'string' && value !== ''
    ? value.slice(0, MAX_TEXT_LENGTH)
    : 'Cloud sync could not complete that action.';
}

export function gitRefusal(
  reason: CloudFolderGitRefusalReason,
  message: string,
  status: CloudFolderSafety | null,
): Extract<CloudFolderGitCoverageResult, { ok: false }> {
  return { ok: false, reason, message, status };
}

export function normalizeGitCoverageResult(value: unknown): CloudFolderGitCoverageResult {
  if (!isRecord(value)) return gitRefusal('unreadable-answer', UNREADABLE_ANSWER, null);
  const status = folderSafetyOf(value.status);
  if (value.ok === true) {
    const coverage = gitCoverageView(value.report);
    if (status === null || coverage === null)
      return gitRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
    return { ok: true, status, coverage };
  }
  if (value.ok !== false) return gitRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
  return gitRefusal(refusalReasonOf(value.reason), refusalMessageOf(value.message), status);
}

function problemOf(value: unknown): CloudFolderBranchProblem | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !PROBLEM_KINDS.has(value.kind))
    return null;
  const blocker = isRecord(value.blocker) ? value.blocker : null;
  return {
    kind: value.kind as CloudFolderBranchProblemKind,
    coverageRoot: optionalText(value.coverageRoot ?? blocker?.coverageRoot ?? null),
    branchRef: optionalText(value.branchRef ?? null),
  };
}

export function branchesRefusal(
  reason: CloudFolderGitRefusalReason,
  message: string,
  status: CloudFolderSafety | null,
  extra: {
    readonly problems?: readonly CloudFolderBranchProblem[];
    readonly coverageRevision?: string | null;
  } = {},
): Extract<CloudFolderConfirmBranchesResult, { ok: false }> {
  return {
    ok: false,
    reason,
    message,
    status,
    problems: extra.problems ?? [],
    coverageRevision: extra.coverageRevision ?? null,
  };
}

export function normalizeConfirmBranchesResult(value: unknown): CloudFolderConfirmBranchesResult {
  if (!isRecord(value)) return branchesRefusal('unreadable-answer', UNREADABLE_ANSWER, null);
  const status = folderSafetyOf(value.status);
  if (value.ok === true) {
    if (status === null || !isGeneration(value.policyRevision))
      return branchesRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
    return { ok: true, status, policyRevision: value.policyRevision };
  }
  if (value.ok !== false) return branchesRefusal('unreadable-answer', UNREADABLE_ANSWER, status);
  const problems = Array.isArray(value.problems)
    ? (value.problems as readonly unknown[])
        .map(problemOf)
        .filter((problem): problem is CloudFolderBranchProblem => problem !== null)
        .slice(0, MAX_BRANCH_SELECTIONS)
    : [];
  return branchesRefusal(refusalReasonOf(value.reason), refusalMessageOf(value.message), status, {
    problems,
    coverageRevision: isCoverageRevision(value.coverageRevision) ? value.coverageRevision : null,
  });
}

export const GIT_RELAY_METHODS = ['gitCoverage', 'confirmGitCoverage', 'branchProposal'] as const;

const GIT_RELAY_METHOD_SET: ReadonlySet<string> = new Set(GIT_RELAY_METHODS);

function gitRelayArgsValid(method: unknown, args: unknown): boolean {
  if (!Array.isArray(args)) return false;
  switch (method) {
    case 'gitCoverage':
      return args.length === 1 && isBrainUrlArgument(args[0]);
    case 'confirmGitCoverage':
      return (
        args.length === 2 &&
        isBrainUrlArgument(args[0]) &&
        parseConfirmBranchesRequest(args[1]) !== null
      );
    case 'branchProposal':
      return (
        args.length === 1 &&
        typeof args[0] === 'string' &&
        args[0].length <= MAX_SELECTION_FIELD_LENGTH &&
        isAbsolute(args[0])
      );
    default:
      return false;
  }
}

export function folderRelayArgsValid(method: unknown, args: unknown): boolean {
  if (typeof method === 'string' && GIT_RELAY_METHOD_SET.has(method))
    return gitRelayArgsValid(method, args);
  if (isReviewRelayMethod(method)) return reviewRelayArgsValid(method, args);
  return relayedFolderArgsValid(method, args);
}

export interface FolderBranchDiscovery {
  readonly proposal: CloudFolderBranchProposal;
  readonly unfinishedOperations: readonly CloudFolderGitBlocker[];
  problems(selections: readonly CloudFolderBranchSelection[]): readonly CloudFolderBranchProblem[];
}

const UNFINISHED_OPERATION_MARKERS: ReadonlySet<string> = new Set(
  GIT_OPERATION_MARKERS.filter((marker) => marker !== GIT_INDEX_LOCK),
);

function unfinishedOperations(discovery: GitCoverageDiscovery): CloudFolderGitBlocker[] {
  const nested = discovery.associations
    .map(({ coverageRoot }) => coverageRoot)
    .filter((coverageRoot) => coverageRoot !== '');
  const observation = observeGitCoverageFromFiles(discovery.rootPath, nested);
  return discovery.associations.flatMap((association): CloudFolderGitBlocker[] => {
    const marker = observation
      .busy(association.coverageRoot)
      .find((name) => UNFINISHED_OPERATION_MARKERS.has(name));
    return marker === undefined
      ? []
      : [
          {
            kind: 'unverified',
            cause: 'operation-in-progress',
            coverageRoot: association.coverageRoot,
            path: join(association.gitDir, marker),
          },
        ];
  });
}

export function withUnfinishedOperations(found: FolderBranchDiscovery): CloudFolderBranchProposal {
  const { proposal, unfinishedOperations } = found;
  return unfinishedOperations.length === 0
    ? proposal
    : {
        ...proposal,
        confirmable: false,
        blockers: [...proposal.blockers, ...unfinishedOperations],
      };
}

export function isPlainFolder(proposal: CloudFolderBranchProposal): boolean {
  return proposal.repositories.length === 0 && proposal.blockers.length === 0;
}

export async function discoverFolderBranches(
  folder: string,
  options: Pick<DiscoverGitCoverageOptions, 'git' | 'limits' | 'signal'> = {},
): Promise<FolderBranchDiscovery> {
  const discovery = plainFolderView(await discoverGitCoverage(folder, options));
  const proposal = branchProposalView(proposeBranchSelection(discovery));
  if (proposal === null) throw new Error('the Git repositories in this folder could not be read');
  return {
    proposal,
    unfinishedOperations: unfinishedOperations(discovery),
    problems(selections) {
      const confirmation = confirmBranchSelection(discovery, selections);
      return confirmation.kind === 'confirmed'
        ? []
        : confirmation.problems.flatMap((problem) => {
            const read = problemOf(problem);
            return read === null ? [] : [read];
          });
    },
  };
}

export function selectionsForReport(
  shown: CloudFolderBranchProposal,
  selections: readonly CloudFolderBranchSelection[],
  current: CloudFolderGitCoverage,
): CloudFolderBranchSelection[] | null {
  if (!current.confirmable) return null;
  const shownRoots = new Map(
    shown.repositories.map((repository) => [repository.coverageRoot, repository.worktreeRoot]),
  );
  const chosen = new Map(selections.map((selection) => [selection.coverageRoot, selection]));
  const confirmed: CloudFolderBranchSelection[] = [];
  for (const repository of current.repositories) {
    if (shownRoots.get(repository.coverageRoot) !== repository.worktreeRoot) return null;
    const selection = chosen.get(repository.coverageRoot);
    if (selection === undefined) return null;
    if (repository.omittedRefs === 0 && !repository.selectableRefs.includes(selection.branchRef))
      return null;
    confirmed.push(selection);
  }
  return confirmed;
}
