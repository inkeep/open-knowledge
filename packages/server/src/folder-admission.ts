import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir as nodeHomedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { openKnowledgeUserHomeDisplayPath } from '@inkeep/openknowledge-core';
import {
  internalHomeId,
  PROTECTED_DESKTOP_PRODUCTS,
} from '@inkeep/openknowledge-core/constants/product';
import type {
  CloudFolderUnsafeLocation,
  OkFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { resolveGitDirDetailed } from '@inkeep/openknowledge-core/shadow-repo-layout';
import { isProjectRoot } from './fs/find-brain-root.ts';
import {
  canonicalizeForCompare,
  isFilesystemRoot,
  isHomeDir,
  isVolumeRoot,
} from './home-brain-root.ts';
import { getLogger } from './logger.ts';

export type SensitivePathWarning =
  | { readonly kind: 'home-documents' }
  | { readonly kind: 'home-desktop' }
  | { readonly kind: 'home-downloads' }
  | { readonly kind: 'volumes-mount' };

export interface FolderPickValidation {
  readonly warnings: readonly SensitivePathWarning[];
  readonly blocked: boolean;
}

export interface ValidateFolderPickOptions {
  homeDir?: string;
}

export function validateFolderPick(
  absPath: string,
  opts: ValidateFolderPickOptions = {},
): FolderPickValidation {
  const home = opts.homeDir ?? nodeHomedir();
  const warnings: SensitivePathWarning[] = [];

  const resolved = resolve(absPath);

  if (resolved === join(home, 'Documents')) {
    warnings.push({ kind: 'home-documents' });
  }

  if (resolved === join(home, 'Desktop')) {
    warnings.push({ kind: 'home-desktop' });
  }

  if (resolved === join(home, 'Downloads')) {
    warnings.push({ kind: 'home-downloads' });
  }

  if (resolved.startsWith('/Volumes/')) {
    warnings.push({ kind: 'volumes-mount' });
  }

  return { warnings, blocked: false };
}

export type RejectionReason = 'symlink-escape' | 'unreadable' | CloudFolderUnsafeLocation;

const POSIX_SYSTEM_DIRECTORIES: ReadonlySet<string> = new Set([
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/proc',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/usr/bin',
  '/usr/lib',
  '/usr/lib32',
  '/usr/lib64',
  '/usr/libx32',
  '/usr/sbin',
  '/var',
  '/private',
  '/private/etc',
  '/private/var',
  '/System',
  '/Library',
  '/Applications',
  '/Volumes',
]);

const WINDOWS_SYSTEM_DIRECTORY_ENV_KEYS = [
  'SystemRoot',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
] as const;

export function isSystemDirectory(
  dir: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const canonical = (p: string) => (platform === process.platform ? canonicalizeForCompare(p) : p);
  if (platform === 'win32') {
    const key = (p: string) => canonical(win32.resolve(p)).toLowerCase();
    const targets = new Set([win32.resolve(dir).toLowerCase(), key(dir)]);
    const candidates = [
      win32.dirname(canonical(win32.resolve(home))),
      ...WINDOWS_SYSTEM_DIRECTORY_ENV_KEYS.flatMap((name) => {
        const value = env[name];
        return value === undefined || value.length === 0 ? [] : [value];
      }),
    ];
    return candidates.some((candidate) => targets.has(key(candidate)));
  }
  const resolved = posix.resolve(dir);
  const homeParent = posix.dirname(canonicalizeForCompare(posix.resolve(home)));
  return [resolved, canonical(resolved)].some(
    (target) => POSIX_SYSTEM_DIRECTORIES.has(target) || target === homeParent,
  );
}

export const REJECTION_REASON_COPY = {
  'symlink-escape': 'Symlink resolves outside its parent directory.',
  unreadable: 'Folder is unreadable or does not exist.',
  get 'home-directory'() {
    return `This is your home directory, not a brain. ${openKnowledgeUserHomeDisplayPath()} is OpenKnowledge's own user-global folder (settings, skills), and opening a brain here would write project config into your editors' global folders. Make a folder for your notes and open that instead.`;
  },
  'filesystem-root':
    'This is the top of a drive, not a brain folder. Setting up OpenKnowledge here would scan every file on the drive. Make a folder for your notes and open that instead.',
  'system-directory':
    'This is a system folder, not a brain folder. Make a folder for your notes and open that instead.',
  'volume-root':
    'This is the top of a disk, disk image or network share, not a brain folder. Setting up OpenKnowledge here would scan everything on it. Choose or make a folder inside it instead.',
  'app-bundle':
    'This is an app, or a folder inside one, not a brain folder. Make a folder for your notes and open that instead.',
  trash: 'This folder is in the Trash. Put it back where it belongs, then choose it again.',
  get 'settings-folder'() {
    return `This folder holds settings or keys for your computer or its apps, such as ~/.ssh, ~/.config, ~/Library or OpenKnowledge's own ${openKnowledgeUserHomeDisplayPath()}, not notes. Make a folder for your notes and open that instead.`;
  },
} as const satisfies Record<RejectionReason, string>;

export interface FolderLocationProbes {
  readonly homeDir?: string;
  readonly isFilesystemRoot?: (dir: string) => boolean;
  readonly isVolumeRoot?: (dir: string) => boolean;
  readonly platform?: NodeJS.Platform;
}

const MACOS_APP_BUNDLE_NAME = /^.+\.app$/i;

function isInsideAppBundle(dir: string, platform: NodeJS.Platform): boolean {
  return (
    platform === 'darwin' && dir.split(posix.sep).some((name) => MACOS_APP_BUNDLE_NAME.test(name))
  );
}

const TRASH_FOLDER_NAMES: ReadonlySet<string> = new Set(['.trash', '.trashes', '$recycle.bin']);

const LINUX_VOLUME_TRASH_NAME = /^\.trash-\d+$/;

const LINUX_HOME_TRASH = ['.local', 'share', 'trash'] as const;

function isInsideTrash(dir: string, home: string): boolean {
  const names = dir.split(/[\\/]+/).map((name) => name.toLowerCase());
  if (names.some((name) => TRASH_FOLDER_NAMES.has(name) || LINUX_VOLUME_TRASH_NAME.test(name)))
    return true;
  const homeNames = resolve(home)
    .split(/[\\/]+/)
    .map((name) => name.toLowerCase());
  const trash = [...homeNames, ...LINUX_HOME_TRASH];
  return trash.every((name, index) => names[index] === name);
}

const PRODUCT_HOME_DIR_NAMES = PROTECTED_DESKTOP_PRODUCTS.flatMap(
  ({ userHomeDirName, retiredUserHomeDirNames }) => [userHomeDirName, ...retiredUserHomeDirNames],
);

const SETTINGS_FOLDER_NAMES = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.docker',
  '.config',
  ...PRODUCT_HOME_DIR_NAMES,
];

