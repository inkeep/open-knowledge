import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import { describeRetainedOccupant, recordRetainedSkillCopy } from './skill-move-occupant.ts';
import { readSkillMoveRetention } from './skill-move-retained-store.ts';

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ok-move-occupant-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const writeSkill = (name: string): string => {
  const dir = join(base, 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A test skill\n---\n\nBody.\n`,
  );
  return dir;
};

const retainedCopy = (toDir: string) => ({
  base,
  scope: 'global' as const,
  toName: 'alpha',
  toDir,
  toDirRel: 'skills/alpha',
  from: 'project:alpha',
  sourceState: 'intact' as const,
  reason: 'UNLINK_FAILED',
  requestId: 'req-occupant-1',
});

describe('describeRetainedOccupant', () => {
  const ledgerError = new Error('ledger read failed');
  const occupantError = new Error('occupant read failed');
  const unreadableOccupant = {
    ok: false,
    kind: 'read-error',
    reason: 'it could not be read (EACCES)',
    cause: occupantError,
  } as const;

  test('a refusal that blames the ledger carries the ledger error even when the folder is unreadable too', () => {
    const { verdict, cause } = describeRetainedOccupant(
      'skills/alpha',
      { state: 'unreadable', reason: 'it is not valid JSON', cause: ledgerError },
      unreadableOccupant,
    );
    expect(verdict.kind).toBe('ledger-unreadable');
    expect(cause).toBe(ledgerError);
  });

  test('a refusal that blames the folder carries the folder error', () => {
    const { verdict, cause } = describeRetainedOccupant(
      'skills/alpha',
      { state: 'none' },
      unreadableOccupant,
    );
    expect(verdict.kind).toBe('occupant-unreadable');
    expect(cause).toBe(occupantError);
  });
});

describe('recordRetainedSkillCopy', () => {
  test('records the retained copy under its content hash and adds no note', async () => {
    const toDir = writeSkill('alpha');
    expect(await recordRetainedSkillCopy(retainedCopy(toDir))).toBe('');
    expect(readSkillMoveRetention(base, 'global', 'alpha')).toMatchObject({
      state: 'record',
      record: {
        from: 'project:alpha',
        to: 'global:alpha',
        reason: 'UNLINK_FAILED',
        retainedContentHash: parseSkillDir(toDir)?.contentHash,
      },
    });
  });

  test('a record it cannot write is logged under skill-move-scope with the request id and named in the note', async () => {
    const toDir = writeSkill('alpha');
    mkdirSync(join(base, '.openknowledge', 'local'), { recursive: true });
    writeFileSync(join(base, '.openknowledge', 'local', 'skill-move-retained.json'), '{not json');
    const error = vi.spyOn(getLogger('skill-move-scope'), 'error');
    const note = await recordRetainedSkillCopy(retainedCopy(toDir));
    expect(note).toContain('could not record the retention');
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'skill-move-scope.retention-record-failed',
        requestId: 'req-occupant-1',
        toDirRel: 'skills/alpha',
      }),
      expect.any(String),
    );
  });
});
