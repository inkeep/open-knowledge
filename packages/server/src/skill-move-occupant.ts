import { existsSync } from 'node:fs';
import type { SkillRetentionLedgerCode, SkillSourceStateCode } from '@inkeep/openknowledge-core';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { getLogger } from './logger.ts';
import {
  clearSkillMoveRetention,
  recordSkillMoveRetention,
  type SkillMoveRetentionRead,
  type SkillMoveRetentionRecord,
} from './skill-move-retained-store.ts';

type SkillOccupantHash =
  | { ok: true; hash: string }
  | { ok: false; kind: 'no-manifest'; reason: string }
  | { ok: false; kind: 'absent'; reason: string }
  | { ok: false; kind: 'read-error'; reason: string; cause: unknown };

type RetainedOccupantVerdict =
  | { kind: 'retained'; record: SkillMoveRetentionRecord }
  | { kind: 'ledger-unreadable' }
  | { kind: 'occupant-unverifiable' }
  | { kind: 'retained-slot-unverifiable' }
  | { kind: 'occupant-unreadable' }
  | { kind: 'stray-occupant' }
  | { kind: 'plain-collision' };

export const SKILL_MOVE_COLLISION_DETAIL =
  'Delete or rename it first; this move will not overwrite it.';

export const RETENTION_LEDGER_CODE_BY_VERDICT: Record<
  RetainedOccupantVerdict['kind'],
  SkillRetentionLedgerCode | undefined
> = {
  retained: undefined,
  'plain-collision': undefined,
  'stray-occupant': undefined,
  'ledger-unreadable': 'unreadable',
  'occupant-unverifiable': 'occupant_unverifiable',
  'retained-slot-unverifiable': 'occupant_unverifiable',
  'occupant-unreadable': 'occupant_unverifiable',
};

export function readSkillContentHash(dir: string): SkillOccupantHash {
  try {
    const parsed = parseSkillDir(dir);
    if (parsed !== null) return { ok: true, hash: parsed.contentHash };
    return existsSync(dir)
      ? { ok: false, kind: 'no-manifest', reason: 'it has no readable SKILL.md' }
      : { ok: false, kind: 'absent', reason: 'it does not exist' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      kind: 'read-error',
      reason: code ? `it could not be read (${code})` : 'it could not be read',
      cause: err,
    };
  }
}

export function describeRetainedOccupant(
  toDirRel: string,
  ledger: SkillMoveRetentionRead,
  occupant: SkillOccupantHash,
): { verdict: RetainedOccupantVerdict; detail: string | undefined; cause?: unknown } {
  const record = ledger.state === 'record' ? ledger.record : null;
  const retained =
    record !== null &&
    record.retainedContentHash !== '' &&
    occupant.ok &&
    record.retainedContentHash === occupant.hash
      ? record
      : null;
  const origin =
    record !== null && record.from !== '' ? `a move of "${record.from}"` : 'an earlier move';
  const when = record?.retainedAt ? ` on ${record.retainedAt}` : '';
  if (retained?.sourceState === 'intact') {
    return {
      verdict: { kind: 'retained', record: retained },
      detail: `${toDirRel} is a copy this server retained${when} when ${origin} failed to remove the source. That source was verified unchanged, so this copy is a redundant duplicate whose install records never transferred: remove it, then retry. This call wrote nothing.`,
    };
  }
  if (retained !== null) {
    return {
      verdict: { kind: 'retained', record: retained },
      detail: `${toDirRel} is a copy this server retained${when} when ${origin} failed to remove the source. Do NOT delete it before reconciling it against the source: it may hold the only copy of files that failed removal already deleted. Reconcile the two locations, then remove whichever copy is redundant. This call wrote nothing.`,
    };
  }
  if (ledger.state === 'unreadable') {
    return {
      verdict: { kind: 'ledger-unreadable' },
      detail: `A directory already exists at ${toDirRel}, and this server could not read its retained-destination ledger (${ledger.reason}), so it cannot tell whether that directory is a copy an earlier failed move retained. Do NOT delete it before comparing it against the source. This call wrote nothing.`,
      cause: ledger.cause,
    };
  }
  if (record !== null && !occupant.ok && occupant.kind === 'no-manifest') {
    return {
      verdict: { kind: 'retained-slot-unverifiable' },
      detail: `A directory already exists at ${toDirRel} with no readable SKILL.md, and this server has a record of retaining a copy under this name${when} when ${origin} failed to remove the source. Nothing in it could be matched against that record, so verify it against the source before assuming it is that copy.`,
    };
  }
  if (record !== null && !occupant.ok) {
    return {
      verdict: { kind: 'occupant-unverifiable' },
      detail: `A directory already exists at ${toDirRel}, and this server has a record of retaining a copy under that name${when} from ${origin}, but it could not read that directory to confirm the copy is the one it retained (${occupant.reason}). Do NOT delete it before comparing it against the source. This call wrote nothing.`,
      cause: occupant.kind === 'read-error' ? occupant.cause : undefined,
    };
  }
  if (!occupant.ok && occupant.kind === 'read-error') {
    return {
      verdict: { kind: 'occupant-unreadable' },
      detail: `A directory exists at ${toDirRel} and this server could not read it to determine whether it is a skill (${occupant.reason}). Verify it against the source before removing it; this move will not overwrite it. This call wrote nothing.`,
      cause: occupant.cause,
    };
  }
  if (!occupant.ok && occupant.kind === 'no-manifest') {
    return {
      verdict: { kind: 'stray-occupant' },
      detail: `A directory exists at ${toDirRel} with no readable SKILL.md. Verify it against the source before removing it; this move will not overwrite it. This call wrote nothing.`,
    };
  }
  return { verdict: { kind: 'plain-collision' }, detail: undefined };
}

