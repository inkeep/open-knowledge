import { existsSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AGENTS_SKILLS_ROOT,
  applyPatchToFm,
  type CatalogSkill,
  detectFmRegion,
  encodeSkillCompanion,
  isReservedSkillName,
  type ProblemType,
  type SkillCompanionBytes,
  SkillCompanionBytesSchema,
  type SkillMoveStateCode,
  type SkillRetentionLedgerCode,
  type SkillScope,
  type SkillSourceStateCode,
  skillBundleFingerprint,
} from '@inkeep/openknowledge-core';
import type { LocalApiHandlerOutputs } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainRefusalReason,
  replyWarnings,
  type Warning,
  type WarningCode,
} from '@inkeep/openknowledge-core/public-api';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import { agentWriteSession, parseAgentBodyFields } from '../agent-id.ts';
import { normalizeSummary } from '../agent-write-summary.ts';
import { BrainOperationError, CommittedChangeError } from '../brain-operation-error.ts';
import { refusalReasonFor } from '../brain-request-refusal.ts';
import { describeFmEditError } from '../fm-edit-error.ts';
import type { PinoLogger } from '../logger.ts';
import type { MachineSkillCatalog } from '../machine-skill-catalog.ts';
import {
  ANOTHER_SKILL_FOLDER,
  createMachineSkillOperations,
  type MachineSkillOperations,
  type MachineSkillRefusal,
  type SkillCopyDivergence,
} from '../machine-skill-operations.ts';
import type { LocalPrincipal } from '../principal.ts';
import { isInternalBundleSkillName } from '../skill-bundles.ts';
import { isValidSkillName } from '../skill-locations.ts';
import {
  clearSkillMoveRetentionQuietly,
  describeRetainedOccupant,
  RETENTION_LEDGER_CODE_BY_VERDICT,
  readSkillContentHash,
  recordRetainedSkillCopy,
  SKILL_MOVE_COLLISION_DETAIL,
} from '../skill-move-occupant.ts';
import { readSkillMoveRetention } from '../skill-move-retained-store.ts';
import { createSkillMoveScopeOutcomeRecorder } from '../skill-move-scope-outcome.ts';
import {
  INVALID_SKILL_NAME_TITLE,
  SkillMoveScopeFailure,
  type SkillMoveScopeFailureStatus,
  type SkillMoveStepCode,
} from '../skill-operation-refusal.ts';
import {
  ownLockEntry,
  skillsLockPath,
  skillsLockRecords,
  transferSkillLockEntry,
  updateSkillLockEntry,
} from '../skill-provenance.ts';
import { skillFolderWithin } from '../skill-source-folders.ts';
import type { ServedSkill } from '../skills-served/catalog.ts';
import {
  hostsOf,
  inStudioOrder,
  readStudioSkill,
  readStudioSkillFile,
} from '../skills-served/studio-reads.ts';
import type { StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import {
  deleteStudioSkill,
  importStudioSkill,
  recordMoveBaseline,
  type StudioSkillStore,
} from '../skills-served/studio-writes.ts';
import type { SkillImportRecordStore, WriterActor } from '../storage/providers.ts';
import type { LocalSkillsApiDeps, MovedSkill, SkillScopeMove } from './skills.ts';

export interface MachineSkillProceduresOptions {
  readonly projectDir: string;
  readonly contentDir: string;
  readonly machineSkills: MachineSkillCatalog;
  readonly getPrincipal: () => LocalPrincipal | null;
  readonly log: PinoLogger;
  readonly skillStores?: StudioSkillStoreFor;
  readonly skillImports?: SkillImportRecordStore;
}

interface SkillSnapshot {
  readonly files: readonly { readonly path: string; readonly text: string }[];
  readonly companions: readonly SkillCompanionBytes[];
  readonly hosts: readonly string[];
  readonly conflictHosts: readonly string[];
  readonly contentHash?: string;
}

interface MoveOutcome {
  readonly moveState: SkillMoveStateCode;
  readonly sourceState?: SkillSourceStateCode;
  readonly droppedLocations?: readonly string[];
  readonly retentionLedger?: SkillRetentionLedgerCode;
}

interface StepFailure {
  readonly status: SkillMoveScopeFailureStatus;
  readonly reason: BrainRefusalReason;
  readonly code?: SkillMoveStepCode;
  readonly message: string;
}

const STEP_CODES: Partial<Record<ProblemType, SkillMoveStepCode>> = {
  'urn:openknowledge:error:name-collision': 'NAME_COLLISION',
  'urn:openknowledge:error:concurrent-operation': 'CONCURRENT_OPERATION',
};

const NOTHING_WRITTEN: MoveOutcome = { moveState: 'nothing_written' };
const UNVERIFIED_SOURCE: MachineSkillRefusal = {
  ok: false,
  status: 409,
  urn: 'urn:openknowledge:error:disk-divergence',
  title: 'The original could not be verified, so nothing was removed.',
};
const PARTIALLY_APPLIED: MoveOutcome = { moveState: 'partially_applied' };
const UNEXPECTED_STEP_FAILURE = 'An unexpected error occurred.';

function moveFailure(
  status: SkillMoveScopeFailureStatus,
  reason: BrainRefusalReason,
  title: string,
  outcome: MoveOutcome,
  detail?: string,
  cause?: unknown,
  code?: SkillMoveStepCode,
): SkillMoveScopeFailure {
  return new SkillMoveScopeFailure(
    status,
    title,
    {
      reason,
      ...(code === undefined ? {} : { code }),
      ...(detail === undefined ? {} : { detail }),
      moveState: outcome.moveState,
      ...(outcome.sourceState === undefined ? {} : { sourceState: outcome.sourceState }),
      droppedLocations: [...(outcome.droppedLocations ?? [])],
      ...(outcome.retentionLedger === undefined
        ? {}
        : { retentionLedger: outcome.retentionLedger }),
    },
    cause,
  );
}

async function occupiedGlobalDestination(
  home: string,
  folder: string,
  toName: string,
  requestId: string | undefined,
): Promise<SkillMoveScopeFailure> {
  const toDirRel = skillFolderWithin(home, folder);
  const ledger = readSkillMoveRetention(home, 'global', toName);
  const occupant = readSkillContentHash(folder);
  const { verdict, detail, cause } = describeRetainedOccupant(toDirRel, ledger, occupant);
  if (ledger.state === 'record' && verdict.kind === 'plain-collision')
    await clearSkillMoveRetentionQuietly(home, 'global', toName, {
      requestId,
      handler: 'skill-move-scope',
      toDirRel,
    });
  const retentionLedger = RETENTION_LEDGER_CODE_BY_VERDICT[verdict.kind];
  return moveFailure(
    409,
    'already_exists',
    `A global skill named "${toName}" already exists.`,
    verdict.kind === 'retained'
      ? { moveState: 'destination_retained_blocking', sourceState: verdict.record.sourceState }
      : {
          moveState: 'nothing_written',
          ...(retentionLedger === undefined ? {} : { retentionLedger }),
        },
    detail ?? SKILL_MOVE_COLLISION_DETAIL,
    cause,
  );
}

export function storeWriter(input: Record<string, unknown>, principal: LocalPrincipal | null) {
  const agent = parseAgentBodyFields(input);
  const principalId = principal?.id;
  if (agent.suppliedWriterId !== undefined)
    return {
      id: agent.suppliedWriterId,
      session: agentWriteSession(agent.rawAgentId),
      ...(principalId === undefined ? {} : { onBehalfOf: principalId }),
      displayName: agent.displayName,
    };
  return {
    id: principalId ?? 'openknowledge-service',
    session: crypto.randomUUID(),
    ...(principal?.displayName === undefined ? {} : { displayName: principal.displayName }),
  };
}

function moveWriter(
  input: SkillScopeMove,
  principal: LocalPrincipal | null,
): { readonly writer?: WriterActor } {
  if (principal === null) return {};
  const { connectionType = null, sessionId = null, sessionName = null } = input.requestWriter ?? {};
  return {
    writer: { principalId: principal.id, clientId: null, connectionType, sessionId, sessionName },
  };
}

class MachineSkillStepRefusal extends Error {
  readonly refusal: MachineSkillRefusal;

  constructor(refusal: MachineSkillRefusal) {
    super(refusal.title);
    this.refusal = refusal;
  }
}

function listed(items: readonly string[]): string {
  const unique = [...new Set(items)].sort();
  return unique.length < 2
    ? unique.join('')
    : `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}`;
}

function skillFolders(editors: readonly string[]): string {
  return listed(
    editors.map((editor) =>
      editor === ANOTHER_SKILL_FOLDER ? editor : `the ${editor} skill folder`,
    ),
  );
}

export function divergenceAdvice(
  name: string,
  fromScope: SkillScope,
  toScope: SkillScope,
  { differing, unverified }: SkillCopyDivergence,
): string {
  const severalDiffer = new Set(differing).size > 1;
  const severalUnverified = new Set(unverified).size > 1;
  const causes = [
    ...(differing.length > 0
      ? [
          `${severalDiffer ? 'the copies' : 'the copy'} for ${listed(differing)} ${severalDiffer ? 'differ' : 'differs'} from the version that was copied`,
        ]
      : []),
    ...(unverified.length > 0
      ? [
          `${skillFolders(unverified)} ${severalUnverified ? 'are' : 'is'} named "${name}" but could not be verified as a copy of it`,
        ]
      : []),
  ];
  const steps = [
    ...(differing.length > 0
      ? [
          `make ${severalDiffer ? 'the copies' : 'the copy'} for ${listed(differing)} match the copy in ${toScope} scope`,
        ]
      : []),
    ...(unverified.length > 0
      ? [
          `make ${severalUnverified ? 'each of ' : ''}${skillFolders(unverified)} readable if it holds a copy of "${name}", or move it aside if it does not`,
        ]
      : []),
  ];
  return `The original was not removed because ${causes.join(', and ')}. "${name}" is unchanged in ${fromScope} scope, so nothing was lost. To finish the move, ${steps.join(', and ')}; then remove the copy in ${toScope} scope and move the skill again.`;
}

function moveStatus(status: number): SkillMoveScopeFailureStatus {
  if (status === 404 || status === 409) return status;
  return status >= 400 && status < 500 ? 400 : 500;
}

function stepFailure(
  rawStatus: number,
  type: ProblemType,
  title: string,
  explanation?: string,
): StepFailure {
  const status = moveStatus(rawStatus);
  const code = status === 409 ? STEP_CODES[type] : undefined;
  return {
    status,
    reason: status === 500 ? 'storage_error' : refusalReasonFor(type, status),
    ...(code === undefined ? {} : { code }),
    message: explanation === undefined || status === 500 ? title : `${title} ${explanation}`,
  };
}

function stepFailureOf(error: unknown): StepFailure {
  if (error instanceof MachineSkillStepRefusal)
    return stepFailure(
      error.refusal.status,
      error.refusal.urn,
      error.refusal.title,
      error.refusal.detailIsCode ? undefined : error.refusal.detail,
    );
  if (error instanceof BrainOperationError)
    return stepFailure(error.problem.status, error.problem.type, error.problem.title);
  return { status: 500, reason: 'storage_error', message: UNEXPECTED_STEP_FAILURE };
}

async function snapshotBrain(store: StudioSkillStore, name: string): Promise<SkillSnapshot> {
  const query = { name, scope: 'project' } as const;
  const named = inStudioOrder(await store.catalog.listServedSkills({ name }));
  const listed = await readStudioSkill(store.catalog, query);
  const manifest = await readStudioSkillFile(store.catalog, { ...query, path: 'SKILL.md' });
  const companions: SkillCompanionBytes[] = [];
  for (const file of listed.skill.files ?? []) {
    if (file.text !== null) {
      companions.push(await encodeSkillCompanion(file.path, new TextEncoder().encode(file.text)));
      continue;
    }
    const bytes = await readStudioSkillFile(store.catalog, {
      ...query,
      path: file.path,
      bytes: '1',
    });
    companions.push(
      SkillCompanionBytesSchema.parse({
        path: file.path,
        base64: 'base64' in bytes ? bytes.base64 : undefined,
        sha256: 'sha256' in bytes ? bytes.sha256 : undefined,
      }),
    );
  }
  const links = store.catalog.skillLinks?.();
  const locations = (skills: readonly ServedSkill[]) =>
    skills.flatMap((skill) => hostsOf(skill, links));
  return {
    files: [{ path: 'SKILL.md', text: manifest.text }],
    companions,
    hosts: locations(named.slice(0, 1)),
    conflictHosts: locations(named.slice(1)),
  };
}

async function snapshotMachine(
  operations: MachineSkillOperations,
  name: string,
): Promise<SkillSnapshot> {
  const row = operations.find(name);
  if (row === undefined)
    throw new MachineSkillStepRefusal({
      ok: false,
      status: 404,
      urn: 'urn:openknowledge:error:not-found',
      title: 'Skill not found.',
    });
  const bundle = await operations.readBundle(name);
  if (!bundle.ok) throw new MachineSkillStepRefusal(bundle);
  const companions: SkillCompanionBytes[] = [];
  for (const file of bundle.files)
    companions.push(await encodeSkillCompanion(file.path, file.bytes));
  return {
    files: [{ path: 'SKILL.md', text: bundle.skillMd }],
    companions,
    hosts: row.hosts,
    conflictHosts: row.conflictHosts,
    contentHash: row.contentHash,
  };
}

function realFolder(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return path;
    throw error;
  }
}

