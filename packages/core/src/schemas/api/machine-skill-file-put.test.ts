import { describe, expect, test } from 'vitest';
import {
  BrainSkillFilePutRequestSchema,
  MachineSkillFileGetSuccessSchema,
  MachineSkillFilePutRequestSchema,
  MachineSkillFilePutSuccessSchema,
  SkillFilePutRequestSchema,
} from './tags-search.ts';

const save = { scope: 'global', name: 'pdf', path: 'SKILL.md', content: '# PDF\n' };

describe('machine skill file saves', () => {
  test('accept the text the edit started from', () => {
    expect(MachineSkillFilePutRequestSchema.parse({ ...save, base: '# Old\n' })).toMatchObject({
      base: '# Old\n',
    });
    expect(MachineSkillFilePutRequestSchema.parse(save).base).toBeUndefined();
  });

  test('still refuse a control character in Markdown content', () => {
    const result = MachineSkillFilePutRequestSchema.safeParse({
      ...save,
      content: '# PDF\u0007\n',
      base: '# PDF\n',
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => issue.path)).toContainEqual(['content']);
  });

  test('leave the shared skill file save refusing a starting text', () => {
    expect(
      SkillFilePutRequestSchema.safeParse({ ...save, scope: 'project', base: '# Old\n' }).success,
    ).toBe(false);
  });

  test('let project skill file saves carry the text the edit started from', () => {
    expect(
      BrainSkillFilePutRequestSchema.parse({ ...save, scope: 'project', base: '# Old\n' }),
    ).toMatchObject({ base: '# Old\n' });
    expect(
      BrainSkillFilePutRequestSchema.parse({ ...save, scope: 'project' }).base,
    ).toBeUndefined();
  });

  test('answer with the notice for an outside version that was kept', () => {
    const notice = {
      id: 'n1',
      docName: '__skill__/global/pdf',
      file: 'SKILL.md',
      createdAt: '2026-10-27T00:00:00.000Z',
      lastAt: '2026-10-27T00:00:00.000Z',
      events: 1,
      entries: [],
      kind: 'both_kept',
      kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
    };
    expect(
      MachineSkillFilePutSuccessSchema.parse({
        path: 'SKILL.md',
        created: false,
        kind: 'file',
        content: false,
        notice,
      }).notice,
    ).toEqual(notice);
  });
});

describe('machine skill file reads', () => {
  const read = { path: 'SKILL.md', kind: 'file', text: '# PDF\n' };

  test('answer with the revision of the text they read', () => {
    expect(MachineSkillFileGetSuccessSchema.parse({ ...read, revision: 'r1' }).revision).toBe('r1');
    expect(MachineSkillFileGetSuccessSchema.safeParse(read).success).toBe(false);
  });

  test('refuse an empty revision', () => {
    expect(MachineSkillFileGetSuccessSchema.safeParse({ ...read, revision: '' }).success).toBe(
      false,
    );
  });
});
