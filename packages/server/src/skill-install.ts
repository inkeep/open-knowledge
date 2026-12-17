import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  EDITOR_PROJECT_SKILL_ROOT,
  type EditorId,
  PROJECT_SKILL_EDITOR_IDS,
  skillRootActivationPath,
} from '@inkeep/openknowledge-core';

export function detectBrainSkillEditors(brainDir: string): EditorId[] {
  return PROJECT_SKILL_EDITOR_IDS.filter((editorId) => {
    const root = EDITOR_PROJECT_SKILL_ROOT[editorId];
    return root !== null && existsSync(join(brainDir, skillRootActivationPath(root)));
  });
}
