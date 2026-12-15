import {
  EDITOR_TARGETS,
  type EditorId,
  entryRunsOwnManagedServer,
  openCodeEntryRunsOwnManagedServer,
} from './editors.ts';
import { retiredMcpServerNames } from './mcp-config-key-move.ts';
import { classifyExistingMcpEntry } from './mcp-entry-classification.ts';

export interface OwnManagedMcpEntryHit {
  editorId: EditorId;
  scope: 'project' | 'user';
  configPath: string;
}

export function ownServerMatcherFor(editorId: EditorId): (entry: unknown) => boolean {
  if (editorId === 'opencode') return openCodeEntryRunsOwnManagedServer;
  return entryRunsOwnManagedServer;
}

export function probeOwnManagedEditorMcpEntry(
  editorId: EditorId,
  cwd: string,
  home?: string,
): OwnManagedMcpEntryHit | null {
  const target = EDITOR_TARGETS[editorId];
  const runsOwnServer = ownServerMatcherFor(editorId);
  const surfaces: Array<{ scope: 'project' | 'user'; configPath: string }> = [];
  const brainPath = target.projectConfigPath?.(cwd);
  if (brainPath !== undefined) surfaces.push({ scope: 'project', configPath: brainPath });
  try {
    surfaces.push({ scope: 'user', configPath: target.configPath(cwd, home) });
  } catch {}
  const names = [
    target.serverName(cwd),
    ...(process.platform === 'win32' ? [] : retiredMcpServerNames()),
  ];
  for (const surface of surfaces) {
    for (const name of names) {
      const found = classifyExistingMcpEntry(target, cwd, home, surface.configPath, name);
      if (found.kind === 'present' && runsOwnServer(found.entry)) {
        return { editorId, scope: surface.scope, configPath: surface.configPath };
      }
    }
  }
  return null;
}
