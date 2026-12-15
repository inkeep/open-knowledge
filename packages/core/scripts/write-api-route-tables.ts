import { writeFileSync } from 'node:fs';
import {
  brainRoutesModuleSource,
  operationActionsModuleSource,
} from '../src/public-api/contract-derived-tables.ts';

writeFileSync(
  new URL('../src/public-api/brain-routes.generated.ts', import.meta.url),
  brainRoutesModuleSource(),
);
writeFileSync(
  new URL('../src/public-api/operation-actions.generated.ts', import.meta.url),
  operationActionsModuleSource(),
);
