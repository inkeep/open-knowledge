import { expect, test } from 'vitest';
import { publicApiContract } from './contract.ts';
import { FOLDER_SYNC_IDENTITY_HEADER, PERMISSION_CHECKED_FIRST } from './folder-sync-refusals.ts';
import { declaredBrainAction } from './permission.ts';
import { listPublicApiProcedures } from './procedures.ts';

test('a route publishes that its permission is checked before its folder sync refusals exactly when it declares a brain or file action', () => {
  const routes = listPublicApiProcedures(publicApiContract)
    .map(({ route, meta }) => ({
      operationId: route.operationId,
      guarded: declaredBrainAction(meta.permission) !== undefined,
      bindingHeader: (meta.headers ?? []).find(
        (header) => header.name === FOLDER_SYNC_IDENTITY_HEADER.binding,
      ),
    }))
    .filter((route) => route.bindingHeader !== undefined);
  expect(routes.map((route) => route.operationId)).toContain('brains_documents_move');
  expect(routes.map((route) => route.operationId)).toContain('brains_uploads_complete');
  expect(
    routes
      .filter(
        (route) =>
          route.bindingHeader?.description.includes(PERMISSION_CHECKED_FIRST) !== route.guarded,
      )
      .map((route) => route.operationId),
  ).toEqual([]);
});
