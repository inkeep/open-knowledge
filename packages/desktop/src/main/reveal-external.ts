import { posix, win32 } from 'node:path';
import { isWindowsDriveRoot } from './windows-drive-root.ts';

export type RevealExternalResult =
  | { ok: true; outcome: 'revealed' | 'dismissed' }
  | { ok: false; reason: 'not-found' | 'invalid-path' | 'error' };

export interface RevealExternalDeps {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly probe: (absPath: string) => 'exists' | 'missing' | 'unreadable';
  readonly confirmReveal: (absPath: string) => Promise<boolean>;
  readonly showItemInFolder: (absPath: string) => void;
}

export async function handleRevealExternal(
  absPath: unknown,
  deps: RevealExternalDeps,
): Promise<RevealExternalResult> {
  if (typeof absPath !== 'string' || absPath.length === 0) {
    return { ok: false, reason: 'invalid-path' };
  }
  if (Array.from(absPath).some((ch) => ch.charCodeAt(0) < 0x20)) {
    return { ok: false, reason: 'invalid-path' };
  }
  const isWindows = deps.platform === 'win32';
  const path = isWindows ? win32 : posix;
  if (!path.isAbsolute(absPath)) return { ok: false, reason: 'invalid-path' };

  const shownPath = isWindows ? win32.resolve(deps.cwd, absPath) : absPath;
  const confirmFirst = isWindows && !isWindowsDriveRoot(win32.parse(shownPath).root);
  if (confirmFirst && !(await deps.confirmReveal(shownPath))) {
    return { ok: true, outcome: 'dismissed' };
  }

  const probed = deps.probe(absPath);
  if (probed === 'missing') return { ok: false, reason: 'not-found' };
  if (probed === 'unreadable') return { ok: false, reason: 'error' };

  if (!confirmFirst && !(await deps.confirmReveal(shownPath))) {
    return { ok: true, outcome: 'dismissed' };
  }

  deps.showItemInFolder(absPath);
  return { ok: true, outcome: 'revealed' };
}
