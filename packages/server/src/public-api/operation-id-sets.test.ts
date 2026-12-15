import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, it } from 'vitest';
import {
  MACHINE_STORE_BACKED_OPERATIONS,
  MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES,
} from '../local-server-api/machine-services.ts';
import { PREVIEW_WRITES, STORE_BACKED_OPERATIONS } from '../local-server-api.ts';
import { SINGLE_FILE_DOCUMENT_PREVIEW_WRITES } from './local-host-composition.ts';

const declaredOperationIds: ReadonlySet<string> = new Set(
  [publicApiContract, localApiContract].flatMap((contract) =>
    listPublicApiProcedures(contract).map(({ route }) => route.operationId),
  ),
);

const operationIdSets: Readonly<Record<string, ReadonlySet<string>>> = {
  STORE_BACKED_OPERATIONS,
  PREVIEW_WRITES,
  MACHINE_STORE_BACKED_OPERATIONS,
  MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES,
  SINGLE_FILE_DOCUMENT_PREVIEW_WRITES,
};

describe('hand-written operationId sets', () => {
  it.each(Object.entries(operationIdSets))(
    '%s names only operations the public and local contracts declare',
    (_name, operationIds) => {
      expect(
        [...operationIds].filter((operationId) => !declaredOperationIds.has(operationId)),
      ).toEqual([]);
    },
  );
});
