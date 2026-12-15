import { isCloudLocalPath } from '@inkeep/openknowledge-core/cloud-constants';

export type ResumeTarget =
  | { readonly kind: 'authorize'; readonly query: string }
  | { readonly kind: 'invitation'; readonly invitationId: string }
  | { readonly kind: 'page'; readonly path: string }
  | { readonly kind: 'home' };

export type ResumeLocation = Pick<Location, 'origin' | 'search' | 'hash'>;

const CHOOSER_PARAMS = [
  'email',
  'method',
  'mode',
  'error',
  'error_description',
  'provider',
] as const;

const AUTHORIZE_PATH = '/auth/oauth2/authorize';
const SATISFIED_BY_SIGN_IN_PROMPTS: ReadonlySet<string> = new Set(['login', 'create']);

function authorizeQueryAfterSignIn(query: URLSearchParams): string {
  const prompts = (query.get('prompt') ?? '')
    .split(' ')
    .filter((prompt) => prompt !== '' && !SATISFIED_BY_SIGN_IN_PROMPTS.has(prompt));
  if (prompts.length > 0) query.set('prompt', prompts.join(' '));
  else query.delete('prompt');
  query.delete('max_age');
  return query.toString();
}

function withHash(path: string, hash: string): string {
  return hash && !path.includes('#') ? `${path}${hash}` : path;
}

export function parseResumeTarget({ origin, search, hash }: ResumeLocation): ResumeTarget {
  const query = new URLSearchParams(search);
  if (query.has('client_id')) {
    for (const key of CHOOSER_PARAMS) query.delete(key);
    return { kind: 'authorize', query: authorizeQueryAfterSignIn(query) };
  }
  const invitationId = query.get('invitation');
  if (invitationId) return { kind: 'invitation', invitationId };
  const next = query.get('next');
  if (!isCloudLocalPath(next)) return { kind: 'home' };
  const target = new URL(next, origin);
  return target.pathname === AUTHORIZE_PATH
    ? { kind: 'authorize', query: authorizeQueryAfterSignIn(target.searchParams) }
    : { kind: 'page', path: withHash(next, hash) };
}

export function resumeHref(target: ResumeTarget, origin: string): string {
  switch (target.kind) {
    case 'authorize':
      return `${origin}${AUTHORIZE_PATH}?${target.query}`;
    case 'invitation':
      return `${origin}/invitations/${encodeURIComponent(target.invitationId)}`;
    case 'page':
      return `${origin}${target.path}`;
    case 'home':
      return `${origin}/`;
  }
}
