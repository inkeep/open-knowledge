import { CLI_NAME } from './cli-name.ts';
import { DESKTOP_PRODUCTS, type DesktopProductName, ISOLATED_PROFILE } from './product.ts';
import { posixOpenKnowledgeManagedBinDir } from './user-home.ts';

function posixHome(home: string): string {
  return home.replace(/\/+/g, '/').replace(/\/+$/, '');
}

export function pathShimHomeDirName(channel: DesktopProductName): string {
  return DESKTOP_PRODUCTS[channel].userHomeDirName;
}

export function pathShimBinDir(channel: DesktopProductName, home: string): string {
  return posixOpenKnowledgeManagedBinDir(home, pathShimHomeDirName(channel));
}

export function pathShimMarkerPath(
  channel: DesktopProductName,
  home: string,
  platform = 'darwin',
  xdgConfigHome?: string,
): string {
  if (channel === 'stable') {
    if (platform === 'linux') {
      const configHome = xdgConfigHome?.startsWith('/')
        ? xdgConfigHome
        : `${posixHome(home)}/.config`;
      return `${posixHome(configHome)}/OpenKnowledge/path-install.json`;
    }
    return `${posixHome(home)}/Library/Application Support/OpenKnowledge/path-install.json`;
  }
  return `${posixHome(home)}/${pathShimHomeDirName(channel)}/path-install.json`;
}

const RETIRED_PATH_SHIM_PREFIXES = ['open-knowledge'] as const;

function blockLabel(prefix: string, channel: DesktopProductName): string {
  if (ISOLATED_PROFILE && channel === 'cloud')
    return `${prefix} internal-${ISOLATED_PROFILE.id} cli`;
  return channel === 'stable' ? `${prefix} cli` : `${prefix} ${channel} cli`;
}

function fishConfFileName(prefix: string, channel: DesktopProductName): string {
  if (ISOLATED_PROFILE && channel === 'cloud')
    return `${prefix}-internal-${ISOLATED_PROFILE.id}.fish`;
  return channel === 'stable' ? `${prefix}.fish` : `${prefix}-${channel}.fish`;
}

export function pathShimBlockLabel(channel: DesktopProductName): string {
  return blockLabel(CLI_NAME, channel);
}

export function retiredPathShimBlockLabels(channel: DesktopProductName): readonly string[] {
  if (channel === 'oss') return [];
  return RETIRED_PATH_SHIM_PREFIXES.map((prefix) => blockLabel(prefix, channel));
}

export function pathShimFishConfFileName(channel: DesktopProductName): string {
  return fishConfFileName(CLI_NAME, channel);
}

export function retiredPathShimFishConfFileNames(channel: DesktopProductName): readonly string[] {
  if (channel === 'oss') return [];
  return RETIRED_PATH_SHIM_PREFIXES.map((prefix) => fishConfFileName(prefix, channel));
}
