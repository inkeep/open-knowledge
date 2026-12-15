import { serializeAuthToken } from './auth-token';

serializeAuthToken('page', { tabSessionId: 'tab' });
// @ts-expect-error role hints come only from the required role argument
serializeAuthToken(null, { collaborationRoleHint: 'page' });
const claimWithRole = { collaborationRoleHint: 'page' as const, tabSessionId: 'tab' };
// @ts-expect-error nonliteral claims cannot supply a second role hint
serializeAuthToken(null, claimWithRole);

// @ts-expect-error known token fields retain their schema types
serializeAuthToken('page', { tabSessionId: 123 });
// @ts-expect-error principal claims remain strings
serializeAuthToken('page', { principalId: 123 });