export async function recordRetainedSkillCopy(retained: {
  readonly base: string | undefined;
  readonly scope: 'project' | 'global';
  readonly toName: string;
  readonly toDir: string;
  readonly toDirRel: string;
  readonly from: string;
  readonly sourceState: SkillSourceStateCode;
  readonly reason: string;
  readonly requestId: string | undefined;
}): Promise<string> {
  const retainedHash = readSkillContentHash(retained.toDir);
  if (retained.base !== undefined) {
    let failure: unknown = retainedHash.ok
      ? undefined
      : new Error(`the destination copy could not be hashed (${retainedHash.reason})`, {
          cause: retainedHash.kind === 'read-error' ? retainedHash.cause : undefined,
        });
    if (retainedHash.ok) {
      try {
        await recordSkillMoveRetention(retained.base, retained.scope, retained.toName, {
          retainedAt: new Date().toISOString(),
          from: retained.from,
          to: `${retained.scope}:${retained.toName}`,
          sourceState: retained.sourceState,
          reason: retained.reason,
          retainedContentHash: retainedHash.hash,
        });
        return '';
      } catch (err) {
        failure = err;
      }
    }
    getLogger('skill-move-scope').error(
      {
        event: 'skill-move-scope.retention-record-failed',
        requestId: retained.requestId,
        handler: 'skill-move-scope',
        toScope: retained.scope,
        toDirRel: retained.toDirRel,
        sourceState: retained.sourceState,
        err: failure,
      },
      'could not record the retained destination copy — a retry will report an ordinary name collision instead of a retained copy',
    );
  }
  return retainedHash.ok
    ? ` This server could not record the retention, so a retry will not recognise ${retained.toDirRel} as a copy it retained and will report an ordinary name collision instead.`
    : ` This server could not read the destination copy at ${retained.toDirRel} to confirm it is intact (${retainedHash.reason}), so do not rely on it for recovery until you have inspected it yourself. It was not recorded as a retained copy either, so a retry will report an ordinary name collision instead.`;
}

export async function clearSkillMoveRetentionQuietly(
  base: string | undefined,
  scope: 'project' | 'global',
  name: string,
  context: Record<string, unknown>,
): Promise<void> {
  if (base === undefined) return;
  try {
    await clearSkillMoveRetention(base, scope, name);
  } catch (err) {
    getLogger('skill-move-scope').warn(
      {
        event: 'skill-move-scope.retention-clear-failed',
        scope,
        name,
        ...context,
        err,
      },
      'could not clear a retained-destination record — a later collision on this name may still report it as retained',
    );
  }
}