function bookkeepingReason(error: unknown): string {
  if (error instanceof MachineSkillStepRefusal || error instanceof BrainOperationError)
    return stepFailureOf(error).message;
  const cause = error instanceof CommittedChangeError ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
}

function removalWarning(error: unknown): string {
  if (error instanceof CommittedChangeError)
    return "The skill moved, but updating its copies in the brain's editor folders failed after the original was removed.";
  if (error instanceof MachineSkillStepRefusal && error.refusal.status === 500)
    return 'The skill moved, but staged backups of its removed copies could not be cleared from the global skill folders.';
  return 'The skill moved, but a step after removing the original failed.';
}

function createMachineSkillMove(
  operations: MachineSkillOperations,
  stores: StudioSkillStoreFor,
  folders: { readonly contentDir: string; readonly home: string; readonly projectDir: string },
  getPrincipal: () => LocalPrincipal | null,
  log: PinoLogger,
  brainRecords: SkillImportRecordStore | undefined,
): LocalSkillsApiDeps['moveScope'] {
  const recordOutcome = createSkillMoveScopeOutcomeRecorder();
  const move = async (
    input: SkillScopeMove,
    progress: { wrote: boolean },
    requestId: string | undefined,
  ): Promise<MovedSkill> => {
    const { name, fromScope, toScope } = input;
    const summary = normalizeSummary(input.summary);
    if (summary.kind === 'invalid')
      throw moveFailure(400, 'invalid_request', 'Summary must be a string.', NOTHING_WRITTEN);
    for (const candidate of [name, input.toName ?? name])
      if (!isValidSkillName(candidate))
        throw moveFailure(400, 'invalid_request', INVALID_SKILL_NAME_TITLE, NOTHING_WRITTEN);
    if (isInternalBundleSkillName(name))
      throw moveFailure(
        400,
        'invalid_request',
        `"${name}" is a built-in skill and always lives at its own scope.`,
        NOTHING_WRITTEN,
        'BUILTIN_SCOPE_FIXED',
      );
    const toName = input.toName ?? name;
    if (isInternalBundleSkillName(toName))
      throw moveFailure(
        400,
        'invalid_request',
        `"${toName}" is a built-in skill name and cannot be used as a destination name.`,
        NOTHING_WRITTEN,
        'BUILTIN_SCOPE_FIXED',
      );
    if (isReservedSkillName(name))
      throw moveFailure(
        400,
        'reserved_name',
        `${name} is reserved for OpenKnowledge's own skills.`,
        NOTHING_WRITTEN,
      );
    if (fromScope === toScope)
      throw moveFailure(
        400,
        'invalid_request',
        'Source and destination scope are the same.',
        NOTHING_WRITTEN,
      );
    const principal = getPrincipal();
    const store = stores({
      ...storeWriter({ ...input }, principal),
      ...moveWriter(input, principal),
      refusalHandler: 'local-api',
    });
    const folderOf = async (scope: SkillScope, skillName = name): Promise<string | undefined> => {
      if (scope === 'global') {
        const row = operations.find(skillName);
        return row === undefined ? undefined : join(folders.home, row.dir);
      }
      const [skill] = inStudioOrder(await store.catalog.listServedSkills({ name: skillName }));
      return skill === undefined ? undefined : join(folders.contentDir, skill.path);
    };
    const exists = async (scope: SkillScope, skillName = name) =>
      (await folderOf(scope, skillName)) !== undefined;
    const snapshot = (scope: SkillScope, skillName = name) =>
      scope === 'project'
        ? snapshotBrain(store, skillName)
        : snapshotMachine(operations, skillName);
    const sourceFolder = await folderOf(fromScope);
    if (sourceFolder === undefined)
      throw moveFailure(
        404,
        'not_found',
        'Skill not found.',
        NOTHING_WRITTEN,
        `Skill "${name}" not found in ${fromScope} scope.`,
      );
    const destinationFolder = join(
      toScope === 'global' ? folders.home : folders.contentDir,
      AGENTS_SKILLS_ROOT,
      toName,
    );
    if (realFolder(sourceFolder) === realFolder(destinationFolder))
      throw moveFailure(
        400,
        'invalid_request',
        'The source and destination resolve to the same skill directory.',
        NOTHING_WRITTEN,
        'SAME_STORAGE',
      );
    if (toScope === 'global' && existsSync(destinationFolder))
      throw await occupiedGlobalDestination(folders.home, destinationFolder, toName, requestId);
    if (await exists(toScope, toName))
      throw moveFailure(
        409,
        'already_exists',
        `A ${toScope === 'project' ? 'brain' : 'global'} skill named "${toName}" already exists.`,
        NOTHING_WRITTEN,
        SKILL_MOVE_COLLISION_DETAIL,
      );
    let source: SkillSnapshot;
    try {
      source = await snapshot(fromScope);
    } catch (error) {
      const failure = stepFailureOf(error);
      throw moveFailure(
        failure.status,
        failure.reason,
        'Failed to move skill across scopes.',
        NOTHING_WRITTEN,
        `Could not read the source skill: ${failure.message} Nothing was written.`,
        error,
        failure.code,
      );
    }
    if (source.conflictHosts.length > 0)
      throw moveFailure(
        409,
        'conflict',
        `Copies of "${name}" differ between editors.`,
        NOTHING_WRITTEN,
        `The copies for ${source.conflictHosts.join(', ')} differ from the one this move would copy, and a move removes every copy. Make them match, or remove the differing ones, then move it again.`,
      );
    const files: { readonly path: string; readonly text: string }[] = [];
    for (const file of source.files) {
      if (toName === name || file.path !== 'SKILL.md') {
        files.push(file);
        continue;
      }
      const { fenced, body } = detectFmRegion(file.text);
      const renamed = applyPatchToFm(fenced, { name: toName });
      if (!renamed.ok)
        throw moveFailure(
          400,
          'invalid_request',
          renamed.error.kind === 'parse_failed'
            ? `The frontmatter of ${name} could not be read, so nothing was moved.`
            : `The frontmatter of ${name} could not take the new name, so nothing was moved.`,
          NOTHING_WRITTEN,
          `Renaming it to "${toName}" failed: ${describeFmEditError(renamed.error)}. "${name}" is still in ${fromScope} scope.`,
        );
      files.push({ path: 'SKILL.md', text: `${renamed.nextFenced}${body}` });
    }
    const copied: SkillSnapshot = { ...source, files };
    const request = {
      scope: toScope,
      source: `${fromScope}:${name}`,
      skill: toName,
      install: false,
      files: [...copied.files],
      companions: [...source.companions],
      ...(summary.kind === 'value' ? { summary: summary.value } : {}),
    };
    const notWritten = (error: unknown) => {
      const failure = stepFailureOf(error);
      const status = failure.status === 404 ? 500 : failure.status;
      return moveFailure(
        status,
        failure.status === 404 ? 'storage_error' : failure.reason,
        'Failed to move skill across scopes.',
        NOTHING_WRITTEN,
        `${failure.message} Nothing was written; "${name}" is still in ${fromScope} scope.`,
        error,
        failure.code,
      );
    };
    let path: string | undefined;
    progress.wrote = true;
    if (toScope === 'project') {
      try {
        const { provenance: _movesRecordNoImport, ...copyStore } = store;
        path = (
          await importStudioSkill(
            copyStore,
            { registry: globalThis.fetch, website: { fetch: fetchWebsiteSkill } },
            request,
          )
        ).path.replace(/\/SKILL\.md$/, '');
      } catch (error) {
        if (error instanceof CommittedChangeError)
          throw moveFailure(
            500,
            'storage_error',
            `The move stopped after writing the copy: "${name}" is still in ${fromScope} scope, and its copy in ${toScope} scope may be incomplete.`,
            PARTIALLY_APPLIED,
            `Writing the copy's remaining files failed. The original in ${fromScope} scope was not touched. Inspect the copy in ${toScope} scope and remove it before retrying.`,
            error,
          );
        throw notWritten(error);
      }
    } else {
      let imported: Awaited<ReturnType<MachineSkillOperations['importInline']>>;
      try {
        imported = await operations.importInline(request, request.files);
      } catch (error) {
        throw notWritten(error);
      }
      if (!imported.ok) throw notWritten(new MachineSkillStepRefusal(imported));
    }
    const expected = skillBundleFingerprint(source);
    const stopped =
      toName === name
        ? `The move stopped before removing the original: "${name}" is in both scopes.`
        : `The move stopped before removing the original: "${name}" is still in ${fromScope} scope, and its copy "${toName}" is in ${toScope} scope.`;
    let copy: SkillSnapshot;
    try {
      copy = await snapshot(toScope, toName);
    } catch (error) {
      throw moveFailure(
        500,
        'storage_error',
        stopped,
        PARTIALLY_APPLIED,
        `The copy in ${toScope} scope could not be read back (${stepFailureOf(error).message}), so the original in ${fromScope} scope was not removed. Compare the two before removing either.`,
        error,
      );
    }
    if (skillBundleFingerprint(copy) !== skillBundleFingerprint(copied))
      throw moveFailure(
        500,
        'storage_error',
        stopped,
        PARTIALLY_APPLIED,
        `The copy in ${toScope} scope does not match the original, so the original in ${fromScope} scope was not removed. Compare the two before removing either.`,
      );
    let current: SkillSnapshot;
    try {
      current = await snapshot(fromScope);
    } catch (error) {
      throw moveFailure(
        500,
        'storage_error',
        stopped,
        PARTIALLY_APPLIED,
        `The original in ${fromScope} scope could not be read again (${stepFailureOf(error).message}), so it was not removed. Compare the two before removing either.`,
        error,
      );
    }
    if (skillBundleFingerprint(current) !== expected || current.conflictHosts.length > 0)
      throw moveFailure(
        500,
        'storage_error',
        stopped,
        PARTIALLY_APPLIED,
        `The original in ${fromScope} scope changed during the move, so it was left in place. The copy in ${toScope} scope holds the earlier version; remove it, then move the skill again.`,
      );
    const warnings: Warning[] = [];
    try {
      if (fromScope === 'project') {
        await deleteStudioSkill(store, { name, scope: 'project' });
      } else {
        const deleted =
          source.contentHash === undefined
            ? UNVERIFIED_SOURCE
            : await operations.deleteSkill(name, undefined, source.contentHash);
        if (!deleted.ok) throw new MachineSkillStepRefusal(deleted);
      }
    } catch (error) {
      const after = await (async (): Promise<
        | { readonly state: 'removed' | 'unknown' }
        | { readonly state: SkillSourceStateCode; readonly dropped: readonly string[] }
      > => {
        try {
          if (!(await exists(fromScope))) return { state: 'removed' };
          const remaining = await snapshot(fromScope);
          const present = new Set(remaining.hosts);
          const dropped = [...new Set(source.hosts.filter((host) => !present.has(host)))].sort();
          return {
            state:
              dropped.length === 0 && skillBundleFingerprint(remaining) === expected
                ? 'intact'
                : 'lossy',
            dropped,
          };
        } catch {
          return { state: 'unknown' };
        }
      })();
      if (after.state === 'removed') {
        log.warn(
          {
            event: 'skill-move-scope.source-removal-follow-up-failed',
            fromScope,
            toScope,
            err: error,
          },
          'the original was removed, but a step after its removal failed',
        );
        warnings.push({ code: 'skill_move_cleanup_failed', detail: removalWarning(error) });
      } else {
        const failure = stepFailureOf(error);
        const dropped = 'dropped' in after ? after.dropped : [];
        const divergence =
          error instanceof MachineSkillStepRefusal ? error.refusal.divergence : undefined;
        const unrecorded =
          toScope === 'global'
            ? await recordRetainedSkillCopy({
                base: folders.home,
                scope: 'global',
                toName,
                toDir: destinationFolder,
                toDirRel: skillFolderWithin(folders.home, destinationFolder),
                from: `${fromScope}:${name}`,
                sourceState: after.state,
                reason: failure.reason,
                requestId,
              })
            : '';
        throw moveFailure(
          500,
          'storage_error',
          'Failed to move skill (source removal failed); destination copy retained.',
          {
            moveState: 'destination_retained',
            sourceState: after.state,
            droppedLocations: dropped,
          },
          `${
            after.state === 'intact' && divergence !== undefined
              ? divergenceAdvice(name, fromScope, toScope, divergence)
              : after.state === 'intact'
                ? `Removing the original failed (${failure.message}) without changing it. "${name}" is unchanged in ${fromScope} scope, so nothing was lost; the copy in ${toScope} scope is a duplicate. Remove the copy before retrying.`
                : after.state === 'unknown'
                  ? `Removing the original failed (${failure.message}), and the original in ${fromScope} scope could not be read to check what remains. The copy in ${toScope} scope is complete; compare both before removing either.`
                  : dropped.length > 0
                    ? `Removing the original failed (${failure.message}) after it was removed for ${dropped.join(', ')}. The copy in ${toScope} scope is complete; restore what is missing in ${fromScope} scope from it before removing either.`
                    : `Removing the original failed (${failure.message}), and the original in ${fromScope} scope no longer matches the version that was copied. The copy in ${toScope} scope holds the earlier version; compare both before removing either.`
          }${unrecorded}`,
          error,
        );
      }
    }
    if (toScope === 'global')
      await clearSkillMoveRetentionQuietly(folders.home, 'global', toName, {
        requestId,
        handler: 'skill-move-scope',
        toDirRel: skillFolderWithin(folders.home, destinationFolder),
      });
    const afterMove = async <T>(
      step: string,
      code: WarningCode,
      notDone: (reason: string, error: unknown) => string,
      run: () => Promise<T>,
    ): Promise<T | undefined> => {
      try {
        return await run();
      } catch (error) {
        log.warn(
          { event: 'skill-move-scope.bookkeeping-failed', step, fromScope, toScope, err: error },
          'the skill moved across scopes, but a step after the move failed',
        );
        warnings.push({ code, detail: notDone(bookkeepingReason(error), error) });
        return undefined;
      }
    };
    const lockOf = (scope: SkillScope) =>
      scope === 'project' && brainRecords !== undefined
        ? brainRecords
        : skillsLockRecords(
            skillsLockPath(scope === 'project' ? folders.projectDir : folders.home, scope),
          );
    const lockEntryIn = async (scope: SkillScope, skillName: string) =>
      ownLockEntry(await lockOf(scope).read(), skillName);
    const movedEntryLanded = async () => {
      try {
        const sourceEntry = await lockEntryIn(fromScope, name);
        const landed = await lockEntryIn(toScope, toName);
        if (sourceEntry === undefined || landed === undefined) return false;
        const expected = { ...sourceEntry };
        if (toScope === 'global') delete expected.baselineRef;
        return isDeepStrictEqual(landed, expected);
      } catch (error) {
        log.warn(
          { event: 'skill-move-scope.lock-entry-unverified', fromScope, toScope, err: error },
          'the lock entry transfer failed, and the locks could not be read to tell whether the entry reached the destination',
        );
        return false;
      }
    };
    const lockMoved =
      (await afterMove(
        'lock-entry',
        'skill_import_record_not_moved',
        (reason) =>
          `The skill moved to ${toScope}, but its import record could not be moved with it (${reason}). A stale record may remain under its old name.`,
        async () => {
          try {
            return await transferSkillLockEntry(
              lockOf(fromScope),
              lockOf(toScope),
              toScope,
              name,
              toName,
            );
          } catch (error) {
            if (!(await movedEntryLanded())) throw error;
            log.warn(
              {
                event: 'skill-move-scope.bookkeeping-failed',
                step: 'lock-entry-source',
                fromScope,
                toScope,
                err: error,
              },
              'the lock entry moved, but its old entry could not be removed',
            );
            warnings.push({
              code: 'skill_import_record_not_removed',
              detail: `The skill's import record moved to ${toScope}, but its old ${fromScope} record could not be removed (${bookkeepingReason(error)}). A stale record may remain under its old name.`,
            });
            return true;
          }
        },
      )) === true;
    if (lockMoved) {
      const notRefreshed = (reason: string) =>
        `The skill moved to ${toScope}, but its recorded version could not be refreshed (${reason}), so it may show as modified.`;
      await afterMove('local-hash', 'skill_version_not_refreshed', notRefreshed, async () => {
        const localHash =
          toScope === 'project'
            ? path === undefined
              ? undefined
              : (await store.provenance?.storedSkill(path))?.contentHash
            : operations.find(toName)?.contentHash;
        if (localHash === undefined)
          warnings.push({
            code: 'skill_version_not_refreshed',
            detail: notRefreshed('the moved skill could not be read'),
          });
        else await updateSkillLockEntry(lockOf(toScope), toName, { localHash });
      });
    }
    const movedInto = path;
    if (lockMoved && toScope === 'project' && movedInto !== undefined)
      await afterMove(
        'baseline',
        'skill_baseline_not_recorded',
        (reason) =>
          `${toName} moved into the brain, but its installed version was not recorded (${reason}), so it cannot be reverted to its installed version.`,
        async () => {
          const baseline = await recordMoveBaseline(store, toName, movedInto);
          if (baseline.baselineRef !== undefined)
            await updateSkillLockEntry(lockOf(toScope), toName, {
              baselineRef: baseline.baselineRef,
            });
          if (baseline.warning !== undefined)
            warnings.push({ code: 'skill_baseline_not_recorded', detail: baseline.warning });
        },
      );
    return {
      ...(path === undefined ? {} : { path }),
      droppedLocations: [
        ...new Set(source.hosts.filter((host) => !copy.hosts.includes(host))),
      ].sort(),
      ...replyWarnings(warnings),
    };
  };
  return async (input, requestId) => {
    const progress = { wrote: false };
    const requestContext = requestId === undefined ? {} : { requestId };
    let result: MovedSkill;
    try {
      result = await move(input, progress, requestId);
    } catch (error) {
      if (error instanceof SkillMoveScopeFailure) {
        recordOutcome(error.data.moveState, error.data.sourceState, error.data.retentionLedger, {
          ...requestContext,
          status: error.status,
          droppedLocationCount: error.data.droppedLocations.length,
          message: error.message,
        });
        throw error;
      }
      const outcome = progress.wrote ? PARTIALLY_APPLIED : NOTHING_WRITTEN;
      recordOutcome(outcome.moveState, undefined, undefined, { ...requestContext, status: 500 });
      throw moveFailure(
        500,
        'storage_error',
        progress.wrote
          ? 'Failed to move skill across scopes; the move may be partially applied.'
          : 'Failed to move skill across scopes; nothing was written.',
        outcome,
        progress.wrote
          ? `Inspect the source "${input.fromScope}:${input.name}" and destination "${input.toScope}:${input.toName ?? input.name}" before retrying.`
          : `The failure happened before anything was copied, so "${input.fromScope}:${input.name}" is unchanged. Retrying is safe once the underlying error clears.`,
        error,
      );
    }
    recordOutcome('success', undefined, undefined, {
      ...requestContext,
      status: 200,
      droppedLocationCount: result.droppedLocations.length,
      logLevel: 'debug',
      message: 'cross-scope skill move completed',
    });
    return result;
  };
}

