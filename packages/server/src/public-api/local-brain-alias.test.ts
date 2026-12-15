import { describe, expect, test, vi } from 'vitest';
import { brainIdMatcher } from './brain-id.ts';

vi.mock('@inkeep/openknowledge-core/public-api-values', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/public-api-values')>()),
  LOCAL_BRAIN_ALIAS: 'renamed-alias',
}));

describe('the local project alias comes from core', () => {
  test('a host that accepts the alias accepts the one core names, and no other', () => {
    const matches = brainIdMatcher({ projectId: 'project-1', acceptLocalAlias: true });
    expect(matches('renamed-alias')).toBe(true);
    expect(matches('local')).toBe(false);
    expect(matches('project-1')).toBe(true);
    expect(brainIdMatcher({ projectId: 'project-1' })('renamed-alias')).toBe(false);
  });
});
