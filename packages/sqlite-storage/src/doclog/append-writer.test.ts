import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { appendLogUpdate } from './append.ts';
import {
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';
import { MissingWriterPrincipalError } from './writer-columns.ts';

let fixture: SealFixture;
let doc: SealDoc;

beforeEach(async () => {
  fixture = await openSealFixture();
  doc = await createSealDoc(fixture, storedDocumentPath('writer.md'));
});

afterEach(() => {
  doc.source.destroy();
  fixture.close();
});

async function stored() {
  return fixture.db.transaction((tx) =>
    tx.query<{
      principal_id: string | null;
      actor_client_id: string | null;
      actor_connection_type: string | null;
      actor_session_id: string | null;
      actor_session_name: string | null;
    }>(
      'SELECT principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name FROM doc_updates WHERE doc_id = ? ORDER BY seq',
      [doc.docId],
    ),
  );
}

test('an update stores the five writer values beside its session, and nulls when none were resolved', async () => {
  await fixture.db.transaction((tx) => {
    const row = {
      docId: doc.docId,
      epoch: doc.epoch,
      bytes: new Uint8Array([1]),
      principal: 'person',
      actor: 'agent-claude-code',
      session: 'mcp-t3',
      brainId: fixture.brainId,
      actorTimestamp: 1,
      summary: null,
    };
    appendLogUpdate(tx, {
      ...row,
      writer: {
        principalId: 'person',
        clientId: 'ok-desktop',
        connectionType: 'desktop_acp_mcp',
        sessionId: 't3',
        sessionName: 'Claude Code',
      },
    });
    appendLogUpdate(tx, { ...row, actorTimestamp: 2 });
  });
  expect((await stored()).rows).toEqual([
    {
      principal_id: 'person',
      actor_client_id: 'ok-desktop',
      actor_connection_type: 'desktop_acp_mcp',
      actor_session_id: 't3',
      actor_session_name: 'Claude Code',
    },
    {
      principal_id: null,
      actor_client_id: null,
      actor_connection_type: null,
      actor_session_id: null,
      actor_session_name: null,
    },
  ]);
});

test.each([[''], ['   ']])(
  'an update whose writer names no person (%j) is refused and stores nothing',
  async (principalId) => {
    await expect(
      fixture.db.transaction((tx) => {
        appendLogUpdate(tx, {
          docId: doc.docId,
          epoch: doc.epoch,
          bytes: new Uint8Array([1]),
          principal: 'person',
          session: 'mcp-t3',
          brainId: fixture.brainId,
          actorTimestamp: 1,
          summary: null,
          writer: {
            principalId,
            clientId: 'ok-desktop',
            connectionType: 'cli',
            sessionId: null,
            sessionName: null,
          },
        });
      }),
    ).rejects.toThrow(MissingWriterPrincipalError);
    expect((await stored()).rows).toEqual([]);
  },
);
