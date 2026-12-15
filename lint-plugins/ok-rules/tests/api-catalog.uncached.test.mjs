import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { apiCatalog } from '../api-catalog.mjs';
import {
  GENERATE_COMMAND,
  GENERATED_CATALOG,
  readApiDocuments,
  renderApiCatalog,
} from '../api-catalog-generate.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test('the committed API catalog the API rules read matches the published API documents', () => {
  expect(
    readFileSync(join(ROOT, GENERATED_CATALOG), 'utf8').replaceAll('\r\n', '\n'),
    `${GENERATED_CATALOG} is stale against the API documents. Run \`${GENERATE_COMMAND}\` from the Open Knowledge root after \`pnpm --dir packages/core run api:snapshot\` rewrites them.`,
  ).toBe(renderApiCatalog(ROOT));
});

test('the catalog holds every operation of both documents and the rules read all of it', () => {
  const { operationIds, paths } = readApiDocuments(ROOT);
  expect(operationIds.length).toBeGreaterThan(200);
  expect(operationIds).toContain('me_get');
  expect(operationIds).toContain('local_clientLogs_submit');
  expect(paths).toContain('/v1/brains/{brainId}');
  expect(paths.some((path) => path.startsWith('/v1/local/'))).toBe(true);
  const catalog = apiCatalog();
  expect(catalog.operationIds.size).toBe(operationIds.length);
  expect(catalog.paths).toHaveLength(paths.length);
});
