import { SERVICE_WRITER_ID } from '@inkeep/openknowledge-core/utils/identity';

export const RESIDUAL_ACTOR = SERVICE_WRITER_ID;

export const RESIDUAL_SESSION = 'residual';

export const RESIDUAL_DERIVE_SESSION = 'residual-derive';

export const RESIDUAL_ECHO_SESSIONS = [RESIDUAL_SESSION, RESIDUAL_DERIVE_SESSION] as const;

const RESIDUAL_ECHO_SESSION_SET: ReadonlySet<string> = new Set(RESIDUAL_ECHO_SESSIONS);

export function isResidualEchoSession(session: string | null): boolean {
  return session !== null && RESIDUAL_ECHO_SESSION_SET.has(session);
}
