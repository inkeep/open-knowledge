const mountIdByPath = new Map<string, string>();

export function getMountId(documentPath: string): string | undefined {
  return mountIdByPath.get(documentPath);
}

export function setMountId(documentPath: string, mountId: string): void {
  mountIdByPath.set(documentPath, mountId);
}

export function clearMountId(documentPath: string): void {
  mountIdByPath.delete(documentPath);
}

export function __getMountIdRegistry(): ReadonlyMap<string, string> {
  return mountIdByPath;
}

export function __resetMountIdRegistry(): void {
  mountIdByPath.clear();
}
