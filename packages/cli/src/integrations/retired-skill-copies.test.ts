import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { discoverySkillBaseHash } from './discovery-skill-index.ts';
import {
  findRetiredBuiltinSkillCopies,
  sweepRetiredBuiltinSkillCopies,
} from './retired-skill-copies.ts';

const CLOUD_WRITTEN = (name: string) => {
  const text = `---\nname: ${name}\ndescription: x\nmetadata:\n  author: Inkeep\n  openknowledge-channel: cloud\n---\n# OpenKnowledge\n`;
  return text.replace(
    'metadata:\n',
    `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(text)}\n`,
  );
};
const STORE_WRITTEN = (name: string) =>
  `---\nname: ${name}\ndescription: x\nmetadata:\n  openknowledge-version: 0.9.0\n  openknowledge-hash: sha256:abc\n---\n# Write a skill\n`;
const V0_TEAM_SKILL =
  '---\nname: open-knowledge\ndescription: Our team guidance.\nmetadata:\n  author: "Inkeep"\n  repository: "https://github.com/inkeep/open-knowledge-skills"\n---\n# Team notes\n';
const EDITED_AFTER_REFRESH =
  '---\nname: open-knowledge\ndescription: x\nmetadata:\n  openknowledge-channel: cloud\n  openknowledge-base-hash: 5f1c0d9e\n---\n# Edited by hand\n';

