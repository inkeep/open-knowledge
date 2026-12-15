import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { destroyCollaborationProvider } from '../managed-collaboration-provider';
import { summaryOnDemand } from './page-summary-loader';

const sockets: HocuspocusProviderWebsocket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
});

function openPage(source: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1/collab',
    autoConnect: false,
  });
  sockets.push(websocketProvider);
  return new HocuspocusProvider({ name: 'notes/roadmap', document, websocketProvider });
}

describe('summaryOnDemand', () => {
  test('a page closed while its summary loads keeps its authored title and description', async () => {
    const provider = openPage(
      '---\ntitle: Quarterly roadmap\ndescription: What ships next quarter.\n---\n\nBody text.\n',
    );

    const summary = summaryOnDemand(provider, null, 'notes/roadmap', 'Untitled', (id) => id);
    destroyCollaborationProvider(provider);

    expect(await summary).toEqual({
      title: 'Quarterly roadmap',
      description: 'What ships next quarter.',
    });
  });
});
