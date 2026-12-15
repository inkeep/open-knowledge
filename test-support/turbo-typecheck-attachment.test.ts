import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const ROOT_TASK = '//#typecheck:no-net-connect';
const { tasks } = JSON.parse(readFileSync(new URL('../turbo.json', import.meta.url), 'utf8')) as {
  tasks: Record<string, { cache?: boolean; dependsOn?: string[] }>;
};

test('the test-support typecheck runs uncached', () => {
  expect(tasks[ROOT_TASK].cache).toBe(false);
});

test('the test-support typecheck waits for the Core OpenAPI modules', () => {
  expect(tasks[ROOT_TASK].dependsOn).toContain(
    '@inkeep/openknowledge-core#generate:openapi-modules',
  );
});
