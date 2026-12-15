import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createBrainApiOpenApiDocument } from '../src/brain-api-openapi.ts';
import { createConfigApiOpenApiDocument } from '../src/config-api-openapi.ts';

const outputs = [
  ['project-api.openapi.json', createBrainApiOpenApiDocument()],
  ['config-api.openapi.json', createConfigApiOpenApiDocument()],
] as const;
const outputDir = resolve(import.meta.dirname, '../dist');
mkdirSync(outputDir, { recursive: true });
for (const [name, document] of outputs) {
  writeFileSync(resolve(outputDir, name), `${JSON.stringify(document, null, 2)}\n`);
}