const MACOS_LIBRARY = 'Library';

const LIBRARY_FOLDERS_FOR_FILES = ['Mobile Documents', 'CloudStorage'];

function isInsideSettingsFolder(dir: string, home: string, platform: NodeJS.Platform): boolean {
  const fold =
    platform === 'darwin' || platform === 'win32'
      ? (name: string) => name.toLowerCase()
      : (name: string) => name;
  const settings = new Set(
    [...SETTINGS_FOLDER_NAMES, ...(platform === 'darwin' ? [MACOS_LIBRARY] : [])].map(fold),
  );
  const forFiles = new Set(LIBRARY_FOLDERS_FOR_FILES.map(fold));
  if (dir.split(/[\\/]+/).some((name) => internalHomeId(fold(name)))) return true;
  const productRoots = PRODUCT_HOME_DIR_NAMES.map((name) =>
    canonicalizeForCompare(join(resolve(home), name)),
  );
  if (
    productRoots.some((root) => {
      const below = relative(root, dir);
      return !below.startsWith('..') && !isAbsolute(below);
    })
  )
    return true;
  const homes = new Set([resolve(home), canonicalizeForCompare(resolve(home))]);
  return [...homes].some((base) => {
    const below = platform === 'win32' ? win32.relative(base, dir) : relative(base, dir);
    if (below === '' || below.startsWith('..') || isAbsolute(below)) return false;
    const [first, second] = below.split(/[\\/]+/).map(fold);
    if (platform === 'win32' && first === 'appdata') return true;
    if (first === undefined || !settings.has(first)) return false;
    return !(first === fold(MACOS_LIBRARY) && second !== undefined && forFiles.has(second));
  });
}

function unsafeLocationAt(
  absolute: string,
  real: string,
  probes: FolderLocationProbes,
): CloudFolderUnsafeLocation | null {
  const home = probes.homeDir ?? nodeHomedir();
  const platform = probes.platform ?? process.platform;
  const isRoot = probes.isFilesystemRoot ?? ((dir: string) => isFilesystemRoot(dir));
  const isVolume = probes.isVolumeRoot ?? ((dir: string) => isVolumeRoot(dir));
  if (isHomeDir(real, home)) return 'home-directory';
  if (isRoot(real)) return 'filesystem-root';
  if (isInsideTrash(absolute, home) || isInsideTrash(real, home)) return 'trash';
  if (
    isInsideSettingsFolder(absolute, home, platform) ||
    isInsideSettingsFolder(real, home, platform)
  )
    return 'settings-folder';
  if (isSystemDirectory(absolute, home) || isSystemDirectory(real, home)) return 'system-directory';
  if (isVolume(real)) return 'volume-root';
  if (isInsideAppBundle(absolute, platform) || isInsideAppBundle(real, platform)) {
    return 'app-bundle';
  }
  return null;
}

