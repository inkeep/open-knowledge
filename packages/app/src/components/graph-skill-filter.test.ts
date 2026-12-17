import { describe, expect, test } from 'vitest';
import { filterGraphSkillNodes } from './graph-skill-filter';
import type { GraphData } from './graph-view-utils';

function doc(id: string, documentPath: string, managed = false) {
  return {
    kind: 'doc' as const,
    id,
    documentPath,
    anchor: null,
    label: documentPath,
    ...(managed ? { managed: true as const } : {}),
  };
}

function builtinDoc(id: string, documentPath: string) {
  return doc(id, documentPath, true);
}

function graph(
  nodes: ReturnType<typeof doc>[],
  links: Array<{ source: string; target: string }>,
): GraphData {
  return { nodes, links } as GraphData;
}

const BUILTIN_SKILL = '__skill__/global/openknowledge-write-skill';
const BUILTIN_REF = '__skill__/global/openknowledge-write-skill/references/patterns';
const USER_SKILL = '__skill__/global/my-notes';
const BRAIN_SKILL = '.claude/skills/team-conventions/SKILL.md';
const PACK_SKILL = '__skill__/global/open-knowledge-pack-worldbuilding';

const SHOW_FULLSCREEN = 'hide-builtins' as const;
const DOCKED = 'all' as const;
const HIDE_ALL = 'none' as const;

describe('filterGraphSkillNodes', () => {
  test('drops an unreferenced built-in bundle, keeping content and user skills', () => {
    const result = filterGraphSkillNodes(
      graph(
        [
          doc('a', 'notes/index.md'),
          builtinDoc('b', BUILTIN_SKILL),
          builtinDoc('c', BUILTIN_REF),
          doc('d', USER_SKILL),
        ],
        [{ source: 'b', target: 'c' }],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['a', 'd']);
    expect(result.links).toEqual([]);
  });

  test("a bundle's own structural edges do not make it self-referenced", () => {
    const result = filterGraphSkillNodes(
      graph(
        [builtinDoc('b', BUILTIN_SKILL), builtinDoc('c', BUILTIN_REF)],
        [{ source: 'b', target: 'c' }],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes).toEqual([]);
  });

  test('keeps a built-in that another skill links directly, with its references', () => {
    const result = filterGraphSkillNodes(
      graph(
        [doc('u', USER_SKILL), builtinDoc('b', BUILTIN_SKILL), builtinDoc('c', BUILTIN_REF)],
        [
          { source: 'u', target: 'b' },
          { source: 'b', target: 'c' },
        ],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['b', 'c', 'u']);
    expect(result.links).toHaveLength(2);
  });

  test('never hides a user skill whose name merely looks built-in', () => {
    const result = filterGraphSkillNodes(graph([doc('p', PACK_SKILL)], []), SHOW_FULLSCREEN);
    expect(result.nodes.map((n) => n.id)).toEqual(['p']);
  });

  test('an unflagged node is never treated as built-in, whatever it is named', () => {
    const result = filterGraphSkillNodes(
      graph([doc('b', BUILTIN_SKILL), doc('c', BUILTIN_REF)], [{ source: 'b', target: 'c' }]),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['b', 'c']);
  });

  test('keeps project skills at the default setting', () => {
    const result = filterGraphSkillNodes(graph([doc('p', BRAIN_SKILL)], []), SHOW_FULLSCREEN);
    expect(result.nodes.map((n) => n.id)).toEqual(['p']);
  });

  test('showSkills=false drops every skill node including referenced built-ins', () => {
    const result = filterGraphSkillNodes(
      graph(
        [
          doc('a', 'notes/index.md'),
          doc('u', USER_SKILL),
          builtinDoc('b', BUILTIN_SKILL),
          doc('p', BRAIN_SKILL),
        ],
        [
          { source: 'u', target: 'b' },
          { source: 'a', target: 'p' },
        ],
      ),
      HIDE_ALL,
    );
    expect(result.nodes.map((n) => n.id)).toEqual(['a']);
    expect(result.links).toEqual([]);
  });

  test('the docked local graph keeps unreferenced built-ins', () => {
    const result = filterGraphSkillNodes(
      graph(
        [builtinDoc('b', BUILTIN_SKILL), builtinDoc('c', BUILTIN_REF)],
        [{ source: 'b', target: 'c' }],
      ),
      DOCKED,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['b', 'c']);
  });

  test('keeps only the selected skill node beyond the hidden-skills preference', () => {
    const input = graph(
      [
        doc('a', 'notes/index.md'),
        doc('p', BRAIN_SKILL),
        doc('r', '.claude/skills/team-conventions/references/missing.md'),
        doc('u', USER_SKILL),
      ],
      [
        { source: 'a', target: 'r' },
        { source: 'p', target: 'r' },
      ],
    );
    const selected = filterGraphSkillNodes(input, HIDE_ALL, 'r');
    expect(selected.nodes.map((node) => node.id)).toEqual(['a', 'r']);
    expect(selected.links).toEqual([{ source: 'a', target: 'r' }]);
    expect(filterGraphSkillNodes(input, HIDE_ALL).nodes.map((node) => node.id)).toEqual(['a']);
  });

  test('a graph with no skill nodes is returned untouched', () => {
    const input = graph([doc('a', 'notes/index.md')], []);
    expect(filterGraphSkillNodes(input, SHOW_FULLSCREEN)).toBe(input);
  });

  test('hides the project-scope built-in projection as well as the global ones', () => {
    const result = filterGraphSkillNodes(
      graph(
        [
          builtinDoc('g', '__skill__/global/open-knowledge-discovery'),
          builtinDoc('p', '.claude/skills/openknowledge/SKILL.md'),
        ],
        [],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes).toEqual([]);
  });

  test('keeps a built-in connected to a user skill regardless of authored direction', () => {
    const result = filterGraphSkillNodes(
      graph(
        [builtinDoc('b', BUILTIN_SKILL), doc('u', USER_SKILL)],
        [
          { source: 'b', target: 'u' },
          { source: 'u', target: 'b' },
        ],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['b', 'u']);
    expect(result.links).toHaveLength(2);
  });

  test('keeps built-ins connected across bundle boundaries visible', () => {
    const result = filterGraphSkillNodes(
      graph(
        [
          builtinDoc('b', BUILTIN_SKILL),
          builtinDoc('d', '__skill__/global/open-knowledge-discovery'),
        ],
        [
          { source: 'b', target: 'd' },
          { source: 'd', target: 'b' },
        ],
      ),
      SHOW_FULLSCREEN,
    );
    expect(result.nodes.map((n) => n.id).sort()).toEqual(['b', 'd']);
  });
});
