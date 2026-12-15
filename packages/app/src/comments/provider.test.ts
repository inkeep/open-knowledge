import { afterEach, expect, test } from 'vitest';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import { commentsServed, setCommentsAvailable } from './provider';

afterEach(() => {
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
});

test('switching brain returns comments availability to unknown until the new brain answers', () => {
  setCommentsAvailable(true);
  expect(commentsServed()).toBe('served');

  switchBrainScope(brainScopeFromPath('/projects/0195ca00-0000-7000-8000-000000000002/'));

  expect(commentsServed()).toBe('unknown');
});
