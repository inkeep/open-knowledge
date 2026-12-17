import { ALL_EDITOR_IDS, type EditorId } from './editors.ts';

export type SkillRootScope = 'project' | 'user';

export const CLOUD_SKILL_ROOTS = {
  project: {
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
  },
  user: {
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
  },
} as const satisfies Record<SkillRootScope, Record<EditorId, string | null>>;

export const CLOUD_USER_SKILL_HOST_DIR = {
  claude: '.claude',
  'claude-desktop': null,
  cursor: '.cursor',
  codex: '.codex',
  copilot: '.copilot',
  opencode: '.config/opencode',
  openclaw: '.openclaw',
  pi: '.pi',
  antigravity: '.gemini',
  'lm-studio': null,
  hermes: null,
} as const satisfies Record<EditorId, string | null>;

const DOCUMENTED_SKILL_ROOT_READERS: Record<
  SkillRootScope,
  Partial<Record<EditorId, readonly string[]>>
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
    antigravity: ['.gemini/config/skills'],
    openclaw: ['.agents/skills', '.openclaw/skills'],
  },
};

export function skillRootsReadBy(editor: EditorId, scope: SkillRootScope): readonly string[] {
  return DOCUMENTED_SKILL_ROOT_READERS[scope][editor] ?? [];
}

export function cloudSkillCopyOwners(
  editor: EditorId,
  scope: SkillRootScope,
  copyRoots: readonly string[],
): EditorId[] {
  const shared = skillRootsReadBy(editor, scope).filter((root) => copyRoots.includes(root));
  return ALL_EDITOR_IDS.filter((peer) => {
    const peerRoot = CLOUD_SKILL_ROOTS[scope][peer];
    return peer !== editor && peerRoot !== null && shared.includes(peerRoot);
  });
}

export interface CloudSkillRootPick {
  readonly editor: EditorId;
  readonly root: string;
}

export function pickCloudSkillRoots(
  editors: readonly EditorId[],
  scope: SkillRootScope,
  existingRoots: readonly string[] = [],
  folderOf: (root: string) => string = (root) => root,
): CloudSkillRootPick[] {
  const folders = (id: EditorId) => new Set(skillRootsReadBy(id, scope).map(folderOf));
  const ordered = ALL_EDITOR_IDS.filter(
    (id) => editors.includes(id) && CLOUD_SKILL_ROOTS[scope][id] !== null,
  ).sort((a, b) => folders(a).size - folders(b).size);
  const chosen = new Set(existingRoots.map(folderOf));
  const picks: CloudSkillRootPick[] = [];
  for (const editor of ordered) {
    const root = CLOUD_SKILL_ROOTS[scope][editor];
    if (root === null || [...folders(editor)].some((folder) => chosen.has(folder))) continue;
    chosen.add(folderOf(root));
    picks.push({ editor, root });
  }
  return picks;
}
