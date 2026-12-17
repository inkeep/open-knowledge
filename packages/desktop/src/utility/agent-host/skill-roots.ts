import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  ALL_EDITOR_IDS,
  CLOUD_SKILL_ROOTS,
  currentDesktopProduct,
  isCloudWrittenSkillMd,
  parseFrontmatterRecord,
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
  const { discoverySkillDirName } = currentDesktopProduct();
  return skillRootsReadBy(editor, 'user').some((root) => {
    try {
      const text = readFileSync(
        join(home, ...root.split('/'), discoverySkillDirName, 'SKILL.md'),
        'utf8',
      );
      if (parseFrontmatterRecord(text)?.name !== discoverySkillDirName) return false;
      return isCloudWrittenSkillMd(text, (value) =>
        createHash('sha256').update(value).digest('hex'),
      );
    } catch {
      return false;
    }
  });
}
