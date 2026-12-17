import { storedFilePathOfSession } from '@inkeep/openknowledge-core/constants/cc1';
import { admittedPath, linkedPath } from '../brain-document-name.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { agentAppendFailure, historyRefusalProblem } from '../brain-responses.ts';
import { restoreSession } from '../restore-session.ts';
import { getLogger } from '../runtime-logger.ts';
import type { DocId } from '../storage/doc-id.ts';
import { AgentWriteRefusedError, type FolderNode } from '../storage/providers.ts';
import { isStoredFilePath, type PageWrite } from './context.ts';

function storedFileVersionsAreFileVersions(path: string): string {
  return `${path} is a file, not a page, so it has no page versions. On Cloud, a file's versions are reached by its assetId: read the file by this path with read_asset for its assetId (HTTP: the id that brains_assets_lookup answers), then list its versions with versions list_asset (HTTP: brains_assets_versions_list).`;
}

function storedFileOfHistoryRequest(
  graph: readonly FolderNode[],
  requested: string,
  hasPageAt: (path: string) => boolean,
): string | undefined {
  const sessionPath = storedFilePathOfSession(requested);
  const path = sessionPath ?? requested;
  if (!isStoredFilePath(graph, path)) return undefined;
  return sessionPath !== undefined || !hasPageAt(path) ? path : undefined;
}

function refuseStoredFile(application: VersionWrite['application'], documentPath: string): void {
  const registry = application.docRegistry;
  const path = storedFileOfHistoryRequest(
    registry.folderGraph(),
    documentPath,
    (candidate) => registry.idForPath(admittedPath(candidate)) !== undefined,
  );
  if (path !== undefined)
    throw operationProblem(409, 'document-has-no-history', storedFileVersionsAreFileVersions(path));
}

function assertNeverRollbackRefusal(refusal: never): never {
  throw new Error(`unhandled rollback refusal: ${JSON.stringify(refusal)}`);
}

function documentNotFound(): BrainOperationError {
  return operationProblem(404, 'document-not-found', 'Document not found.');
}

function lostAddressedName(cause: unknown): cause is AgentWriteRefusedError {
  return (
    cause instanceof AgentWriteRefusedError &&
    (cause.reason === 'document-replaced' || cause.reason === 'document-not-registered')
  );
}

function documentNotAvailable(): BrainOperationError {
  return operationProblem(
    503,
    'document-not-available',
    'Document is not available. Retry shortly.',
  );
}

function lostNameRefusal(cause: AgentWriteRefusedError): BrainOperationError {
  return new BrainOperationError(documentNotAvailable().problem, { cause });
}

export function isLostNameRestoreRefusal(error: unknown): boolean {
  return error instanceof BrainOperationError && lostAddressedName(error.cause);
}

export type VersionWrite = Pick<
  PageWrite,
  'application' | 'attribution' | 'actionAccess' | 'requestId'
>;

export async function restoreBrainVersion(
  { application, attribution, actionAccess, requestId }: VersionWrite,
  requested: {
    readonly documentPath: string;
    readonly docId?: DocId;
    readonly version: string;
    readonly assertSource?: (source: string) => void;
  },
): Promise<{
  readonly version: string | null;
  readonly restoredAt: string;
  readonly source: string;
}> {
  const input = {
    ...requested,
    documentPath: linkedPath(application.docRegistry, requested.documentPath),
  };
  refuseStoredFile(application, input.documentPath);
  const result = await application.rollbackDocument({
    actionAccess,
    documentPath: admittedPath(input.documentPath),
    ...(input.docId === undefined ? {} : { docId: input.docId }),
    version: input.version,
    assertSource: input.assertSource,
    attribution: { ...attribution, session: restoreSession(attribution.session) },
  });
  if (!result.ok) {
    switch (result.reason) {
      case 'append-failed':
        if (input.docId !== undefined && lostAddressedName(result.cause)) {
          const stillNamed = application.docRegistry.pathForId(input.docId) !== undefined;
          getLogger('history').info(
            { docId: input.docId, reason: result.cause.reason, stillNamed, requestId },
            'Restore refused: the document lost its name while the restore ran.',
          );
          throw stillNamed ? lostNameRefusal(result.cause) : documentNotFound();
        }
        throw new BrainOperationError(agentAppendFailure(result.cause, result.staged));
      case 'document-not-found':
        throw documentNotFound();
      case 'history-read-failed':
        throw result.cause;
      case 'version-not-found':
        throw new BrainOperationError({
          status: 404,
          type: 'urn:openknowledge:error:version-not-found',
          title: 'Version not found.',
          options: { extensions: { resource: 'version' } },
        });
      case 'unavailable':
      case 'version-unreadable':
        throw new BrainOperationError(historyRefusalProblem(result));
      case 'not-configured':
        throw operationProblem(503, 'rollback-not-configured', 'Restore not configured.');
      case 'document-not-available':
        throw documentNotAvailable();
      default:
        return assertNeverRollbackRefusal(result);
    }
  }
  application.signal('session-activity');
  return { version: result.version, restoredAt: result.restoredAt, source: result.source };
}
