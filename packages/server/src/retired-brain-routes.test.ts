import { describe, expect, it } from 'vitest';
import { createBrainHttp, servedApiRoutes } from './brain-http.ts';

function brainHttp() {
  return createBrainHttp({});
}

describe('retired brain JSON routes', () => {
  it('registers no /api operation', () => {
    expect(servedApiRoutes(brainHttp())).toEqual([]);
  });

  it.each([
    '/api/create-folder',
    '/api/duplicate-path',
    '/api/rollback',
    '/api/agent-undo',
    '/api/create-page',
    '/api/rename-path',
    '/api/delete-path',
  ])('refuses the retired file-write route %s', async (path) => {
    const response = await brainHttp().request(`https://brain.test${path}`, { method: 'POST' });
    expect(response.status).toBe(404);
    expect(response.headers.get('deprecation')).toBeNull();
    expect(await response.json()).toMatchObject({ title: 'API endpoint not found.' });
  });
});
