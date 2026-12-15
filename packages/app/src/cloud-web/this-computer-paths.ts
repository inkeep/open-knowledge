import { DEVICE_BRAIN_PATH_SEGMENT } from '@inkeep/openknowledge-core/utils/asset-href';

export const THIS_COMPUTER_SEGMENT = DEVICE_BRAIN_PATH_SEGMENT;

export const THIS_COMPUTER_HOME_PATH = `/${THIS_COMPUTER_SEGMENT}`;
export const LONE_FILE_PATH = '/lone_file';
export const CLOUD_BRAIN_SEGMENT = 'cloud_brain';
export const CLOUD_PAGE_PATH = '/cloud_page';

export function cloudBrainPath(brainId: string): string {
  return `/${CLOUD_BRAIN_SEGMENT}/${brainId}`;
}

export function cloudPageHref(server: string, path: string): string {
  return `${CLOUD_PAGE_PATH}?${new URLSearchParams({ server, path })}`;
}

export function localBrainPath(brainId: string): `/${string}` {
  return `/${THIS_COMPUTER_SEGMENT}/${brainId}`;
}

export function localBrainHref(brainId: string): string {
  return `${localBrainPath(brainId)}/`;
}

export function isLocalBrainPath(path: string): boolean {
  return path.startsWith(`/${THIS_COMPUTER_SEGMENT}/`);
}

export function pathOnThisComputer(path: string): boolean {
  const [segment, brainId] = path.split('/').filter(Boolean);
  return path === LONE_FILE_PATH || (segment === THIS_COMPUTER_SEGMENT && brainId !== undefined);
}
