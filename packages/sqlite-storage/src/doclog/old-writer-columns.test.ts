import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  DocMutationAttribution,
  WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealFixture,
} from './seal.test-helper.ts';

const ADA = 'usr_ada000000001';
const CLAUDE: WriterActor = {
  principalId: ADA,
  clientId: 'client-claude',
  connectionType: 'local_mcp',
  sessionId: 'chat-1',
  sessionName: 'Claude Code',
};
const DELEGATED: DocMutationAttribution = {
  actor: 'agent-claude-code',
  onBehalfOf: ADA,
  session: 'run-1',
  summary: undefined,
  writer: CLAUDE,
};

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

test('a new page update stores its recorded writer, while the retry cache keeps the command principal', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('notes.md'), DELEGATED);
  await appendEdit(
    fixture,
    doc,
    (source) => {
      source.getText('source').insert(0, 'hello');
    },
    { actor: 'agent-claude-code', onBehalfOf: ADA, session: 'run-1', writer: CLAUDE },
  );

  expect(
    (
      await fixture.db.query(
        `SELECT session, principal_id, actor_client_id, actor_connection_type,
           actor_session_id, actor_session_name FROM doc_updates WHERE doc_id = ?`,
        [doc.docId],
      )
    ).rows,
  ).toEqual([
    {
      session: 'run-1',
      principal_id: ADA,
      actor_client_id: 'client-claude',
      actor_connection_type: 'local_mcp',
      actor_session_id: 'chat-1',
      actor_session_name: 'Claude Code',
    },
  ]);
  expect(
    (
      await fixture.db.query('SELECT principal, session FROM recent_writes WHERE doc_id = ?', [
        doc.docId,
      ])
    ).rows,
  ).toEqual([{ principal: ADA, session: 'run-1' }]);
});
