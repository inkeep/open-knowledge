export const STORED_ASSET_NAME_MAX_BYTES = 255;

const UTF8 = new TextEncoder();

export function isStorableAssetName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\0') &&
    name.isWellFormed() &&
    UTF8.encode(name).byteLength <= STORED_ASSET_NAME_MAX_BYTES
  );
}

export function isStoredAssetPath(path: string): boolean {
  return !path.startsWith('/') && path.split('/').every(isStorableAssetName);
}
