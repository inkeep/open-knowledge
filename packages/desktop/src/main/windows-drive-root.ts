const LOCAL_ROOT = /^(?:\\\\[?.]\\)?[A-Za-z]:[\\/]$/;

export function isWindowsDriveRoot(root: string): boolean {
  return LOCAL_ROOT.test(root);
}
