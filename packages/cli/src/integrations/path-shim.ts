import {
  existsSync as fsExistsSync,
  lstatSync as fsLstatSync,
  readFileSync as fsReadFileSync,
  readlinkSync as fsReadlinkSync,
} from 'node:fs';
import {
  pathShimBlockLabel,
  pathShimFishConfFileName,
  pathShimMarkerPath,
  resolveDesktopProductName,
  retiredPathShimBlockLabels,
  retiredPathShimFishConfFileNames,
} from '@inkeep/openknowledge-core/brain-discovery';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blockRe(labels: readonly string[], flags: string): RegExp {
  return new RegExp(
    `^# >>> (${labels.map(escapeRegExp).join('|')}) >>>\\n[\\s\\S]*?^# <<< \\1 <<<\\n?`,
    flags,
  );
}

export const PATH_SHIM_BEGIN = `# >>> ${pathShimBlockLabel('stable')} >>>`;
export const PATH_SHIM_END = `# <<< ${pathShimBlockLabel('stable')} <<<`;
export const PATH_SHIM_BLOCK_RE = blockRe([pathShimBlockLabel('stable')], 'm');

export interface PathDiscovery {
  capturedAt: string;
  pathEntries: string[];
  shellUsed: string;
  okBinAlreadyOnPath: boolean;
}

export interface PathInstallConsent {
  status: 'granted' | 'declined';
  at: string;
}

export interface PathInstallMarker {
  version: 1;
  installedAt: string;
  bundleVersion: string;
  bundleWrapperPath: string;
  binDir: string;
  envShimPath: string;
  rcFiles: string[];
  rcOptOuts: string[];
  rcPending?: string[];
  rcFailuresReported?: string[];
  pathDiscovery: PathDiscovery | null;
  extraSymlinks: Array<{
    path: string;
    target: string;
    createdAt: string;
    kind: 'created' | 'refreshed-our-own';
  }>;
  consent?: PathInstallConsent;
}

export function pathInstallMarkerPath(
  home: string,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  return pathShimMarkerPath(resolveDesktopProductName(), home, platform, env.XDG_CONFIG_HOME);
}

export function pathShimFishConfNames(): readonly string[] {
  const name = resolveDesktopProductName();
  return [pathShimFishConfFileName(name), ...retiredPathShimFishConfFileNames(name)];
}

function channelPathShimBlockRe(): RegExp {
  const name = resolveDesktopProductName();
  return blockRe([pathShimBlockLabel(name), ...retiredPathShimBlockLabels(name)], 'gm');
}

export interface PathShimFsOps {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  lstatSync(path: string): { isSymbolicLink(): boolean };
  readlinkSync(path: string): string;
}

const defaultFsOps: PathShimFsOps = {
  existsSync: (path) => fsExistsSync(path),
  readFileSync: (path, encoding) => fsReadFileSync(path, encoding),
  lstatSync: (path) => fsLstatSync(path),
  readlinkSync: (path) => fsReadlinkSync(path),
};

export function readPathInstallMarker(
  home: string,
  fs: PathShimFsOps = defaultFsOps,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): PathInstallMarker | null {
  const channel = resolveDesktopProductName();
  const current = pathInstallMarkerPath(home, platform, env);
  const legacy = pathShimMarkerPath(channel, home);
  const path = fs.existsSync(current)
    ? current
    : channel === 'stable' && platform === 'linux' && fs.existsSync(legacy)
      ? legacy
      : null;
  if (path === null) return null;
  return readPathInstallMarkerAt(path, fs);
}

function readPathInstallMarkerAt(path: string, fs: PathShimFsOps): PathInstallMarker | null {
  if (!fs.existsSync(path)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path, 'utf8')) as PathInstallMarker;
    return parsed?.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function stripManagedPathBlock(text: string): {
  text: string;
  changed: boolean;
  emptyAfter: boolean;
} {
  const next = text.replace(channelPathShimBlockRe(), '');
  return { text: next, changed: next !== text, emptyAfter: next.trim() === '' };
}

export function extraSymlinkStillOurs(
  path: string,
  target: string,
  fs: PathShimFsOps = defaultFsOps,
): boolean {
  try {
    if (!fs.lstatSync(path).isSymbolicLink()) return false;
    return fs.readlinkSync(path) === target;
  } catch {
    return false;
  }
}
