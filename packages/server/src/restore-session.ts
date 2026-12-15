const RESTORE_SESSION_PREFIX = 'restore-';

const RESTORING_SESSION_SEPARATOR = ':';

export function restoreSession(restoring?: string): string {
  const own = `${RESTORE_SESSION_PREFIX}${crypto.randomUUID()}`;
  return restoring === undefined ? own : `${own}${RESTORING_SESSION_SEPARATOR}${restoring}`;
}

export function isRestoreSession(session: string): boolean {
  return session.startsWith(RESTORE_SESSION_PREFIX);
}