export function unsafeFolderLocation(
  dir: string,
  probes: FolderLocationProbes = {},
): CloudFolderUnsafeLocation | null {
  const absolute = resolve(dir);
  return unsafeLocationAt(absolute, canonicalizeForCompare(absolute), probes);
}

export type DiscoverBrainResult =
  | {
      readonly kind: 'managed';
      readonly pickedPath: string;
      readonly projectDir: string;
      readonly ancestorPromoted: boolean;
    }
  | {
      readonly kind: 'managed-requires-confirmation';
      readonly pickedPath: string;
      readonly projectDir: string;
      readonly ancestorPromoted: true;
    }
  | {
      readonly kind: 'fresh';
      readonly pickedPath: string;
      readonly projectDir: string;
    }
  | { readonly kind: 'rejected'; readonly reason: RejectionReason };

export interface DiscoverBrainOptions extends FolderLocationProbes {
  dirSizeProbe: ((dir: string) => Promise<{ readonly exceedsCap: boolean }>) | null;
}

const ANCESTOR_WALK_DEPTH_LIMIT = 30;

export async function discoverBrain(
  pickedPath: string,
  opts: DiscoverBrainOptions,
): Promise<DiscoverBrainResult> {
  const home = opts.homeDir ?? nodeHomedir();
  const isRoot = opts.isFilesystemRoot ?? ((dir: string) => isFilesystemRoot(dir));
  const dirSizeProbe = opts.dirSizeProbe;
  const absPicked = resolve(pickedPath);

  let realPicked: string;
  let realParent: string;
  try {
    realPicked = realpathSync(absPicked);
    realParent = realpathSync(dirname(absPicked));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'ELOOP' || code === 'ENOENT') {
      return { kind: 'rejected', reason: 'unreadable' };
    }
    throw err;
  }

  if (!isDescendantOrEqual(realPicked, realParent)) {
    return { kind: 'rejected', reason: 'symlink-escape' };
  }

  const unsafe = unsafeLocationAt(absPicked, realPicked, opts);
  if (unsafe !== null) {
    return { kind: 'rejected', reason: unsafe };
  }

  if (isPickedPathLinkedWorktreeRoot(realPicked) && !isProjectRoot(realPicked)) {
    return {
      kind: 'fresh',
      pickedPath: realPicked,
      projectDir: realPicked,
    };
  }

  let cursor = realPicked;
  let depth = 0;
  while (depth < ANCESTOR_WALK_DEPTH_LIMIT) {
    if (
      cursor === '' ||
      isHomeDir(cursor, home) ||
      isRoot(cursor) ||
      isSystemDirectory(cursor, home)
    ) {
      break;
    }
    if (isProjectRoot(cursor)) {
      const ancestorPromoted = cursor !== realPicked;
      if (ancestorPromoted && dirSizeProbe !== null) {
        const { exceedsCap } = await dirSizeProbe(cursor);
        if (exceedsCap) {
          return {
            kind: 'managed-requires-confirmation',
            pickedPath: realPicked,
            projectDir: cursor,
            ancestorPromoted: true,
          };
        }
      }
      return {
        kind: 'managed',
        pickedPath: realPicked,
        projectDir: cursor,
        ancestorPromoted,
      };
    }
    const next = dirname(cursor);
    if (next === cursor) break;
    cursor = next;
    depth += 1;
  }

  return {
    kind: 'fresh',
    pickedPath: realPicked,
    projectDir: realPicked,
  };
}

function isDescendantOrEqual(child: string, parent: string): boolean {
  if (child === parent) return true;
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function isPickedPathLinkedWorktreeRoot(pickedPath: string): boolean {
  try {
    const resolved = resolveGitDirDetailed(pickedPath);
    return resolved.kind === 'linked' && resolved.projectSubPath === '';
  } catch {
    return false;
  }
}

export function folderState(path: string): OkFolderState {
  try {
    if (!existsSync(path)) return 'free';
    const st = statSync(path);
    if (!st.isDirectory()) {
      return 'exists-nonempty';
    }
    const entries = readdirSync(path);
    return entries.length === 0 ? 'exists-empty' : 'exists-nonempty';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      getLogger('folder-admission').warn(
        { code: code ?? 'unknown', path, err },
        'folderState swallowed a filesystem error',
      );
    }
    return 'free';
  }
}
