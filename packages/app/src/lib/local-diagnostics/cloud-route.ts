export const CLOUD_DIAGNOSTIC_ROUTES = [
  '/',
  '/login',
  '/consent',
  '/auth/:action',
  '/invitations/:id',
  '/file-invitations/:id',
  '/files',
  '/internal/:action',
  '/v1/brains/*',
  '/v1/invitations/*',
  '/v1/me/*',
  '/v1/operations/*',
  '/v1/plans/*',
  '/v1/skill-registry/*',
  '/v1/trial-offers/*',
  '/v1/workspaces/*',
  '/v1/:resource',
  '/assets',
  '/project/auth',
  '/project/api',
  '/project/api/pages',
  '/project/api/documents',
  '/project/v1/files',
  '/project',
  '/workspace',
  '/workspace/settings',
  '/other',
] as const;

export type CloudDiagnosticRoute = (typeof CLOUD_DIAGNOSTIC_ROUTES)[number];

export function cloudRoute(
  path: string,
  reservedWorkspaceAliases?: ReadonlySet<string>,
): CloudDiagnosticRoute {
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  if (!parts.length) return '/';
  if (parts[0] === 'login') return '/login';
  if (parts[0] === 'consent') return '/consent';
  if (parts[0] === 'auth') return '/auth/:action';
  if (parts[0] === 'files') return '/files';
  if (parts[0] === 'file-invitations') return '/file-invitations/:id';
  if (parts[0] === 'invitations') return '/invitations/:id';
  if (parts[0] === 'internal') return '/internal/:action';
  if (parts[0] === 'v1') {
    switch (parts[1]) {
      case 'brains':
        return '/v1/brains/*';
      case 'invitations':
        return '/v1/invitations/*';
      case 'me':
        return '/v1/me/*';
      case 'operations':
        return '/v1/operations/*';
      case 'plans':
        return '/v1/plans/*';
      case 'skill-registry':
        return '/v1/skill-registry/*';
      case 'trial-offers':
        return '/v1/trial-offers/*';
      case 'workspaces':
        return '/v1/workspaces/*';
      default:
        return '/v1/:resource';
    }
  }
  if (['assets', 'excalidraw-assets', 'favicon.svg'].includes(parts[0])) return '/assets';
  if (reservedWorkspaceAliases !== undefined) {
    const segment = {
      decode(part: string): string {
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      },
    };
    const alias = parts[0];
    const workspace = segment.decode(alias);
    if (
      workspace.length > 2 &&
      workspace.length <= 63 &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(workspace) &&
      !reservedWorkspaceAliases.has(workspace)
    ) {
      if (parts.length === 1) return '/workspace';
      if (
        parts.length >= 3 &&
        segment.decode(parts[1]) === '~' &&
        segment.decode(parts[2]) === 'settings'
      ) {
        return '/workspace/settings';
      }
    }
  }
  if (parts.length >= 2) {
    const tail = parts.slice(2);
    if (tail.includes('auth') || tail.includes('login') || tail.includes('logout'))
      return '/project/auth';
    if (tail.length === 4 && tail[0] === 'v1' && tail[1] === 'brains' && tail[3] === 'files')
      return '/project/v1/files';
    if (tail.includes('api')) {
      const resource = tail[tail.indexOf('api') + 1];
      if (resource === 'pages') return '/project/api/pages';
      if (resource === 'documents') return '/project/api/documents';
      return '/project/api';
    }
    return '/project';
  }
  return '/other';
}
