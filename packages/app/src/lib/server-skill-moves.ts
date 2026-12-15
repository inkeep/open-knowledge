let serverSkillMoves = false;
const listeners = new Set<() => void>();

export function setServerSkillMoves(next: boolean): void {
  if (serverSkillMoves === next) return;
  serverSkillMoves = next;
  for (const listener of listeners) listener();
}

export function hasServerSkillMoves(): boolean {
  return serverSkillMoves;
}

export function subscribeServerSkillMoves(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
