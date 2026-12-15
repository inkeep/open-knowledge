import type { MiddlewareHandler } from 'hono';

export interface RetiringBrainRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly path: `/api/${string}`;
  readonly replacement: string;
}

const RETIRING_BRAIN_ROUTES_DEPRECATED_AT = Date.parse('2026-10-13T00:00:00Z') / 1000;

export const RETIRING_BRAIN_ROUTES: readonly RetiringBrainRoute[] = [
  { method: 'POST', path: '/api/create-folder', replacement: 'brains_folders_create' },
  { method: 'POST', path: '/api/create-page', replacement: 'brains_documents_create' },
  { method: 'POST', path: '/api/rename-path', replacement: 'brains_documents_move' },
  { method: 'POST', path: '/api/delete-path', replacement: 'brains_documents_delete' },
  { method: 'POST', path: '/api/duplicate-path', replacement: 'brains_documents_duplicate' },
  { method: 'POST', path: '/api/rollback', replacement: 'brains_documents_versions_restore' },
  { method: 'POST', path: '/api/agent-undo', replacement: 'brains_documents_undo' },
];

const RETIRING = new Set(RETIRING_BRAIN_ROUTES.map(({ method, path }) => `${method} ${path}`));

export function retiringRouteDeprecation(): MiddlewareHandler {
  return async (context, next) => {
    await next();
    if (!RETIRING.has(`${context.req.method} ${context.req.path}`)) return;
    context.header('Deprecation', `@${RETIRING_BRAIN_ROUTES_DEPRECATED_AT}`);
    context.header('Link', '</v1/docs>; rel="deprecation"', { append: true });
  };
}
