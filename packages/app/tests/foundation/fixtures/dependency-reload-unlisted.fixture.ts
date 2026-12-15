import { expect, test } from 'vitest';

test('a module the dependency scan cannot see loads a dependency outside the pre-bundled list', async () => {
  const dependency = await import(
    /* @vite-ignore */ new URL('./dependency-reload/unlisted-dependency.js', import.meta.url).href
  );
  expect(dependency.fixtureValue).toBe('loaded');
});
