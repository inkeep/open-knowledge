const CONFLICT_ACTOR = /^[A-Za-z0-9-]+$/;

export function conflictCopyName(relPath: string, at: Date, actor: string): string {
  if (!CONFLICT_ACTOR.test(actor)) {
    throw new RangeError('conflict copy actor must match [A-Za-z0-9-]+');
  }
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')
    .replace('T', '-');
  return `${relPath}.sync-conflict-${stamp}-${actor}`;
}