describe('sweepRetiredBuiltinSkillCopies', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-retired-skills-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function seed(root: string, name: string, text: string, extra?: string): string {
    const dir = join(home, ...root.split('/'), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), text);
    if (extra !== undefined) writeFileSync(join(dir, extra), 'more');
    return dir;
  }

  function seedSuccessors(...roots: string[]): void {
    for (const root of roots) seed(root, 'openknowledge', CLOUD_WRITTEN('openknowledge'));
  }

  test('removes the copies OpenKnowledge wrote under both retired names, in every user root', () => {
    const claude = seed(
      '.claude/skills',
      'open-knowledge',
      CLOUD_WRITTEN('open-knowledge'),
      '_changelog.md',
    );
    const agents = seed('.agents/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    const cursor = seed(
      '.cursor/skills',
      'open-knowledge-discovery',
      CLOUD_WRITTEN('open-knowledge-discovery'),
    );
    seedSuccessors('.claude/skills', '.agents/skills', '.cursor/skills');

    const outcomes = sweepRetiredBuiltinSkillCopies({ home, env: {} });

    expect(outcomes).toEqual(
      expect.arrayContaining([
        {
          path: claude,
          retiredName: 'open-knowledge',
          successor: 'openknowledge',
          action: 'removed',
        },
        {
          path: agents,
          retiredName: 'open-knowledge',
          successor: 'openknowledge',
          action: 'removed',
        },
        {
          path: cursor,
          retiredName: 'open-knowledge-discovery',
          successor: 'openknowledge',
          action: 'removed',
        },
      ]),
    );
    expect(outcomes).toHaveLength(3);
    for (const dir of [claude, agents, cursor]) expect(existsSync(dir)).toBe(false);
  });

  test('keeps a stamped copy that records no hash it can be checked against', () => {
    const dir = seed(
      '.cursor/skills',
      'open-knowledge-write-skill',
      STORE_WRITTEN('open-knowledge-write-skill'),
    );

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([
      {
        path: dir,
        retiredName: 'open-knowledge-write-skill',
        successor: 'openknowledge-write-skill',
        action: 'kept-changed',
      },
    ]);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('keeps an unedited copy that holds a file the person added beside it', () => {
    const dir = seed(
      '.claude/skills',
      'open-knowledge',
      CLOUD_WRITTEN('open-knowledge'),
      'my-notes.md',
    );

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([
      {
        path: dir,
        retiredName: 'open-knowledge',
        successor: 'openknowledge',
        action: 'kept-changed',
      },
    ]);
    expect(readFileSync(join(dir, 'my-notes.md'), 'utf8')).toBe('more');
  });

  test('removes the discovery skill a released Cloud build wrote and keeps the unstamped v0 Stable copy', () => {
    const released = seed(
      '.agents/skills',
      'open-knowledge-discovery',
      CLOUD_WRITTEN('open-knowledge-discovery'),
    );
    const v0 = seed(
      '.claude/skills',
      'open-knowledge-discovery',
      '---\nname: open-knowledge-discovery\ndescription: x\nmetadata:\n  author: "Inkeep"\n  repository: "https://github.com/inkeep/open-knowledge-skills"\n---\n# OpenKnowledge\n',
    );
    seedSuccessors('.agents/skills');

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual(
      expect.arrayContaining([
        {
          path: released,
          retiredName: 'open-knowledge-discovery',
          successor: 'openknowledge',
          action: 'removed',
        },
        {
          path: v0,
          retiredName: 'open-knowledge-discovery',
          successor: 'openknowledge',
          action: 'kept-foreign',
        },
      ]),
    );
    expect(existsSync(released)).toBe(false);
    expect(existsSync(join(v0, 'SKILL.md'))).toBe(true);
  });

  test("keeps and reports a team's committed v0 skill that carries no OpenKnowledge stamp", () => {
    const dir = seed('.claude/skills', 'open-knowledge', V0_TEAM_SKILL);

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([
      {
        path: dir,
        retiredName: 'open-knowledge',
        successor: 'openknowledge',
        action: 'kept-foreign',
      },
    ]);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(V0_TEAM_SKILL);
  });

  test('keeps a stamped copy whose recorded content hash no longer matches its text', () => {
    const dir = seed('.claude/skills', 'open-knowledge', EDITED_AFTER_REFRESH);

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([
      {
        path: dir,
        retiredName: 'open-knowledge',
        successor: 'openknowledge',
        action: 'kept-changed',
      },
    ]);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('leaves the copies whose successor the caller is still installing', () => {
    const dir = seed('.claude/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));

    expect(
      sweepRetiredBuiltinSkillCopies({ home, env: {}, keepSuccessors: new Set(['openknowledge']) }),
    ).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(findRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([
      expect.objectContaining({ path: dir, state: 'ours' }),
    ]);
  });

  test('sweeps only the roots the named editors read', () => {
    const claude = seed('.claude/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    const copilot = seed('.copilot/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    seedSuccessors('.claude/skills', '.copilot/skills');

    sweepRetiredBuiltinSkillCopies({ home, env: {}, editors: ['claude'] });

    expect(existsSync(claude)).toBe(false);
    expect(existsSync(copilot)).toBe(true);
  });

  test('keeps an unedited copy in a root that does not hold its successor yet, for the tools still loading it', () => {
    const shared = seed('.agents/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    const own = seed('.cursor/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    seedSuccessors('.cursor/skills');

    sweepRetiredBuiltinSkillCopies({ home, env: {}, editors: ['cursor'] });

    expect(existsSync(own)).toBe(false);
    expect(existsSync(join(shared, 'SKILL.md'))).toBe(true);
  });

  test('keeps an unedited copy beside a successor folder OpenKnowledge did not write', () => {
    const retired = seed('.claude/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));
    seed(
      '.claude/skills',
      'openknowledge',
      '---\nname: openknowledge\ndescription: mine\n---\n# mine\n',
    );
    mkdirSync(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'), { recursive: true });
    const shared = seed('.agents/skills', 'open-knowledge', CLOUD_WRITTEN('open-knowledge'));

    sweepRetiredBuiltinSkillCopies({ home, env: {} });

    expect(existsSync(join(retired, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(shared, 'SKILL.md'))).toBe(true);
  });

  test('never touches a folder already under a current name', () => {
    const current = seed('.claude/skills', 'openknowledge', CLOUD_WRITTEN('openknowledge'));

    expect(sweepRetiredBuiltinSkillCopies({ home, env: {} })).toEqual([]);
    expect(existsSync(current)).toBe(true);
  });
});
