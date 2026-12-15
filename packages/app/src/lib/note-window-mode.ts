import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import '@/lib/desktop-bridge-types';

export function desktopWindowKind(): OkDesktopWindowKind | null {
  if (typeof window === 'undefined') return null;
  return window.okDesktop?.windowKind ?? null;
}

export function isEditorWindow(): boolean {
  const kind = desktopWindowKind();
  return kind === 'main' || kind === 'lone-file';
}

export function isNoteWindow(): boolean {
  return desktopWindowKind() === 'note';
}
