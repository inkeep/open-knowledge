export function shownFolderPath(folder: string, homeDirectory: string | null): string {
  if (homeDirectory === null) return folder;
  if (folder === homeDirectory) return '~';
  return folder.startsWith(`${homeDirectory}/`) ? `~${folder.slice(homeDirectory.length)}` : folder;
}

export function folderName(folder: string, platform: string): string {
  const segments = folder.split(platform === 'win32' ? /[\\/]/ : '/');
  return segments.findLast((segment) => segment !== '') ?? folder;
}
