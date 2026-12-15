import type { DaemonEvent } from '../events.ts';

export function applyPendingPathEvent(pending: Set<string>, event: DaemonEvent): boolean {
  switch (event.kind) {
    case 'pushed':
      pending.add(event.relPath);
      return true;
    case 'acked':
    case 'deleted':
    case 'push-dropped':
      return pending.delete(event.relPath);
    case 'renamed':
      if (!pending.delete(event.from)) return false;
      pending.add(event.to);
      return true;
    default:
      return false;
  }
}
