import { describe, expect, test } from 'vitest';
import { honoPath } from './api-contract.ts';

describe('API contract runtime helpers', () => {
  test('converts OpenAPI parameters to Hono parameters', () => {
    expect(honoPath('/internal/v1/projects/{projectId}/members/{member_id}')).toBe(
      '/internal/v1/projects/:projectId/members/:member_id',
    );
  });

  test('leaves paths without parameters unchanged', () => {
    expect(honoPath('/api/config')).toBe('/api/config');
  });
});
