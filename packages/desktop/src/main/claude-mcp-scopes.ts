import {
  classifyExistingMcpEntry,
  EDITOR_TARGETS,
  isEntryUpToDate,
  isOwnManagedEntry,
} from '@inkeep/openknowledge';

export interface ClaudeMcpScopes {
  readonly projectWired: boolean;
  readonly projectOwn: boolean;
  readonly serverName: string;
}

const NO_PROJECT_SCOPE = {
  projectWired: false,
  projectOwn: false,
} as const;

export function classifyClaudeMcpScopes(brainRoot: string | undefined): ClaudeMcpScopes {
  const target = EDITOR_TARGETS.claude;
  const serverName = target.serverName('');

  const brainPath = brainRoot === undefined ? undefined : target.projectConfigPath?.(brainRoot);
  if (brainRoot === undefined || brainPath === undefined) {
    return { ...NO_PROJECT_SCOPE, serverName };
  }

  const brain = classifyExistingMcpEntry(target, brainRoot, undefined, brainPath);
  return {
    projectWired:
      brain.kind === 'present' && (isEntryUpToDate(brain.entry) || isOwnManagedEntry(brain.entry)),
    projectOwn: brain.kind === 'present' && isOwnManagedEntry(brain.entry),
    serverName,
  };
}
