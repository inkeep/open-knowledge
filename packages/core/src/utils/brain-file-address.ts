import { ASSET_EXTENSIONS, SANDBOXED_HTML_EXTENSIONS } from '../constants/upload.ts';

function decodedPath(path: string): string | null {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

function fileExtension(relPath: string): string {
  return /\.([a-z0-9]+)$/i.exec(relPath.trimEnd())?.[1]?.toLowerCase() ?? '';
}

export function brainFileAtAddress(serverOrigin: string | null, address: string): string | null {
  if (serverOrigin === null) return null;
  const url = URL.parse(address);
  if (url === null || url.origin !== serverOrigin) return null;
  const relPath = decodedPath(url.pathname.slice(1));
  if (relPath === null) return null;
  const extension = fileExtension(relPath);
  return ASSET_EXTENSIONS.has(extension) && !SANDBOXED_HTML_EXTENSIONS.has(extension)
    ? relPath
    : null;
}
