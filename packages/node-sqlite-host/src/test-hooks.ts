import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core';
import { isInsideLocalHostSandbox } from '@inkeep/openknowledge-core/server';
import type { LocalFileSync } from '@inkeep/openknowledge-local-brain';
import {
  type AgentPresenceBroadcaster,
  type AgentSessionManager,
  BrainOpenRefusal,
  documentPathOfRoom,
  getLogger,
  isSystemDoc,
  jsonResponseHeaders,
  NestedBrainScopeError,
  type OriginAdmission,
  problemResponse,
  type RecentlyRemovedDocs,
  safeContentPath,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import type { BrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import type {} from '@inkeep/openknowledge-server/storage-runtime';
import type { ProjectionVerdict } from './folder-projection.ts';

const SETTLE_BUDGET_MS = 5000;

const TEST_HOOK_ROUTES = [
  '/api/test-reset',
  '/api/test-rescan-files',
  '/api/test-rescan-backlinks',
  '/api/test-settle',
] as const;

function matchTestHookRoute(pathname: string): (typeof TEST_HOOK_ROUTES)[number] | undefined {
  return TEST_HOOK_ROUTES.find((route) => route === pathname);
}

interface ServerResetDeps {
  readonly sessions: Pick<AgentSessionManager, 'closeAll' | 'liveSessionCount'>;
  readonly presence: Pick<AgentPresenceBroadcaster, 'getPresenceMap' | 'clearPresence'>;
  readonly unloadResident: (path: DocumentPath) => Promise<void>;
  readonly removedDocs: Pick<RecentlyRemovedDocs, 'entries' | 'delete'>;
  readonly resetSettings: (() => Promise<void>) | undefined;
}

export interface TestHookDeps {
  readonly contentDir: string;
  readonly runtime: Pick<BrainRuntime, 'hocuspocus' | 'cc1Broadcaster'>;
  readonly settleLinks: () => Promise<void>;
  readonly opened: () => Promise<boolean>;
  readonly files: Pick<LocalFileSync, 'reconcile' | 'forgetDisplacedVersionsForTest'>;
  readonly settleProjection: (budgetMs: number) => Promise<ProjectionVerdict>;
  readonly admitOrigin: (
    origin: string,
    method: string,
    host: string | undefined,
  ) => OriginAdmission;
  readonly serverReset: ServerResetDeps;
}

export interface ServerResetResidue {
  readonly loadedDocuments: readonly string[];
  readonly clientConnections: number;
  readonly agentSessions: number;
  readonly agentPresence: readonly string[];
  readonly staleExternalWrites: readonly string[];
  readonly removedDocuments: readonly string[];
}

const RESET_SCOPES = ['document', 'server', 'presence'] as const;

type ResetScope = (typeof RESET_SCOPES)[number];

function isResetScope(value: string): value is ResetScope {
  return (RESET_SCOPES as readonly string[]).includes(value);
}

export type TestHooks = (request: Request) => Promise<Response | undefined>;

export function mountTestHooks(input: {
  readonly enabled: boolean;
  readonly stateRoot: string;
  readonly contentDir: string;
  readonly create: () => TestHooks;
}): TestHooks | undefined {
  if (!input.enabled) return undefined;
  if (isInsideLocalHostSandbox(input.stateRoot, input.contentDir)) return input.create();
  getLogger('local-folder-host').warn(
    { contentDir: input.contentDir },
    'Test hooks are not mounted because the folder is not inside a test sandbox',
  );
  return undefined;
}

function ok(body: object = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: jsonResponseHeaders() });
}

function invalid(title: string, detail?: string): Response {
  return problemResponse(400, 'urn:openknowledge:error:invalid-request', title, { detail });
}

type ResetPhase = 'before-truncate' | 'after-truncate';

function isUnusablePath(error: unknown): error is Error {
  return (
    error instanceof NestedBrainScopeError ||
    (error instanceof Error && error.message.startsWith('Invalid document name'))
  );
}

