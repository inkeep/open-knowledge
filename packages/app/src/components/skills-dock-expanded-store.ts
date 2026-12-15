import { revealEditor } from '@/lib/reveal-editor';

const listeners = new Set<(expanded: boolean) => void>();

export function requestSkillsDockOpen(expanded: boolean): void {
  for (const listener of listeners) listener(expanded);
}

export function subscribeSkillsDockExpanded(listener: (expanded: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function requestSkillsDockExpanded(): void {
  revealEditor();
  requestSkillsDockOpen(true);
}

export function __skillsDockListenerCountForTests(): number {
  return listeners.size;
}

export const SKILLS_DOCK_MIN_HEIGHT = 96;
export function skillsDockMaxHeight(viewportHeight: number): number {
  return Math.max(SKILLS_DOCK_MIN_HEIGHT, Math.round(viewportHeight * 0.7));
}
export function clampSkillsDockHeight(height: number, viewportHeight: number): number {
  return Math.min(
    Math.max(Math.round(height), SKILLS_DOCK_MIN_HEIGHT),
    skillsDockMaxHeight(viewportHeight),
  );
}
