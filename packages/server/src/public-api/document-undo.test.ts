import { randomUUID } from 'node:crypto';
import { Hocuspocus } from '@hocuspocus/server';
import type { DocumentCapabilityInputs } from '@inkeep/openknowledge-core/public-api/capabilities';
import { ORPCError } from '@orpc/server';
import { expect, onTestFinished, test } from 'vitest';
import { AgentSessionManager, DocumentClosingError } from '../agent-sessions.ts';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { undoBrainDocument } from '../brain-undo.ts';
import { localDocExtensions } from '../local-doc-extensions.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import { createBrainDocumentsPublicApi } from './documents.ts';

const ORIGIN = 'https://project.example';
const NOTES_ID = parseDocId('doc_01m7p56r9wf3jtg6dpvx1etd73');
const AT = '2026-12-10T00:00:00.000Z';

function actionAccess(require: BrainActionAccess['require']): BrainActionAccess {
  return { permission: 'can_edit', require, requireView: require };
}

interface Refusal {
  readonly refusal: string;
  readonly status: number;
  readonly committed?: false;
  readonly admitDocument?: () => Promise<never>;
  readonly actionAccess?: BrainActionAccess;
  readonly captureUndoWrite?: () => Promise<boolean>;
  readonly registeredId?: DocId;
}

const refusals: readonly Refusal[] = [
  {
    refusal: 'a closing document',
    status: 429,
    admitDocument: () => Promise.reject(new DocumentClosingError('notes')),
  },
  {
    refusal: 'its authority check',
    status: 403,
    actionAccess: actionAccess(() =>
      Promise.reject(
        new ORPCError('FORBIDDEN', { message: 'Refused.', cause: new Error('denied') }),
      ),
    ),
  },
  {
    refusal: 'its authority going stale before the undo runs',
    status: 503,
    actionAccess: actionAccess(async () => ({
      assertCurrent() {
        throw new ORPCError('SERVICE_UNAVAILABLE', {
          message: 'Retry shortly.',
          data: { reason: 'stale' },
        });
      },
    })),
  },
  {
    refusal: 'a storage refusal before the undo runs',
    status: 500,
    captureUndoWrite: () => Promise.reject(new Error('The append segment is parked.')),
  },
  {
    refusal: 'its document being replaced under the same name',
    status: 429,
    registeredId: parseDocId('doc_01m7p56r9wf3jtg6dpvx1etd74'),
  },
];

async function undoFixture({
  admitDocument,
  actionAccess: refusingAccess,
  captureUndoWrite,
  registeredId,
  documentCapabilityInputs,
}: Omit<Refusal, 'refusal' | 'status' | 'committed'> & {
  readonly documentCapabilityInputs?: () => Promise<DocumentCapabilityInputs>;
} = {}) {
  const hocuspocus = new Hocuspocus({ quiet: true });
  const sessionManager = new AgentSessionManager(hocuspocus, { minEvictableIdleMs: 0 });
  onTestFinished(async () => {
    await sessionManager.closeAll();
    await Promise.all(
      [...hocuspocus.documents.values()].map((doc) => hocuspocus.unloadDocument(doc)),
    );
  });
  const session = await sessionManager.getSession('notes', 'agent-1');
  const { document } = session.dc;
  const source = document.getText('source');
  source.insert(0, 'kept');
  document.transact(() => source.insert(source.length, ' undone'), session.origin);
  let refusing = true;
  const application = {
    sessionManager,
    undoDocument: (
      ...[request, attribution, access, handler]: Parameters<BrainApplication['undoDocument']>
    ) =>
      undoBrainDocument(
        {
          docExtensions: localDocExtensions,
          sessionManager,
          persistence: refusing && captureUndoWrite !== undefined ? { captureUndoWrite } : {},
          docRegistry: {
            resolveDocSpelling: () => undefined,
            idForName: (name: string) =>
              name === 'notes' ? (refusing ? (registeredId ?? NOTES_ID) : NOTES_ID) : undefined,
          },
          ...(refusing && admitDocument !== undefined ? { admitDocument } : {}),
        },
        request,
        attribution,
        refusing && refusingAccess !== undefined ? refusingAccess : access,
        handler,
      ),
  } as unknown as BrainApplication;
  const handler = createBrainDocumentsPublicApi({
    docExtensions: localDocExtensions,
    projectId: 'local',
    documents: {
      exists: (name) => name === 'notes',
      readDoc: async () => ({ ok: false, reason: 'not-found' }),
    },
    registry: {
      list: () => ['notes'],
      idForName: (name) => (name === 'notes' ? NOTES_ID : undefined),
      nameForId: (id) => (id === NOTES_ID ? 'notes' : undefined),
      folderGraph: () => [],
      recordedTimes: () => ({
        folders: new Map(),
        documents: new Map(),
        files: new Map(),
        links: new Map(),
      }),
    },
    documentItem: async () => ({
      kind: 'document',
      id: NOTES_ID,
      path: 'notes.md',
      title: 'notes',
      documentType: 'markdown',
      size: 0,
      version: 'e1.1',
      executable: false,
      createdAt: AT,
      updatedAt: AT,
    }),
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
      ...(documentCapabilityInputs === undefined ? {} : { documentCapabilityInputs }),
    }),
    application,
  });
  const idempotencyKey = randomUUID();
  const undo = () =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/documents/${NOTES_ID}/undo`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'agent-1', idempotencyKey }),
      }),
    );

  return {
    undo,
    source,
    clearRefusal: () => {
      refusing = false;
    },
  };
}

test.each(refusals)(
  'a keyed undo refused by $refusal before it starts frees its key, so the same key undoes once the refusal clears',
  async ({ status, committed, ...refusal }) => {
    const { undo, source, clearRefusal } = await undoFixture(refusal);

    const refused = await undo();
    expect(refused.status, await refused.clone().text()).toBe(status);
    if (committed !== undefined)
      expect(await refused.clone().json()).toMatchObject({ data: { committed } });
    expect(source.toString()).toBe('kept undone');

    clearRefusal();
    const retried = await undo();

    expect(retried.status, await retried.clone().text()).toBe(200);
    expect(await retried.json()).toMatchObject({ undoneSteps: 1, undone: true });
    expect(source.toString()).toBe('kept');
  },
);

test('an undo answers the document with what the caller can do with it', async () => {
  const { undo, source } = await undoFixture({
    documentCapabilityInputs: async () => ({
      kind: 'brain_role',
      role: 'editor',
      workspaceReadOnly: true,
    }),
  });

  const answered = await undo();

  expect(answered.status, await answered.clone().text()).toBe(200);
  expect(await answered.json()).toMatchObject({
    document: {
      id: NOTES_ID,
      capabilities: {
        edit: { allowed: false, reasons: ['workspace_read_only'] },
        comment: { allowed: false, reasons: ['workspace_read_only'] },
        share: { allowed: false, reasons: ['workspace_read_only'] },
      },
    },
    undoneSteps: 1,
  });
  expect(source.toString()).toBe('kept');
});

test('an undo whose caller lost access before it applied answers the refusal and undoes nothing', async () => {
  const { undo, source } = await undoFixture({
    documentCapabilityInputs: async () => {
      throw new ORPCError('FORBIDDEN', {
        message: 'Project access denied',
        data: { reason: 'permission', permission: 'can_view', retryable: false },
      });
    },
  });

  const refused = await undo();

  expect(refused.status, await refused.clone().text()).toBe(403);
  expect(await refused.json()).toMatchObject({ data: { reason: 'permission' } });
  expect(source.toString()).toBe('kept undone');
});
