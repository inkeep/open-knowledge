import { readdirSync } from 'node:fs';
import { cloudPageRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import { expect, test } from 'vitest';

test('every entry of the web app public folder keeps its path, apart from dot-named host files such as .DS_Store', () => {
  const served = readdirSync(new URL('../../public/', import.meta.url), {
    withFileTypes: true,
  }).filter((entry) => !entry.name.startsWith('.'));
  expect(served).not.toEqual([]);
  const relabelled = served.flatMap((entry) => {
    const path = entry.isDirectory() ? `/${entry.name}/chunk-B2hGqTP-.js` : `/${entry.name}`;
    const route = cloudPageRoute(path);
    return route === path ? [] : [`${path} -> ${route}`];
  });
  expect(relabelled).toEqual([]);
});
