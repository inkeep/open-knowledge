import type { Document } from '@hocuspocus/server';
import { expect, test } from 'vitest';
import type * as Y from 'yjs';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { liveDocument } from '../brain-asset-reference.test-helper.ts';
import { ConcurrentOverwriteRefusedError } from '../concurrent-overwrite-refused-error.ts';
import { RebuildBusyError, StaleDocumentLoadError } from '../document-admission.ts';
import { QuarantinedPageOpenError } from '../resident-limit.ts';
import {
  type BrainCapacityReader,
  type BrainCapacitySnapshot,
  BrainStorageFullError,
  StorageLimitReachedError,
} from '../storage/brain-capacity.ts';
import { QUARANTINED_PAGE_DETAIL, QuarantinedDocumentError } from '../storage/providers.ts';
import { createBrainAssetLinksPublicApi } from './asset-links.ts';
import { brainAuthorization } from './brain-authorization.test-helper.ts';

const LINKED = '![x](/notes/beach.png)\n';
const RELINKED = '![x](/notes/dusk.png)\n';

const editor: BrainActionAccess = { require: async () => ({ assertCurrent: () => {} }) };

function brainWithReplacedPage(
  replaced: string,
  refuse: () => Error = () => new StaleDocumentLoadError(),
) {
  const documents = new Map<string, Document>([
    ['a.md', liveDocument(LINKED)],
    ['b.md', liveDocument(LINKED)],
  ]);
  const refusals: unknown[] = [];
  const getSession = async (documentPath: string) => {
    if (documentPath === replaced) {
      const refusal = refuse();
      refusals.push(refusal);
      throw refusal;
    }
    return { dc: { document: documents.get(documentPath) } };
  };
  const application = {
    documentReadService: {
      readDoc: async () => ({ ok: true, content: LINKED, docExt: '.md', lifecycle: null }),
    },
    docRegistry: {
      folderGraph: () => [
        {
          path: '',
          childFolders: [],
          docs: [],
          assets: [
            {
              path: 'notes/beach.png',
              ext: '.png',
              byteLength: 1,
              updatedAt: 0,
              contentModifiedAt: 0,
            },
          ],
        },
      ],
    },
    sessionManager: {
      getSession,
      withSessions: <T>(operation: (open: typeof getSession) => Promise<T>) =>
        operation(getSession),
    },
    writeContent: async (
      session: { dc: { document: Y.Doc } },
      _documentPath: string,
      _attribution: unknown,
      mutate: (document: Y.Doc) => void,
    ) => {
      mutate(session.dc.document);
    },
    signal: () => {},
    hocuspocus: { documents, loadingDocuments: new Map() },
  } as unknown as BrainApplication;
  return { application, documents, refusals };
}

function rewrite(
  application: BrainApplication,
  capacity?: BrainCapacityReader,
  headers: Record<string, string> = {},
  folderSync?: Parameters<typeof createBrainAssetLinksPublicApi>[0]['folderSync'],
) {
  const serve = createBrainAssetLinksPublicApi({
    projectId: 'local',
    application,
    ...(capacity === undefined ? {} : { capacity }),
    ...(folderSync === undefined ? {} : { folderSync }),
    authorize: async () => ({
      outcome: 'resolved',
      context: {
        workspaceId: 'local',
        actor: { kind: 'principal', id: 'person' },
        actionAccess: editor,
      },
      getAuthorization: brainAuthorization('editor'),
    }),
  });
  return serve(
    new Request('https://project.example/v1/brains/local/asset-links/rewrite', {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        fromPath: 'notes/beach.png',
        toPath: 'notes/dusk.png',
        documentPaths: ['a.md', 'b.md'],
      }),
    }),
  );
}

test.each([
  ['an earlier page lifetime', StaleDocumentLoadError, () => new StaleDocumentLoadError()],
  ['another large page loading', RebuildBusyError, () => new RebuildBusyError('b.md')],
] as const)(
  'a rewrite whose page open is refused for %s answers busy and retryable with the pages it already rewrote',
  async (_why, kind, refuse) => {
    const { application, documents, refusals } = brainWithReplacedPage('b.md', refuse);

    const response = await rewrite(application);

    expect(refusals).toEqual([expect.any(kind)]);
    expect(documents.get('a.md')?.getText('source').toString()).toBe(RELINKED);
    expect(documents.get('b.md')?.getText('source').toString()).toBe(LINKED);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      data: { rewrittenDocs: [{ path: 'a.md', rewrites: 1 }], failedDoc: 'b.md' },
    });
  },
);

test('a rewrite stopped at a page refused after rebuild crashes says so, not that the page is over a size limit', async () => {
  const { application } = brainWithReplacedPage('b.md', () => new QuarantinedPageOpenError('b.md'));

  const response = await rewrite(application);
  const body = (await response.json()) as {
    code: string;
    message: string;
    data: { failedDoc?: string };
  };

  expect(response.status).toBe(413);
  expect(body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', data: { failedDoc: 'b.md' } });
  expect(body.message).toContain(QUARANTINED_PAGE_DETAIL);
  expect(body.message).not.toContain('512 KiB');
});

test('a rewrite whose write to a quarantined page is refused says so, not that the edit is too large', async () => {
  const { application } = brainWithReplacedPage('none');
  const refusing = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      if (documentPath === 'b.md') throw new QuarantinedDocumentError();
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } as BrainApplication;

  const body = (await (await rewrite(refusing)).json()) as {
    code: string;
    message: string;
    data: { failedDoc?: string };
  };

  expect(body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', data: { failedDoc: 'b.md' } });
  expect(body.message).toContain(QUARANTINED_PAGE_DETAIL);
});

test('a rewrite stopped by a concurrent overwrite of one page answers a retryable refusal naming that page', async () => {
  const { application } = brainWithReplacedPage('none');
  const refusing = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      if (documentPath === 'b.md') throw new ConcurrentOverwriteRefusedError('b.md');
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } satisfies Pick<BrainApplication, 'writeContent'> as BrainApplication;

  const response = await rewrite(refusing);

  expect(response.status).toBe(409);
  expect(response.headers.get('retry-after')).toBe('3');
  expect(await response.json()).toMatchObject({
    code: 'CONCURRENT_OVERWRITE_REFUSED',
    data: { rewrittenDocs: [{ path: 'a.md', rewrites: 1 }], failedDoc: 'b.md' },
  });
});

