import { posix } from 'node:path';

const HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads'] as const;

export type ProtectedFolder =
  | { readonly kind: 'home-folder'; readonly name: (typeof HOME_FOLDERS)[number] }
  | { readonly kind: 'icloud-drive' }
  | { readonly kind: 'volume'; readonly name: string };

export interface FolderSystem {
  readonly platform: NodeJS.Platform;
  readonly userHome: string;
}

export function protectedFolderOf(folder: string, system: FolderSystem): ProtectedFolder | null {
  if (system.platform !== 'darwin') return null;
  const path = posix.resolve(folder);
  const home = posix.resolve(system.userHome);
  if (path.startsWith(`${home}/`)) {
    const [first, second] = path.slice(home.length + 1).split('/');
    const homeFolder = HOME_FOLDERS.find((name) => name === first);
    if (homeFolder !== undefined) return { kind: 'home-folder', name: homeFolder };
    if (first === 'Library' && second === 'Mobile Documents') return { kind: 'icloud-drive' };
  }
  const [, top, volume] = path.split('/');
  return top === 'Volumes' && volume !== undefined ? { kind: 'volume', name: volume } : null;
}

function placeName(folder: ProtectedFolder): string {
  switch (folder.kind) {
    case 'home-folder':
      return `your ${folder.name} folder`;
    case 'icloud-drive':
      return 'iCloud Drive';
    case 'volume':
      return `the ${folder.name} volume`;
  }
}

export function folderPermissionNotice(folder: ProtectedFolder): string {
  return `macOS may be asking for or blocking permission to use ${placeName(folder)}. That permission is set in System Settings > Privacy & Security > Files & Folders.`;
}

export function withFolderPermissionNotice(text: string, folder: ProtectedFolder | null): string {
  if (folder === null) return text;
  return `${text.endsWith('.') ? text : `${text}.`} ${folderPermissionNotice(folder)}`;
}
