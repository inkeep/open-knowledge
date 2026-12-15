import { Document } from '@hocuspocus/server';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { writeBrainContent } from './brain-application.ts';
import type { AgentDirectWrite } from './storage/providers.ts';

test('a staged agent write edits a bare named copy of the page, not a second collaboration document', async () => {
  const live = new Document('notes');
  live.getText('source').insert(0, 'Page body\n');
  const edited: string[] = [];
  const persistence = {
    captureAgentWrite: async (write: AgentDirectWrite) => {
      const stage = write.createStage?.();
      if (!stage) throw new Error('no stage factory');
      Y.applyUpdateV2(stage, Y.encodeStateAsUpdateV2(write.document));
      expect(stage).not.toBeInstanceOf(Document);
      write.mutate(stage, { admit() {} });
      edited.push(stage.getText('source').toString());
    },
  };

  await writeBrainContent(
    persistence,
    { dc: { document: live }, origin: {} },
    storedDocumentPath('notes.md'),
    { actor: 'agent', session: 'session', summary: undefined },
    (document) => {
      expect(document.name).toBe('notes.md');
      document.getText('source').insert(0, 'Staged ');
    },
  );

  expect(edited).toEqual(['Staged Page body\n']);
  expect(live.getText('source').toString()).toBe('Page body\n');
  live.destroy();
});
