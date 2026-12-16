import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createBrainApiOpenApiDocument } from '../src/brain-api-openapi.ts';

const outputs = [['project-api.openapi.json', createBrainApiOpenApiDocument()]] as const;
const outputDir = resolve(import.meta.dirname, '../dist');
mkdirSync(outputDir, { recursive: true });
for (const [name, document] of outputs) {
  writeFileSync(resolve(outputDir, name), `${JSON.stringify(document, null, 2)}\n`);
}
