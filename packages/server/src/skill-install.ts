import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  EDITOR_PROJECT_SKILL_ROOT,
  type EditorId,
  PROJECT_SKILL_EDITOR_IDS,
  skillRootActivationPath,
  USER_SKILL_HOSTS,
} from '@inkeep/openknowledge-core';
import { readKnownSkillPlacementRoots } from './skill-placements-store.ts';

export interface DetectedSkillHost {
  readonly hostDir: string;
  readonly skillsRoot: string;
  readonly editorId: EditorId;
}

export function detectUserSkillHosts(home: string): DetectedSkillHost[] {
  return USER_SKILL_HOSTS.filter((host) => existsSync(join(home, host.hostDir)));
}

export interface ResolvedSkillHost {
  readonly editor: string;
  readonly skillsRoot: string;
  readonly custom: boolean;
}

export function resolveBuiltinSkillHosts(home: string): ResolvedSkillHost[] {
  const staticHosts: ResolvedSkillHost[] = detectUserSkillHosts(home).map((host) => ({
    editor: host.editorId,
    skillsRoot: host.skillsRoot,
    custom: false,
  }));
  const seen = new Set(staticHosts.map((host) => host.skillsRoot));
  const customHosts: ResolvedSkillHost[] = readKnownSkillPlacementRoots(home)
    .filter((root) => !seen.has(root) && existsSync(join(home, root)))
    .map((root) => ({ editor: root, skillsRoot: root, custom: true }));
  return [...staticHosts, ...customHosts];
}

export function detectBrainSkillEditors(brainDir: string): EditorId[] {
  return PROJECT_SKILL_EDITOR_IDS.filter((editorId) => {
    const root = EDITOR_PROJECT_SKILL_ROOT[editorId];
    return root !== null && existsSync(join(brainDir, skillRootActivationPath(root)));
  });
}
