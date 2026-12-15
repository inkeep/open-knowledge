import { describe, expect, test } from 'vitest';
import {
  CLOUD_SKILL_ROOTS,
  pickCloudSkillRoots,
  type SkillRootScope,
  skillRootsReadBy,
} from './cloud-skill-roots.ts';
import type { EditorId } from './editors.ts';

const SUBSET_TOOLS = ['claude', 'codex', 'cursor', 'copilot', 'opencode', 'pi'] as const;

const DOCUMENTED_READERS: Record<
  SkillRootScope,
  Record<(typeof SUBSET_TOOLS)[number], string[]>
> = {
  project: {
    claude: ['.claude/skills'],
    codex: ['.agents/skills'],
    cursor: ['.agents/skills', '.cursor/skills', '.claude/skills', '.codex/skills'],
    copilot: ['.github/skills', '.claude/skills', '.agents/skills'],
    opencode: ['.opencode/skills', '.claude/skills', '.agents/skills'],
    pi: ['.pi/skills', '.agents/skills'],
  },
  user: {
    claude: ['.claude/skills'],
    codex: ['.agents/skills'],
    cursor: ['.agents/skills', '.cursor/skills', '.claude/skills', '.codex/skills'],
    copilot: ['.copilot/skills', '.agents/skills'],
    opencode: ['.config/opencode/skills', '.claude/skills', '.agents/skills'],
    pi: ['.pi/agent/skills', '.agents/skills'],
  },
};

function subsets<T>(items: readonly T[]): T[][] {
  return Array.from({ length: 2 ** items.length - 1 }, (_, mask) =>
    items.filter((_, index) => ((mask + 1) >> index) & 1),
  );
}

function readsDocumented(scope: SkillRootScope, tool: EditorId, root: string): boolean {
  const readers: Partial<Record<EditorId, string[]>> = DOCUMENTED_READERS[scope];
  return readers[tool]?.includes(root) === true;
}

function duplicatesFor(scope: SkillRootScope, tools: readonly EditorId[]): EditorId[] {
  const chosen = pickCloudSkillRoots(tools, scope).map((pick) => pick.root);
  return tools.filter(
    (tool) => chosen.filter((root) => readsDocumented(scope, tool, root)).length > 1,
  );
}

describe('Cloud skill roots', () => {
  test('new installs use each tool’s documented skill root', () => {
    expect(CLOUD_SKILL_ROOTS.project).toEqual({
      claude: '.claude/skills',
      'claude-desktop': null,
      cursor: '.cursor/skills',
      codex: '.agents/skills',
      copilot: '.github/skills',
      opencode: '.opencode/skills',
      openclaw: null,
      pi: '.pi/skills',
      antigravity: null,
      'lm-studio': null,
      hermes: null,
    });
    expect(CLOUD_SKILL_ROOTS.user).toEqual({
      claude: '.claude/skills',
      'claude-desktop': null,
      cursor: '.cursor/skills',
      codex: '.agents/skills',
      copilot: '.copilot/skills',
      opencode: '.config/opencode/skills',
      openclaw: '.agents/skills',
      pi: '.pi/agent/skills',
      antigravity: '.gemini/config/skills',
      'lm-studio': null,
      hermes: null,
    });
  });

  test('each tool reads exactly its documented roots', () => {
    for (const scope of ['project', 'user'] as const) {
      for (const tool of SUBSET_TOOLS) {
        expect(
          skillRootsReadBy(tool, scope).slice(0, DOCUMENTED_READERS[scope][tool].length),
        ).toEqual(DOCUMENTED_READERS[scope][tool]);
      }
    }
    expect(skillRootsReadBy('codex', 'project')).toEqual(['.agents/skills']);
    expect(skillRootsReadBy('codex', 'user')).toEqual(['.agents/skills']);
    expect(skillRootsReadBy('opencode', 'user')).not.toContain('.opencode/skills');
    expect(skillRootsReadBy('antigravity', 'user')).toEqual(['.gemini/config/skills']);
    expect(skillRootsReadBy('openclaw', 'user')).toEqual(['.agents/skills', '.openclaw/skills']);
    expect(skillRootsReadBy('hermes', 'user')).toEqual([]);
    expect(skillRootsReadBy('lm-studio', 'project')).toEqual([]);
  });

  test.each(['project', 'user'] as const)(
    'every subset of tools reads at least one %s root, and each root is needed by the tool it was added for',
    (scope) => {
      for (const tools of subsets(SUBSET_TOOLS)) {
        const picks = pickCloudSkillRoots(tools, scope);
        const chosen = picks.map((pick) => pick.root);
        for (const tool of tools) {
          expect(
            chosen.some((root) => readsDocumented(scope, tool, root)),
            `${tools.join('+')}: ${tool}`,
          ).toBe(true);
        }
        for (const pick of picks) {
          expect(tools).toContain(pick.editor);
          expect(pick.root).toBe(CLOUD_SKILL_ROOTS[scope][pick.editor]);
          expect(
            chosen.filter((root) => readsDocumented(scope, pick.editor, root)),
            `${tools.join('+')}: ${pick.root}`,
          ).toEqual([pick.root]);
        }
      }
    },
  );

  test('a tool reads two copies only when Claude and Codex are both present', () => {
    const report = (scope: SkillRootScope) =>
      subsets(SUBSET_TOOLS)
        .map((tools) => ({ tools: tools.join('+'), duplicated: duplicatesFor(scope, tools) }))
        .filter((row) => row.duplicated.length > 0);
    const expected = (scope: SkillRootScope) =>
      subsets(SUBSET_TOOLS)
        .filter((tools) => tools.includes('claude') && tools.includes('codex'))
        .map((tools) => ({
          tools: tools.join('+'),
          duplicated: tools.filter((tool) =>
            scope === 'project'
              ? tool === 'cursor' || tool === 'copilot' || tool === 'opencode'
              : tool === 'cursor' || tool === 'opencode',
          ),
        }))
        .filter((row) => row.duplicated.length > 0);
    expect(report('project')).toEqual(expected('project'));
    expect(report('user')).toEqual(expected('user'));
    expect(report('project')).toHaveLength(14);
  });

  test('a copy that already sits where a tool reads it means no new root for that tool', () => {
    expect(pickCloudSkillRoots(['codex'], 'project', ['.agents/skills'])).toEqual([]);
    expect(pickCloudSkillRoots(['cursor', 'codex'], 'project', ['.claude/skills'])).toEqual([
      { editor: 'codex', root: '.agents/skills' },
    ]);
    expect(pickCloudSkillRoots(['antigravity'], 'user', ['.gemini/config/skills'])).toEqual([]);
  });

  test('tools with no Cloud root get nothing', () => {
    expect(pickCloudSkillRoots(['hermes', 'lm-studio', 'claude-desktop'], 'user')).toEqual([]);
    expect(pickCloudSkillRoots(['antigravity', 'openclaw', 'hermes'], 'project')).toEqual([]);
    expect(pickCloudSkillRoots(['openclaw', 'antigravity'], 'user')).toEqual(
      expect.arrayContaining([
        { editor: 'openclaw', root: '.agents/skills' },
        { editor: 'antigravity', root: '.gemini/config/skills' },
      ]),
    );
    expect(pickCloudSkillRoots(['openclaw', 'antigravity'], 'user')).toHaveLength(2);
  });
});