export function createTestHooks(deps: TestHookDeps): TestHooks {
  const { contentDir, runtime, opened, files, settleProjection, admitOrigin, serverReset } = deps;
  const log = getLogger('local-folder-test-hooks');

  function unsettled(
    documentPath: string,
    phase: ResetPhase,
    title: string,
    reason: string,
  ): Response {
    log.warn(
      { documentPath, phase, reason },
      'The test reset refused, because the folder projection did not report settled',
    );
    return problemResponse(500, 'urn:openknowledge:error:internal', title, {
      detail: `The folder projection did not report settled while resetting ${documentPath}: ${reason}.`,
    });
  }

  function openFailed(): Response {
    const refusal = BrainOpenRefusal.failed();
    return problemResponse(503, refusal.failureClass().type, refusal.message, {
      detail: refusal.data.detail,
    });
  }

  function threw(documentPath: string, phase: ResetPhase, error: unknown): Response {
    log.error({ err: error, documentPath, phase }, 'The test reset failed');
    return problemResponse(
      500,
      'urn:openknowledge:error:internal',
      phase === 'before-truncate'
        ? 'The test reset failed before it truncated the document.'
        : 'The test reset failed after it truncated the document.',
      {
        detail: `Resetting ${documentPath} failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    );
  }

  async function unload(documentPath: string): Promise<void> {
    const { hocuspocus } = runtime;
    hocuspocus.closeConnections(documentPath);
    const document = hocuspocus.documents.get(documentPath);
    if (document) await hocuspocus.unloadDocument(document);
  }

  async function resetServerState(): Promise<void> {
    const { presence, unloadResident, removedDocs, resetSettings } = serverReset;
    for (const room of Array.from(runtime.hocuspocus.documents.keys())) {
      const path = documentPathOfRoom(room);
      if (path !== undefined) await unloadResident(path);
      else if (!isSystemDoc(room)) await unload(room);
    }
    for (const agentId of Object.keys(presence.getPresenceMap())) presence.clearPresence(agentId);
    for (const [path] of removedDocs.entries()) removedDocs.delete(path);
    await resetSettings?.();
  }

  function residue(): ServerResetResidue {
    const { hocuspocus } = runtime;
    let clientConnections = 0;
    for (const document of hocuspocus.documents.values()) {
      clientConnections += document.getConnections().length;
    }
    return {
      loadedDocuments: [...hocuspocus.documents.keys()]
        .filter((documentPath) => !isSystemDoc(documentPath))
        .sort(),
      clientConnections,
      agentSessions: serverReset.sessions.liveSessionCount,
      agentPresence: Object.keys(serverReset.presence.getPresenceMap()).sort(),
      staleExternalWrites: [],
      removedDocuments: serverReset.removedDocs
        .entries()
        .map(([documentPath]) => documentPath)
        .sort(),
    };
  }

  async function settlePersistence(): Promise<ProjectionVerdict> {
    const { hocuspocus } = runtime;
    const startedAt = performance.now();
    const expired: ProjectionVerdict = {
      settled: false,
      reason: `Server persistence did not settle within ${SETTLE_BUDGET_MS} ms.`,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<ProjectionVerdict>((resolve) => {
      timer = setTimeout(() => resolve(expired), SETTLE_BUDGET_MS);
    });
    const work = async (): Promise<ProjectionVerdict> => {
      do {
        if (performance.now() - startedAt >= SETTLE_BUDGET_MS) return expired;
        const documents = Array.from(hocuspocus.documents.values());
        await Promise.all(
          documents.map(async (document) => {
            const debounceId = `onStoreDocument-${document.name}`;
            await hocuspocus.debouncer.executeNow(debounceId);
            await document.saveMutex.waitForUnlock();
          }),
        );
      } while (
        Array.from(hocuspocus.documents.values()).some((document) => {
          const debounceId = `onStoreDocument-${document.name}`;
          return (
            hocuspocus.debouncer.isDebounced(debounceId) ||
            hocuspocus.debouncer.isCurrentlyExecuting(debounceId) ||
            document.saveMutex.isLocked()
          );
        })
      );
      const remaining = SETTLE_BUDGET_MS - (performance.now() - startedAt);
      return remaining > 0 ? settleProjection(remaining) : expired;
    };
    try {
      return await Promise.race([work(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  const handlers: Readonly<
    Record<(typeof TEST_HOOK_ROUTES)[number], (url: URL, request: Request) => Promise<Response>>
  > = {
    '/api/test-reset': async (url) => {
      const scope = url.searchParams.get('scope') ?? 'document';
      if (!isResetScope(scope)) return invalid(`scope must be one of ${RESET_SCOPES.join(', ')}.`);
      if (scope === 'presence') {
        if (url.searchParams.has('documentPath'))
          return invalid(
            'documentPath cannot be combined with scope=presence: a presence-scope reset clears agent presence only.',
          );
        const { presence } = serverReset;
        for (const agentId of Object.keys(presence.getPresenceMap()))
          presence.clearPresence(agentId);
        return ok({ scope });
      }
      if (scope === 'server' && serverReset.resetSettings === undefined)
        return invalid('scope=server needs a server started with an isolated config home.');
      const requested = url.searchParams.get('documentPath') ?? 'test-doc.md';
      if (requested === '') return invalid('Invalid documentPath.', 'documentPath is empty.');
      const documentPath = storedDocumentPath(requested);
      let filePath: string;
      try {
        filePath = safeContentPath(documentPath, contentDir);
      } catch (error) {
        if (!isUnusablePath(error)) return threw(documentPath, 'before-truncate', error);
        return invalid('Invalid documentPath.', error.message);
      }
      if (!(await opened())) return openFailed();
      let phase: ResetPhase = 'before-truncate';
      try {
        if (scope === 'server') {
          const ready = await settleProjection(SETTLE_BUDGET_MS);
          if (!ready.settled)
            return unsettled(
              documentPath,
              phase,
              'The server-scope reset did not run, because the folder projection did not report settled.',
              ready.reason,
            );
          await serverReset.sessions.closeAll();
          runtime.hocuspocus.closeConnections();
        }
        await unload(documentPath);
        const unloaded = await settleProjection(SETTLE_BUDGET_MS);
        if (!unloaded.settled)
          return unsettled(
            documentPath,
            phase,
            'The test reset unloaded the document but did not truncate it, because the folder projection did not report settled.',
            unloaded.reason,
          );
        await files.forgetDisplacedVersionsForTest(scope === 'server' ? undefined : documentPath);
        await tracedWriteFile(filePath, '', 'utf-8');
        phase = 'after-truncate';
        await files.reconcile();
        const truncated = await settleProjection(SETTLE_BUDGET_MS);
        if (!truncated.settled)
          return unsettled(
            documentPath,
            phase,
            'The test reset truncated the document, but the folder projection did not report settled afterward.',
            truncated.reason,
          );
        if (scope === 'server') {
          await resetServerState();
          const cleared = await settleProjection(SETTLE_BUDGET_MS);
          if (!cleared.settled)
            return unsettled(
              documentPath,
              phase,
              'The server-scope reset unloaded every document, but the folder projection did not report settled afterward.',
              cleared.reason,
            );
        }
        runtime.cc1Broadcaster.signal('files');
      } catch (error) {
        return threw(documentPath, phase, error);
      }
      return scope === 'server' ? ok({ scope, residue: residue() }) : ok();
    },
    '/api/test-rescan-files': async () => {
      if (!(await opened())) return openFailed();
      await files.reconcile();
      runtime.cc1Broadcaster.signal('files');
      return ok();
    },
    '/api/test-rescan-backlinks': async () => {
      await deps.settleLinks();
      return ok();
    },
    '/api/test-settle': async () => {
      if (!(await opened())) return openFailed();
      const settled = await settlePersistence();
      if (!settled.settled)
        return problemResponse(
          500,
          'urn:openknowledge:error:internal',
          'The server persistence did not settle.',
          { detail: settled.reason },
        );
      return ok();
    },
  };

  return async (request) => {
    const url = new URL(request.url);
    const route = matchTestHookRoute(url.pathname);
    if (route === undefined) return undefined;
    const origin = request.headers.get('origin');
    const admission = origin === null ? undefined : admitOrigin(origin, request.method, url.host);
    if (admission !== undefined && !admission.admitted)
      return problemResponse(403, 'urn:openknowledge:error:invalid-origin', 'Origin not allowed.', {
        detail: admission.detail,
      });
    if (request.method !== 'POST')
      return problemResponse(
        405,
        'urn:openknowledge:error:method-not-allowed',
        'Method not allowed.',
        { headers: { allow: 'POST' } },
      );
    const handler = handlers[route];
    try {
      return await handler(url, request);
    } catch (error) {
      log.error({ err: error, path: url.pathname }, 'A test hook failed');
      return problemResponse(500, 'urn:openknowledge:error:internal', 'Internal server error.');
    }
  };
}
