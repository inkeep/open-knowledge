import { parsePathId } from '@inkeep/openknowledge-core/agent-registry';
import { CLOUD_SKILL_ROOTS } from '@inkeep/openknowledge-core/constants/cloud-skill-roots';
import {
  editorProjectConfigPath,
  RESERVED_PROJECT_SKILL_NAME,
} from '@inkeep/openknowledge-core/constants/editors';
import { AGENTS_SKILLS_ROOT } from '@inkeep/openknowledge-core/constants/skills';
import { rendererDesktopProduct } from './channel-cli-copy';

export function connectionPathDisplay(pathId: string | undefined): string | null {
  if (pathId === undefined) return null;
  const location = parsePathId(pathId);
  if (location === null) return null;

  if (location.kind === 'central-skill-store')
    return `~/${AGENTS_SKILLS_ROOT}/${RESERVED_PROJECT_SKILL_NAME}/`;

  switch (location.kind) {
    case 'agent-cli-command':
      return null;
    case 'editor-project-config':
      return editorProjectConfigPath(location.editor, rendererDesktopProduct());
    case 'editor-project-skill-root': {
      const root = CLOUD_SKILL_ROOTS.project[location.editor];
      return root === null ? null : `${root}/${RESERVED_PROJECT_SKILL_NAME}/`;
    }
    case 'editor-user-skill-root': {
      const root = CLOUD_SKILL_ROOTS.user[location.editor];
      return root === null ? null : `~/${root}/${RESERVED_PROJECT_SKILL_NAME}/`;
    }
    case 'editor-user-config':
      return null;
  }
}

export function sharedPathDisplays(pathId: string | undefined, peers: readonly string[]): string[] {
  if (pathId === undefined || peers.length === 0) return [];
  const location = parsePathId(pathId);
  if (location === null || location.kind === 'central-skill-store') return [];
  return peers
    .map((peer) => connectionPathDisplay(`${location.kind}:${peer}`))
    .filter((path): path is string => path !== null);
}