export function detectedSkill(
  skill: CatalogSkill,
): LocalApiHandlerOutputs['skills']['detected']['list']['items'][number] {
  const { plugin, marketplace, pluginProvider, repositoryUrl } = skill.provenance;
  return {
    name: skill.name,
    description: skill.description || null,
    path: skill.home,
    hosts: skill.sourceHarnesses,
    filePaths: [...skill.files.scripts, ...skill.files.references].map((file) =>
      relative(skill.home, file).split(sep).join('/'),
    ),
    plugin: plugin
      ? {
          name: plugin,
          marketplace: marketplace || plugin,
          provider: pluginProvider || skill.sourceHarness,
          url: repositoryUrl ?? null,
        }
      : null,
    outsideBrain: skill.outsideProject === true,
  };
}

export function createMachineSkillProcedures(
  options: MachineSkillProceduresOptions,
): Partial<Pick<LocalSkillsApiDeps, 'moveScope' | 'detected'>> {
  const { machineSkills, skillStores } = options;
  if (skillStores === undefined) return {};
  return {
    detected: async () => {
      const store = skillStores({
        ...storeWriter({}, options.getPrincipal()),
        refusalHandler: 'local-api',
      });
      if (store.local === undefined) return undefined;
      const served = new Set((await store.catalog.listServedSkills()).map((skill) => skill.name));
      return store.local.installedSkills(served).skills.map(detectedSkill);
    },
    moveScope: createMachineSkillMove(
      createMachineSkillOperations(machineSkills),
      skillStores,
      {
        contentDir: options.contentDir,
        home: machineSkills.home,
        projectDir: options.projectDir,
      },
      options.getPrincipal,
      options.log,
      options.skillImports,
    ),
  };
}