test('a rewrite stopped by the workspace storage limit answers STORAGE_LIMIT_REACHED beside the pages it rewrote', async () => {
  const { application } = brainWithReplacedPage('none');
  const refusing = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      if (documentPath === 'b.md') throw new StorageLimitReachedError('documentStorage');
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } satisfies Pick<BrainApplication, 'writeContent'> as BrainApplication;

  const response = await rewrite(refusing);

  expect(response.status).toBe(507);
  expect(await response.json()).toMatchObject({
    code: 'STORAGE_LIMIT_REACHED',
    data: { rewrittenDocs: [{ path: 'a.md', rewrites: 1 }], failedDoc: 'b.md' },
  });
});

test('a rewrite stopped by a full brain answers 507 STORAGE_FULL with the pages it rewrote and the figures', async () => {
  const full: BrainCapacitySnapshot = {
    bytes: 960_000,
    limitBytes: 1_000_000,
    ratio: 0.96,
    state: 'exhausted',
    sampledAt: 0,
  };
  const { application } = brainWithReplacedPage('none');
  const refusing = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      if (documentPath === 'b.md') throw new BrainStorageFullError('agent-write', full);
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } satisfies Pick<BrainApplication, 'writeContent'> as BrainApplication;
  const message =
    'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.';

  const response = await rewrite(refusing, { snapshot: () => full });

  expect(response.status).toBe(507);
  expect(await response.json()).toStrictEqual({
    code: 'STORAGE_FULL',
    message,
    data: {
      rewrittenDocs: [{ path: 'a.md', rewrites: 1 }],
      failedDoc: 'b.md',
      capacity: {
        state: 'full',
        usedBytes: 960_000,
        stopBytes: 950_000,
        resumeBelowBytes: 920_000,
        message,
      },
    },
  });
});

test('a rewrite credits every page it rewrites to the person who asked and the connection they asked through', async () => {
  const { application } = brainWithReplacedPage('none');
  const credited: unknown[] = [];
  const recording = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      credited.push((attribution as { readonly writer?: unknown }).writer);
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } as BrainApplication;

  const response = await rewrite(recording, undefined, {
    'openknowledge-connection-type': 'cli',
    'openknowledge-session-id': 'run-7',
    'openknowledge-session-name': 'nightly',
  });

  expect(response.status).toBe(200);
  const writer = {
    principalId: 'person',
    clientId: null,
    connectionType: 'cli',
    sessionId: 'run-7',
    sessionName: 'nightly',
  };
  expect(credited).toEqual([writer, writer]);
});

function recordingWrites() {
  const { application } = brainWithReplacedPage('none');
  const credited: { actor: string; writer?: unknown }[] = [];
  const recording = {
    ...application,
    writeContent: async (...[session, documentPath, attribution, mutate]) => {
      const { actor, writer } = attribution as { actor: string; writer?: unknown };
      credited.push({ actor, writer });
      return application.writeContent(session, documentPath, attribution, mutate);
    },
  } as BrainApplication;
  return { recording, credited };
}

test('a rewrite a bound folder sync daemon asks for is stored as folder sync under its binding', async () => {
  const { recording, credited } = recordingWrites();

  const classified: { userAgent: string | null; principalId: string | undefined }[] = [];
  const response = await rewrite(
    recording,
    undefined,
    { 'user-agent': 'open-knowledge-daemon/1.0' },
    {
      classify: async (headers, principalId) => {
        classified.push({ userAgent: headers.get('user-agent'), principalId });
        return {
          purpose: 'daemon-folder-sync',
          protocol: 1,
          bindingId: 'fsb_binding000001',
          incarnationId: 'incarnation-1',
        } as never;
      },
      refusal: () => undefined,
    },
  );

  expect(response.status).toBe(200);
  expect(classified).toEqual([{ userAgent: 'open-knowledge-daemon/1.0', principalId: 'person' }]);
  expect(credited.map((entry) => entry.writer)).toEqual([
    {
      principalId: 'person',
      clientId: null,
      connectionType: 'folder_sync',
      sessionId: 'fsb_binding000001',
      sessionName: null,
    },
    {
      principalId: 'person',
      clientId: null,
      connectionType: 'folder_sync',
      sessionId: 'fsb_binding000001',
      sessionName: null,
    },
  ]);
});

test('a rewrite a folder sync client may not make is refused before any page is written', async () => {
  const { recording, credited } = recordingWrites();

  const response = await rewrite(
    recording,
    undefined,
    {},
    {
      classify: async () => ({ purpose: 'daemon-legacy', reason: 'binding-revoked' }) as never,
      refusal: () => 'binding-revoked' as never,
    },
  );

  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(credited).toEqual([]);
});
