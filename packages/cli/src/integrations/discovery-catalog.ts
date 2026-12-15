import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  currentDesktopProduct,
  type DesktopProduct,
  type IndexedBrain,
  withSyncedFolders,
} from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  FOLDER_BINDING_BRAIN_KEYS,
  folderBindingsRegistryPath,
} from '@inkeep/openknowledge-core/server';
import { readStoredBrainRecord } from '@inkeep/openknowledge-core/stored-brain-keys';

export type DiscoveryCatalog =
  | {
      readonly kind: 'complete';
      readonly account: string;
      readonly projects: readonly IndexedBrain[];
    }
  | { readonly kind: 'incomplete'; readonly account: string }
  | { readonly kind: 'signed-out' };

export interface SyncedFolder {
  readonly folder: string;
  readonly projectId: string;
}

const BRAIN_INDEX_FILE = 'brain-index.json';

const EARLIER_PROJECT_INDEX_FILE = 'project-index.json';

export function brainIndexFiles(
  home: string,
  product: DesktopProduct = currentDesktopProduct(),
): {
  readonly path: string;
  readonly earlierPath: string;
} {
  const dataDir = backgroundHostPaths(product, home).dataDir;
  return {
    path: join(dataDir, BRAIN_INDEX_FILE),
    earlierPath: join(dataDir, EARLIER_PROJECT_INDEX_FILE),
  };
}

function modifiedAt(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs;
}

export function brainIndexPath(
  home: string,
  product: DesktopProduct = currentDesktopProduct(),
): string {
  const { path, earlierPath } = brainIndexFiles(home, product);
  const saved = modifiedAt(path);
  if (saved === undefined) return earlierPath;
  const earlier = modifiedAt(earlierPath);
  return earlier !== undefined && earlier > saved ? earlierPath : path;
}

export function cachedDiscoveryCatalog(
  home: string,
  product: DesktopProduct = currentDesktopProduct(),
): DiscoveryCatalog {
  let parsed: { catalogAccount?: unknown } | null;
  try {
    parsed = JSON.parse(readFileSync(brainIndexPath(home, product), 'utf8')) as typeof parsed;
  } catch {
    return { kind: 'signed-out' };
  }
  const account = parsed?.catalogAccount;
  const brains = indexedBrains(parsed);
  return typeof account === 'string' && brains !== undefined
    ? { kind: 'complete', account, projects: brains }
    : { kind: 'signed-out' };
}

export function readBrainIndex(
  home: string,
  product: DesktopProduct = currentDesktopProduct(),
): IndexedBrain[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(brainIndexPath(home, product), 'utf8'));
  } catch {
    return undefined;
  }
  return indexedBrains(parsed);
}

function indexedBrains(parsed: unknown): IndexedBrain[] | undefined {
  const index = parsed as { brains?: unknown; projects?: unknown } | null;
  const listed = index?.brains ?? index?.projects;
  if (!Array.isArray(listed)) return undefined;
  return listed.flatMap(
    (
      entry: {
        id?: unknown;
        name?: unknown;
        qualifiedName?: unknown;
        description?: unknown;
      } | null,
    ) =>
      typeof entry?.name === 'string'
        ? [
            {
              ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
              name: entry.name,
              ...(typeof entry.qualifiedName === 'string'
                ? { qualifiedName: entry.qualifiedName }
                : {}),
              ...(typeof entry.description === 'string' && entry.description !== ''
                ? { description: entry.description }
                : {}),
            },
          ]
        : [],
  );
}

export function readSyncedFolders(
  home: string,
  product: DesktopProduct = currentDesktopProduct(),
): SyncedFolder[] {
  const path = folderBindingsRegistryPath(backgroundHostPaths(product, home).dataDir);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  const bindings = (parsed as { bindings?: unknown } | null)?.bindings;
  if (!Array.isArray(bindings)) return [];
  return bindings.flatMap((raw: unknown) => {
    const entry = readStoredBrainRecord(raw, FOLDER_BINDING_BRAIN_KEYS);
    const url = entry?.projectUrl;
    return typeof entry?.folder === 'string' && typeof url === 'string'
      ? [{ folder: entry.folder, projectId: url.split('/').filter(Boolean).at(-1) ?? url }]
      : [];
  });
}

export function cloudCliOnPath(
  path: string | undefined,
  product: DesktopProduct = currentDesktopProduct(),
): boolean {
  return (path ?? '')
    .split(delimiter)
    .filter((dir) => isAbsolute(dir))
    .some((dir) => {
      try {
        accessSync(join(dir, product.cliCommandName), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

export function syncedFoldersInstructions(
  home: string,
  cli: boolean,
  product: DesktopProduct = currentDesktopProduct(),
): string | undefined {
  if (cachedDiscoveryCatalog(home, product).kind === 'signed-out') return undefined;
  const text = withSyncedFolders(
    '',
    readSyncedFolders(home, product).map(({ folder }) => ({ path: folder })),
    MCP_INSTRUCTIONS_MAX_CHARS,
    cli
      ? `use the ${product.cliCommandName} command first, since it can pipe output through shell commands, or these tools when that command cannot reach the brain,`
      : 'use these OpenKnowledge tools first',
  ).trim();
  return text.length > 0 ? text : undefined;
}

const MCP_INSTRUCTIONS_MAX_CHARS = 2000;
