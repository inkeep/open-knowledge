import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_DOCUMENTS = [
  'packages/core/openapi/public-api.v1.json',
  'packages/core/openapi/local-api.v1.json',
];

export const GENERATED_CATALOG = 'lint-plugins/ok-rules/api-catalog.generated.mjs';

export const GENERATE_COMMAND = 'node lint-plugins/ok-rules/api-catalog-generate.mjs';

const OK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const HTTP_METHODS = new Set(['get', 'put', 'post', 'patch', 'delete', 'head', 'options', 'query']);

export function readApiDocuments(root = OK_ROOT) {
  const operationIds = new Set();
  const paths = new Set();
  for (const document of API_DOCUMENTS) {
    const parsed = JSON.parse(readFileSync(join(root, document), 'utf8'));
    for (const [path, item] of Object.entries(parsed.paths ?? {})) {
      paths.add(path);
      for (const [method, operation] of Object.entries(item))
        if (HTTP_METHODS.has(method) && typeof operation?.operationId === 'string')
          operationIds.add(operation.operationId);
    }
  }
  return { operationIds: [...operationIds].sort(), paths: [...paths].sort() };
}

function list(name, values) {
  return `export const ${name} = [\n${values
    .map(
      (value) =>
        `  ${JSON.stringify(value)
          .replaceAll("'", "\\'")
          .replace(/^"(.*)"$/, "'$1'")},\n`,
    )
    .join('')}];\n`;
}

export function renderApiCatalog(root = OK_ROOT) {
  const { operationIds, paths } = readApiDocuments(root);
  return `${list('API_OPERATION_IDS', operationIds)}\n${list('API_OPERATION_PATHS', paths)}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  writeFileSync(join(OK_ROOT, GENERATED_CATALOG), renderApiCatalog());
  process.stderr.write(`ok-rules: wrote ${GENERATED_CATALOG}\n`);
}
