import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import type { MutationGate } from '../mutation-gate.ts';
import type { PublicApiServedProcedures } from './handler.ts';
import type { PublicApiRouteLabels } from './host.ts';
import {
  assertLocalCallSemantics,
  assertServedWritesGated,
  type LocalCallSemantics,
  type LocalCallSemanticsOptions,
  localCallSemantics,
} from './local-call-semantics.ts';
import { localV1OperationIds, localV1Routes, localV1Service } from './local-v1-routes.ts';

type ServedDispatcher = PublicApiRouteLabels & PublicApiServedProcedures;

export function localSkillRegistryCallSemantics(
  options: Omit<LocalCallSemanticsOptions, 'previewWrites' | 'storeBackedOperations'>,
): LocalCallSemantics {
  const operations = localV1OperationIds(localV1Routes.skillRegistry);
  return localCallSemantics({
    ...options,
    previewWrites: operations,
    storeBackedOperations: operations,
  });
}

export function localOpenedBrainsCallSemantics(
  options: Pick<LocalCallSemanticsOptions, 'mutations'>,
): LocalCallSemantics {
  const operations = localV1OperationIds(localV1Routes.openedBrains);
  return localCallSemantics({
    mutations: options.mutations,
    principalScope: undefined,
    previewWrites: new Set(),
    storeBackedOperations: operations,
  });
}

const PUBLIC_API_OPERATIONS: ReadonlySet<string> = new Set(
  listPublicApiProcedures(publicApiContract).map(({ route }) => route.operationId),
);

// oxlint-disable-next-line ok/no-hand-kept-operation-list -- single-file operations that preview their writes; no route metadata field declares this yet
export const SINGLE_FILE_DOCUMENT_PREVIEW_WRITES: ReadonlySet<string> = new Set([
  'brains_documents_content_write',
  'brains_documents_content_findReplace',
  'brains_documents_undo',
  'brains_documents_content_frontmatter_patch',
  'brains_documents_versions_restore',
]);

const SINGLE_FILE_PREVIEW_OPERATIONS: ReadonlySet<string> = new Set(
  listPublicApiProcedures(publicApiContract)
    .map(({ route }) => route.operationId)
    .filter((operationId) => SINGLE_FILE_DOCUMENT_PREVIEW_WRITES.has(operationId)),
);

export function brainCallSemantics(
  mutations: MutationGate,
  options: { readonly singleFile?: boolean } = {},
): LocalCallSemantics {
  return localCallSemantics({
    singleFile: options.singleFile === true,
    mutations,
    principalScope: undefined,
    previewWrites: SINGLE_FILE_PREVIEW_OPERATIONS,
    storeBackedOperations: PUBLIC_API_OPERATIONS,
  });
}

export function assertLocalHostComposition(options: {
  readonly mutations: MutationGate;
  readonly project: ServedDispatcher;
  readonly account: readonly ServedDispatcher[];
  readonly local: PublicApiServedProcedures;
}): void {
  localV1Service(options.project, ...options.account);
  assertServedWritesGated(options.mutations, options.project);
  assertLocalCallSemantics(options.mutations, ...options.account, options.local);
}
