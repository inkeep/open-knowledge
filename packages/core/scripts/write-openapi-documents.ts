import { writeFileSync } from 'node:fs';
import { buildLocalApiDocument } from '../src/local-api/openapi-document.ts';
import {
  assemblePublicApiDocument,
  buildPublicApiDocument,
  guardedAnswersModuleSource,
  guardedOperationAnswers,
} from '../src/public-api/openapi-document.ts';
import { shareRepeatedComponents } from '../src/public-api/openapi-document-builders.ts';

function writeJson(relativePath: string, document: unknown): void {
  writeFileSync(new URL(relativePath, import.meta.url), `${JSON.stringify(document, null, 2)}\n`);
}

function writeModule(relativePath: string, source: string): void {
  writeFileSync(new URL(relativePath, import.meta.url), source);
}

writeModule(
  '../src/public-api/guarded-answers.generated.ts',
  guardedAnswersModuleSource(guardedOperationAnswers(await assemblePublicApiDocument('served'))),
);
writeJson('../openapi/public-api.v1.json', shareRepeatedComponents(await buildPublicApiDocument()));
writeJson('../openapi/local-api.v1.json', shareRepeatedComponents(await buildLocalApiDocument()));
