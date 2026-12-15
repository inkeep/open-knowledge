import { expect, test } from 'vitest';
import { createBrainCollaboration } from './brain-collaboration.ts';

test('direct connections use the supplied namespace and persistence extension', async () => {
  const loaded: string[] = [];
  const server = createBrainCollaboration({
    persistence: {
      extension: {
        onLoadDocument({ documentName, document }) {
          loaded.push(documentName);
          document.getText('source').insert(0, 'Stored content');
        },
      },
    },
    canonicalizeName: (name) => name.replace(/\.md$/, ''),
    quiet: true,
  });
  try {
    const connection = await server.openDirectConnection('notes.md');
    expect(loaded).toEqual(['notes']);
    expect(connection.document.getText('source').toString()).toBe('Stored content');
    await connection.disconnect();
  } finally {
    server.closeConnections();
    await Promise.all(
      [...server.documents.values()].map((document) => server.unloadDocument(document)),
    );
  }
});
