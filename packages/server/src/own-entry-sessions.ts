import { isRestoreSession } from './restore-session.ts';

export const STORED_TEXT_FILE_MIGRATION_SESSION = 'stored-text-file-migration';

const GIT_FENCE_SESSION_PREFIX = 'git-fence:';

export function gitFenceSession(bindingId: string): string {
  return `${GIT_FENCE_SESSION_PREFIX}${bindingId}`;
}

export function isOwnEntrySession(session: string): boolean {
  return (
    isRestoreSession(session) ||
    session.startsWith(GIT_FENCE_SESSION_PREFIX) ||
    session === STORED_TEXT_FILE_MIGRATION_SESSION
  );
}
