import * as z from 'zod';

export { isEducationDomain } from './school-domains.ts';

export const ALIAS_MAX_LENGTH = 63;

export const WORKSPACE_ALIAS_FALLBACK = 'workspace';

export const BRAIN_ALIAS_FALLBACK = 'brain';

const ALIAS_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidAlias(value: string): boolean {
  return value.length <= ALIAS_MAX_LENGTH && ALIAS_PATTERN.test(value);
}

export const AliasSchema = z
  .string()
  .max(ALIAS_MAX_LENGTH)
  .refine(
    (value) => [...value].length > ALIAS_MAX_LENGTH || ALIAS_PATTERN.test(value),
    'Invalid alias: expected lowercase letters and digits separated by single hyphens, such as acme or product-handbook',
  )
  .meta({
    description:
      'Lowercase letters and digits separated by single hyphens (no leading, trailing, or consecutive hyphens), used in brain URLs.',
    examples: ['acme', 'product-handbook'],
  });

export const SHORT_WORKSPACE_ALIAS_MAX_LENGTH = 2;

export const RESERVED_WORKSPACE_ALIASES = [
  '2fa',
  'about',
  'abuse',
  'account',
  'admin',
  'administrator',
  'anonymous',
  'api',
  'assets',
  'auth',
  'billing',
  'blog',
  'brain',
  'brains',
  'callback',
  'careers',
  'cdn',
  'cdn-cgi',
  'changelog',
  'checkout',
  'collab',
  'consent',
  'console',
  'contact',
  'dashboard',
  'debug',
  'demo',
  'device',
  'devices',
  'doc',
  'docs',
  'download',
  'downloads',
  'embed',
  'everyone',
  'example',
  'excalidraw-assets',
  'export',
  'file',
  'file-invitations',
  'files',
  'fonts',
  'forgot-password',
  'graphql',
  'guest',
  'health',
  'healthz',
  'help',
  'home',
  'hooks',
  'hostmaster',
  'import',
  'inbox',
  'integrations',
  'internal',
  'invitations',
  'invite',
  'join',
  'legal',
  'livez',
  'login',
  'logout',
  'mcp',
  'me',
  'media',
  'member',
  'members',
  'metrics',
  'mfa',
  'moderator',
  'new',
  'no-reply',
  'noreply',
  'notifications',
  'null',
  'oauth',
  'oauth2',
  'official',
  'oidc',
  'ok',
  'onboarding',
  'open-knowledge',
  'openfga',
  'openknowledge',
  'operator',
  'org',
  'organization',
  'organizations',
  'orgs',
  'page',
  'pages',
  'password',
  'people',
  'ping',
  'plans',
  'postmaster',
  'press',
  'preview',
  'pricing',
  'privacy',
  'profile',
  'project',
  'projects',
  'public',
  'publish',
  'ready',
  'readyz',
  'recent',
  'register',
  'reset-password',
  'root',
  'rpc',
  'saml',
  'search',
  'security',
  'settings',
  'setup',
  'share',
  'shared',
  'sign-in',
  'sign-out',
  'sign-up',
  'signin',
  'signout',
  'signup',
  'site',
  'sitemap',
  'sites',
  'sso',
  'staff',
  'starred',
  'static',
  'status',
  'support',
  'sw',
  'system',
  'team',
  'teams',
  'templates',
  'terms',
  'test',
  'this-device',
  'trash',
  'trust',
  'undefined',
  'upgrade',
  'upload',
  'uploads',
  'user',
  'users',
  'v1',
  'verify',
  'version',
  'webhooks',
  'webmaster',
  'welcome',
  'workspaces',
  'ws',
] as const;

const reservedWorkspaceAliases: ReadonlySet<string> = new Set(RESERVED_WORKSPACE_ALIASES);

export function isReservedWorkspaceAlias(alias: string): boolean {
  return (
    reservedWorkspaceAliases.has(alias) ||
    (alias.length <= SHORT_WORKSPACE_ALIAS_MAX_LENGTH && AliasSchema.safeParse(alias).success)
  );
}

export const UNCLAIMABLE_WORKSPACE_ALIASES = ['authorize', 'token'] as const;

const unclaimableWorkspaceAliases: ReadonlySet<string> = new Set(UNCLAIMABLE_WORKSPACE_ALIASES);

const API_VERSION_ALIAS = /^v[0-9]+$/;

export function isUnclaimableWorkspaceAlias(alias: string): boolean {
  return (
    isReservedWorkspaceAlias(alias) ||
    unclaimableWorkspaceAliases.has(alias) ||
    API_VERSION_ALIAS.test(alias)
  );
}

const SECOND_LEVEL_LABELS = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org']);

const CONSUMER_MAIL_PROVIDERS = new Set([
  '126',
  '163',
  'aol',
  'fastmail',
  'gmail',
  'gmx',
  'googlemail',
  'hey',
  'hotmail',
  'icloud',
  'live',
  'mac',
  'mail',
  'me',
  'msn',
  'outlook',
  'pm',
  'proton',
  'protonmail',
  'qq',
  'yahoo',
  'yandex',
  'ymail',
  'zoho',
]);

function asciiLowercase(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export function kebabAlias(value: string): string {
  return asciiLowercase(value)
    .replace(/['‘’ʼ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, ALIAS_MAX_LENGTH)
    .replace(/-+$/, '');
}

export function withAliasSuffix(base: string, suffix: string): string {
  return `${base.slice(0, ALIAS_MAX_LENGTH - suffix.length).replace(/-+$/, '')}${suffix}`;
}

export function teamWorkspaceAliasBase(name: string): string {
  return kebabAlias(name) || WORKSPACE_ALIAS_FALLBACK;
}

export function brainAliasBase(name: string): string {
  return kebabAlias(name) || BRAIN_ALIAS_FALLBACK;
}

export function emailCompanyLabel(email: string): string | null {
  const labels = asciiLowercase(email.slice(email.lastIndexOf('@') + 1))
    .split('.')
    .filter(Boolean);
  if (labels.length > 1) labels.pop();
  if (labels.length > 1 && SECOND_LEVEL_LABELS.has(labels.at(-1) ?? '')) labels.pop();
  const domain = labels.at(-1) ?? '';
  return CONSUMER_MAIL_PROVIDERS.has(domain) ? null : domain;
}
