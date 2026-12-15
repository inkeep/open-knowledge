import { describe, expect, test } from 'vitest';
import {
  extractSkillRefs,
  isOpenKnowledgeSkillRepo,
  isOpenKnowledgeSkillsSource,
  RENAMED_PACK_SKILLS,
  renamedSkillName,
  retiredBuiltinSkillNames,
  rewriteSkillRefs,
} from './skills.ts';

describe('rewriteSkillRefs', () => {
  test('rewrites both forms the extractor reads', () => {
    const body = 'Load /grill-me first.\nInline: `/grill-me`.\n(/grill-me) and [/grill-me]\n';
    expect(rewriteSkillRefs(body, 'grill-me', 'grilling')).toBe(
      'Load /grilling first.\nInline: `/grilling`.\n(/grilling) and [/grilling]\n',
    );
  });

  test('leaves alone every occurrence that draws no edge', () => {
    const inert = [
      'A path /grill-me/steps.md keeps going.',
      'No boundary before x/grill-me.',
      'Hyphen run /grill-me-2 is a different slug.',
    ];
    for (const body of inert) {
      expect(extractSkillRefs(body)).not.toContain('grill-me');
      expect(rewriteSkillRefs(body, 'grill-me', 'grilling')).toBe(body);
    }
  });

  test('rewrites only the named skill, not its neighbours', () => {
    const body = 'Use /alpha then /beta then /alphabet.\n';
    expect(rewriteSkillRefs(body, 'alpha', 'omega')).toBe(
      'Use /omega then /beta then /alphabet.\n',
    );
  });

  test('handles adjacent refs and repeats', () => {
    expect(rewriteSkillRefs('/ab /ab (/ab) `/ab`', 'ab', 'cd')).toBe('/cd /cd (/cd) `/cd`');
    expect(rewriteSkillRefs('/a /a', 'a', 'b')).toBe('/a /a');
  });

  test('no-ops when the name is unchanged, stop-listed, or absent', () => {
    expect(rewriteSkillRefs('Load /grill-me.', 'grill-me', 'grill-me')).toBe('Load /grill-me.');
    expect(rewriteSkillRefs('Files under /tmp.', 'tmp', 'temp')).toBe('Files under /tmp.');
    expect(rewriteSkillRefs('Nothing here.', 'grill-me', 'grilling')).toBe('Nothing here.');
  });

  test('a rewritten body extracts the new name and no longer the old', () => {
    const out = rewriteSkillRefs('See /grill-me and `/grill-me`.', 'grill-me', 'grilling');
    expect(extractSkillRefs(out)).toEqual(['grilling']);
  });
});

describe('isOpenKnowledgeSkillsSource', () => {
  test('matches the bare repo, a skills.sh listing URL, and a git URL', () => {
    for (const source of [
      'inkeep/open-knowledge-skills',
      'https://skills.sh/inkeep/open-knowledge-skills/note-taking',
      'https://github.com/inkeep/open-knowledge-skills.git',
      'git@github.com:inkeep/open-knowledge-skills.git',
    ]) {
      expect(isOpenKnowledgeSkillsSource(source)).toBe(true);
    }
  });

  test('a lookalike owner is not us', () => {
    expect(isOpenKnowledgeSkillsSource('notinkeep/open-knowledge-skills')).toBe(false);
    expect(isOpenKnowledgeSkillsSource('inkeep/open-knowledge-skills-fork')).toBe(false);
  });

  test("our repo path on somebody else's host is not us", () => {
    for (const source of [
      'https://evil.example/inkeep/open-knowledge-skills',
      'evil.example.com/inkeep/open-knowledge-skills',
      'https://evil.example/redirect?to=inkeep/open-knowledge-skills',
      'git@evil.example:inkeep/open-knowledge-skills.git',
    ]) {
      expect(isOpenKnowledgeSkillsSource(source)).toBe(false);
    }
  });

  test('does not match somebody else', () => {
    for (const source of [
      'someone-else/skills',
      'inkeep/agents',
      'https://skills.sh/anthropics/skills/code-review',
      'adopt:claude',
      '',
    ]) {
      expect(isOpenKnowledgeSkillsSource(source)).toBe(false);
    }
  });
});

describe('isOpenKnowledgeSkillRepo', () => {
  test('accepts both OpenKnowledge skill repositories, in any case', () => {
    expect(isOpenKnowledgeSkillRepo('inkeep/open-knowledge-skills')).toBe(true);
    expect(isOpenKnowledgeSkillRepo('Inkeep/OpenKnowledge-Plugins')).toBe(true);
  });

  test('accepts the plugins repository under its name before the openknowledge rename, which skill lockfiles record', () => {
    expect(isOpenKnowledgeSkillRepo('inkeep/open-knowledge-plugins')).toBe(true);
    expect(isOpenKnowledgeSkillRepo('Inkeep/Open-Knowledge-Plugins')).toBe(true);
  });

  test('refuses any other repository', () => {
    expect(isOpenKnowledgeSkillRepo('inkeep/openknowledge')).toBe(false);
    expect(isOpenKnowledgeSkillRepo('someone-else/open-knowledge-plugins')).toBe(false);
    expect(isOpenKnowledgeSkillRepo('someone-else/openknowledge-plugins')).toBe(false);
  });
});

describe('RENAMED_PACK_SKILLS', () => {
  test('answers nothing for a name it does not list, including one every object inherits', () => {
    expect(RENAMED_PACK_SKILLS['open-knowledge-pack-plain-notes']).toBe('note-taking');
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect(RENAMED_PACK_SKILLS[name]).toBeUndefined();
  });
});

describe('renamedSkillName', () => {
  test('maps the retired built-in names to their hyphenless successors', () => {
    expect(renamedSkillName('open-knowledge')).toBe('openknowledge');
    expect(renamedSkillName('open-knowledge-discovery')).toBe('openknowledge');
    expect(renamedSkillName('open-knowledge-write-skill')).toBe('openknowledge-write-skill');
  });

  test('keeps answering the pack renames and nothing for other names', () => {
    expect(renamedSkillName('open-knowledge-pack-plain-notes')).toBe('note-taking');
    expect(renamedSkillName('openknowledge')).toBeUndefined();
    expect(renamedSkillName('constructor')).toBeUndefined();
  });

  test('lists the retired names a current built-in replaced', () => {
    expect(retiredBuiltinSkillNames('openknowledge')).toEqual([
      'open-knowledge',
      'open-knowledge-discovery',
    ]);
    expect(retiredBuiltinSkillNames('openknowledge-write-skill')).toEqual([
      'open-knowledge-write-skill',
    ]);
    expect(retiredBuiltinSkillNames('note-taking')).toEqual([]);
  });
});
