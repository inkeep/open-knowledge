import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { servedApiRoutes } from './brain-http.ts';

test('the served /api route inventory lists a route under any method, and no middleware, method-not-allowed or catch-all registration', () => {
  const app = new Hono();
  app.use('/api/*', async (_context, next) => next());
  app.get('/api/pages', (context) => context.text('pages'));
  app.patch('/api/project-config', (context) => context.text('patched'));
  app.all('/api/pages', (context) => context.text('method not allowed', 405));
  app.all('/api/*', (context) => context.text('feature disabled', 501));
  app.get('/v1/me', (context) => context.text('me'));
  expect(servedApiRoutes(app)).toEqual(['GET /api/pages', 'PATCH /api/project-config']);
});
