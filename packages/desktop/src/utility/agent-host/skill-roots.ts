import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  ALL_EDITOR_IDS,
  CLOUD_SKILL_ROOTS,
  isCloudWrittenSkillMd,
  RESERVED_PROJECT_SKILL_NAME,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';

function editorOf(agentId: string | undefined) {
  return ALL_EDITOR_IDS.find((candidate) => candidate === agentId);
}

export function projectSkillRoot(agentId: string | undefined): string {
  const editor = editorOf(agentId);
  return (editor && CLOUD_SKILL_ROOTS.project[editor]) ?? AGENTS_SKILLS_ROOT;
}

export function readsGlobalSkill(agentId: string | undefined, home: string): boolean {
  const editor = editorOf(agentId);
  if (editor === undefined) return false;
  return skillRootsReadBy(editor, 'user').some((root) => {
    try {
      const text = readFileSync(
        join(home, ...root.split('/'), RESERVED_PROJECT_SKILL_NAME, 'SKILL.md'),
        'utf8',
      );
      return isCloudWrittenSkillMd(text, (value) =>
        createHash('sha256').update(value).digest('hex'),
      );
    } catch {
      return false;
    }
  });
}
