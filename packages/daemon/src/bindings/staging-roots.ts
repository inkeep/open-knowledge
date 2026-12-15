import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, type Dirent, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  cloudBrainStorageKey,
  currentCloudBrainUrl,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  tracedMkdirSync,
  tracedRenameSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from '@inkeep/openknowledge-server';

export const STAGING_ROOTS_DIR = 'cloud-staging';
const STAGED_FILES_DIR = 'files';
const MANIFEST_NAME = 'staging.json';
const MANIFEST_VERSION = 1;
const KEY_HEX_LENGTH = 16;
const OWNER_ONLY_DIR_MODE = 0o700;

export interface StagingRoot {
  readonly projectUrl: string;
  readonly account: string;
  readonly root: string;
  readonly folder: string;
}

export interface StagingRoots {
  locate(brainUrl: string, principalId: string): StagingRoot;
  record(root: StagingRoot): void;
  recorded(root: StagingRoot): boolean;
  forget(root: StagingRoot): void;
  list(): readonly StagingRoot[];
}

interface StagingManifest {
  readonly version: typeof MANIFEST_VERSION;
  readonly projectUrl: string;
  readonly account: string;
}

function stagingKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, KEY_HEX_LENGTH);
}

function placeOf(base: string, brainUrl: string, account: string): StagingRoot {
  const root = join(base, account, stagingKey(cloudBrainStorageKey(brainUrl)));
  return {
    projectUrl: currentCloudBrainUrl(brainUrl),
    account,
    root,
    folder: join(root, STAGED_FILES_DIR),
  };
}

export function stagingAccountOf(brainUrl: string, principalId: string): string {
  return stagingKey(`${new URL(brainUrl).origin}\n${principalId}`);
}

export function stagingRootFor(base: string, brainUrl: string, principalId: string): StagingRoot {
  return placeOf(base, brainUrl, stagingAccountOf(brainUrl, principalId));
}

function manifestText(root: StagingRoot): string {
  const manifest: StagingManifest = {
    version: MANIFEST_VERSION,
    projectUrl: cloudBrainStorageKey(root.projectUrl),
    account: root.account,
  };
  return JSON.stringify(manifest);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseManifest(text: string | null): StagingManifest | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { version, projectUrl: brainUrl, account } = value as Record<string, unknown>;
  if (version !== MANIFEST_VERSION || typeof brainUrl !== 'string') return null;
  if (typeof account !== 'string') return null;
  return { version, projectUrl: brainUrl, account };
}

function directories(path: string): readonly Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export function createStagingRoots(base: string): StagingRoots {
  return {
    locate: (brainUrl, principalId) => stagingRootFor(base, brainUrl, principalId),
    record(root) {
      tracedMkdirSync(root.folder, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
      const account = dirname(root.root);
      for (const folder of [dirname(account), account, root.root, root.folder])
        chmodSync(folder, OWNER_ONLY_DIR_MODE);
      const manifest = join(root.root, MANIFEST_NAME);
      const text = manifestText(root);
      if (readText(manifest) === text) return;
      const temp = `${manifest}.${randomUUID()}.tmp`;
      tracedWriteFileSync(temp, text);
      tracedRenameSync(temp, manifest);
    },
    recorded: (root) => existsSync(join(root.root, MANIFEST_NAME)),
    forget(root) {
      try {
        tracedUnlinkSync(join(root.root, MANIFEST_NAME));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
    list() {
      const found: StagingRoot[] = [];
      for (const account of directories(base)) {
        for (const brain of directories(join(base, account.name))) {
          const manifest = parseManifest(
            readText(join(base, account.name, brain.name, MANIFEST_NAME)),
          );
          if (manifest === null) continue;
          const root = placeOf(base, manifest.projectUrl, manifest.account);
          if (root.root === join(base, account.name, brain.name)) found.push(root);
        }
      }
      return found;
    },
  };
}
