const listeners = new Set<() => void>();
let deletedPath: string | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

export function markNoteWindowDocDeleted(documentPath: string): boolean {
  if (deletedPath === documentPath) return true;
  deletedPath = documentPath;
  emit();
  return true;
}

export function getNoteWindowDeletedDoc(): string | null {
  return deletedPath;
}

export function subscribeNoteWindowDeleted(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function __resetNoteWindowDeletedForTests(): void {
  deletedPath = null;
  emit();
}
