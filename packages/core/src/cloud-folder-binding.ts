import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { FOLDER_BINDING_BRAIN_KEYS } from './background-host/folder-sync-binding.ts';
import { backgroundHostPaths } from './background-host/paths.ts';
import { currentCloudBrainUrl, parseCloudBrainUrl } from './cloud-brain-url.ts';
import {
  CHANNEL_PRODUCTS,
  currentDesktopProduct,
  type DesktopOwner,
  type DesktopProductName,
  desktopChannelLabel,
  internalHomeId,
  ownerProduct,
} from './constants/product.ts';
import { readStoredBrainKeys } from './stored-brain-keys.ts';

const registryEntrySchema = z.object({
  projectUrl: z.string().min(1),
  folder: z.string().refine(isAbsolute),
});

export function folderBindingsRegistryPath(dataDir: string): string {
  return join(dataDir, 'folder-bindings.json');
}

export interface CloudFolderBinding {
  readonly projectUrl: string;
  readonly projectId: string;
  readonly folder: string;
}

type RegistryEntry = z.infer<typeof registryEntrySchema>;

type RegistryRead =
  | { readonly kind: 'read'; readonly entries: readonly RegistryEntry[] }
  | {
      readonly kind: 'partial';
      readonly registryPath: string;
      readonly detail: string;
      readonly entries: readonly RegistryEntry[];
    }
  | { readonly kind: 'unreadable'; readonly registryPath: string; readonly detail: string };

export type CloudFolderBindingLookup =
  | { readonly kind: 'bound'; readonly binding: CloudFolderBinding }
  | { readonly kind: 'unbound' }
  | { readonly kind: 'unreadable'; readonly registryPath: string; readonly detail: string };

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function readRegistryEntries(stateRoot: string): RegistryRead {
  const registryPath = folderBindingsRegistryPath(join(stateRoot, 'background'));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(registryPath, 'utf-8'));
  } catch (error) {
    if (isMissing(error)) return { kind: 'read', entries: [] };
    return {
      kind: 'unreadable',
      registryPath,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return { kind: 'unreadable', registryPath, detail: 'not a JSON object' };
  const { bindings } = parsed as { bindings?: unknown };
  if (!Array.isArray(bindings))
    return { kind: 'unreadable', registryPath, detail: 'missing bindings' };
  const entries: RegistryEntry[] = [];
  for (const entry of bindings) {
    const result = registryEntrySchema.safeParse(
      readStoredBrainKeys(entry, FOLDER_BINDING_BRAIN_KEYS),
    );
    if (result.success) entries.push(result.data);
  }
  if (entries.length !== bindings.length)
    return { kind: 'partial', registryPath, detail: 'invalid folder binding', entries };
  return { kind: 'read', entries };
}

function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function contains(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function lookupCloudFolderBinding(
  startDir: string,
  stateRoot: string = backgroundHostPaths(currentDesktopProduct()).stateRoot,
): CloudFolderBindingLookup {
  const start = canonicalPath(startDir);
  if (start === undefined) return { kind: 'unbound' };
  const registry = readRegistryEntries(stateRoot);
  if (registry.kind === 'unreadable') return registry;
  let best: CloudFolderBinding | undefined;
  for (const entry of registry.entries) {
    const brainUrl = currentCloudBrainUrl(entry.projectUrl);
    const folder = entry.folder;
    const real = canonicalPath(folder);
    if (real === undefined || !contains(real, start)) continue;
    if (best !== undefined && real.length < best.folder.length) continue;
    const brainId = brainUrl.split('/').filter(Boolean).at(-1) ?? brainUrl;
    best = { projectUrl: brainUrl, projectId: brainId, folder: real };
  }
  return best === undefined ? { kind: 'unbound' } : { kind: 'bound', binding: best };
}

export interface OtherInstallSync {
  readonly channel: DesktopOwner;
  readonly productLabel: string;
  readonly folder: string;
  readonly projectUrl: string;
  readonly relation: 'same' | 'inside' | 'around';
}

export interface UnreadableOtherInstall {
  readonly productLabel: string;
  readonly registryPath: string;
  readonly detail: string;
}

function relationTo(checked: string, synced: string): OtherInstallSync['relation'] | undefined {
  if (checked === synced) return 'same';
  if (contains(synced, checked)) return 'inside';
  if (contains(checked, synced)) return 'around';
  return undefined;
}

export function otherInstallSyncing(
  folder: string,
  ownStateRoot: string,
  callerHome: string = homedir(),
  onUnreadable: (registry: UnreadableOtherInstall) => void = () => {},
  { failClosedOnUnreadable = false }: { readonly failClosedOnUnreadable?: boolean } = {},
): OtherInstallSync | undefined {
  let unresolved: UnreadableOtherInstall | undefined;
  const own = canonicalPath(ownStateRoot) ?? ownStateRoot;
  const checked = canonicalPath(folder) ?? folder;
  const owners: DesktopOwner[] = Object.keys(CHANNEL_PRODUCTS) as DesktopProductName[];
  try {
    for (const name of readdirSync(callerHome)) {
      const id = internalHomeId(name);
      if (id) owners.push(`internal-${id}`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  for (const channel of owners) {
    const product = ownerProduct(channel);
    const { stateRoot } = backgroundHostPaths(product, callerHome);
    if ((canonicalPath(stateRoot) ?? stateRoot) === own) continue;
    const productLabel = channel === 'stable' ? desktopChannelLabel(channel) : product.productName;
    const registry = readRegistryEntries(stateRoot);
    if (registry.kind !== 'read') {
      const problem = {
        productLabel,
        registryPath: registry.registryPath,
        detail: registry.detail,
      };
      unresolved ??= problem;
      onUnreadable(problem);
      if (registry.kind === 'unreadable') continue;
    }
    for (const entry of registry.entries) {
      const synced = canonicalPath(entry.folder) ?? entry.folder;
      const relation = relationTo(checked, synced);
      if (relation !== undefined)
        return {
          channel,
          productLabel,
          folder: synced,
          projectUrl: currentCloudBrainUrl(entry.projectUrl),
          relation,
        };
    }
  }
  if (failClosedOnUnreadable && unresolved)
    throw new Error(
      `Could not check which folders ${unresolved.productLabel} syncs. Check ${unresolved.registryPath} before using this folder.`,
    );
  return undefined;
}

export function findCloudFolderBinding(
  startDir: string,
  stateRoot?: string,
): CloudFolderBinding | undefined {
  const lookup = lookupCloudFolderBinding(startDir, stateRoot);
  return lookup.kind === 'bound' ? lookup.binding : undefined;
}

export type CloudBrainBoundFolders =
  | { readonly kind: 'read'; readonly folders: readonly string[] }
  | { readonly kind: 'unreadable'; readonly registryPath: string; readonly detail: string };

export function cloudBrainBoundFolders(
  brainUrl: string,
  stateRoot: string,
): CloudBrainBoundFolders {
  const brain = parseCloudBrainUrl(brainUrl);
  if (brain === null) return { kind: 'read', folders: [] };
  const registry = readRegistryEntries(stateRoot);
  if (registry.kind === 'unreadable') return registry;
  return {
    kind: 'read',
    folders: registry.entries.flatMap((entry) =>
      parseCloudBrainUrl(entry.projectUrl)?.projectUrl === brain.projectUrl ? [entry.folder] : [],
    ),
  };
}
