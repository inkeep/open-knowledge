import { dirname, join } from 'node:path';
import { sanitizeFolderName } from '@inkeep/openknowledge-core';
import type { CloudFolderSuggestion } from '@inkeep/openknowledge-core/desktop-bridge';

export interface FolderWorkspace {
  readonly origin: string;
  readonly workspaceId: string;
  readonly name: string;
}

export interface FolderDestinationDeps {
  readonly home: () => string;
  readonly workspace: (brainUrl: string) => Promise<FolderWorkspace>;
  readonly remembered: (workspace: FolderWorkspace) => string | undefined;
  readonly remember: (workspace: FolderWorkspace, parent: string | undefined) => void;
  readonly earlier: (brainUrl: string, principal: string) => string | undefined;
  readonly exists: (folder: string) => boolean;
}

export class FolderWorkspaceUnavailableError extends Error {
  constructor() {
    super('Workspace unavailable');
    this.name = 'FolderWorkspaceUnavailableError';
  }
}

export function safeFolderName(name: string): string {
  const cleaned = sanitizeFolderName(
    Array.from(name, (char) =>
      char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? '-' : char,
    ).join(''),
  );
  if (!cleaned) return 'Project';
  return /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(
    cleaned,
  )
    ? `_${cleaned}`
    : cleaned;
}

export function legacyFolderNameFromBrain(name: string): string {
  return (
    name
      .replace(/[/\\:]+/g, '-')
      .replace(/^\.+/, '')
      .trim() || 'Project'
  );
}

export function defaultWorkspaceFolder(
  deps: FolderDestinationDeps,
  workspace: FolderWorkspace,
): string {
  return join(deps.home(), 'OpenKnowledge', safeFolderName(workspace.name));
}

export function suggestWorkspaceFolder(
  deps: FolderDestinationDeps,
  workspace: FolderWorkspace,
  brainName: string,
): Extract<CloudFolderSuggestion, { ok: true }> {
  const remembered = deps.remembered(workspace);
  if (remembered !== undefined && deps.exists(remembered)) {
    return {
      ok: true,
      folder: join(remembered, safeFolderName(brainName)),
      source: 'remembered',
    };
  }
  return {
    ok: true,
    folder: join(defaultWorkspaceFolder(deps, workspace), safeFolderName(brainName)),
    source: 'default',
    ...(remembered === undefined ? {} : { unavailableLocation: remembered }),
  };
}

export function nearestExistingFolder(folder: string, exists: (path: string) => boolean): string {
  let current = folder;
  while (!exists(current) && dirname(current) !== current) current = dirname(current);
  return current;
}
