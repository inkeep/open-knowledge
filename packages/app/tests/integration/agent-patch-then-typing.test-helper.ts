import { expect } from 'vitest';
import * as Y from 'yjs';
import {
  agentPatch,
  agentWriteMd,
  assertBridgeInvariant,
  type BrainApiBase,
  createTestClients,
  pollUntil,
  serializeFragment,
  type TestClient,
  type TestServer,
} from './test-harness';

const STEP_TIMEOUT_MS = 15_000;

export const PATCH_THEN_TYPING_LINES = [
  'M0-echo hotel echo',
  'M1-foxtrot delta',
  'M2-alpha delta',
  'M3-golf hotel',
] as const;

function typeParagraph(client: TestClient, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  content.applyDelta([{ insert: text }]);
  paragraph.insert(0, [content]);
  client.fragment.push([paragraph]);
}

function markerLines(markdown: string): string[] {
  return markdown.split('\n').filter((line) => line.startsWith('M'));
}

async function untilEveryClientSees(clients: TestClient[], line: string): Promise<void> {
  await pollUntil(
    () =>
      clients.every(
        (client) =>
          markerLines(client.ytext.toString()).includes(line) &&
          markerLines(serializeFragment(client.fragment)).includes(line),
      ),
    STEP_TIMEOUT_MS,
    50,
    `every client to hold the line ${JSON.stringify(line)}`,
  );
}

export async function typeAfterAnAgentPatchShortensAnEarlierLine(
  base: BrainApiBase | TestServer,
  port: number,
  documentPath: string,
): Promise<void> {
  const clients = await createTestClients(port, {
    count: 2,
    documentPath,
    perClientOptions: { skipInvariantWatcher: true, resetOnCleanup: false },
  });
  try {
    const [typist] = clients;
    await agentWriteMd(base, 'M0-echo hotel alpha\n', { documentPath, position: 'append' });
    await untilEveryClientSees(clients, 'M0-echo hotel alpha');
    typeParagraph(typist, 'M1-foxtrot delta');
    await untilEveryClientSees(clients, 'M1-foxtrot delta');
    typeParagraph(typist, 'M2-alpha delta');
    await untilEveryClientSees(clients, 'M2-alpha delta');

    expect(await agentPatch(base, 'alpha', 'echo', documentPath, { occurrence: 1 })).toEqual({
      ok: true,
    });
    await untilEveryClientSees(clients, 'M0-echo hotel echo');

    typeParagraph(typist, 'M3-golf hotel');
    await pollUntil(
      () =>
        clients.every(
          (client) =>
            client.ytext.toString().includes('M3-golf hotel') &&
            serializeFragment(client.fragment).includes('M3-golf hotel'),
        ) && clients.every((client) => client.ytext.toString() === clients[0].ytext.toString()),
      STEP_TIMEOUT_MS,
      50,
      'every client to receive the paragraph typed after the patch',
    );

    for (const client of clients) {
      expect(markerLines(client.ytext.toString())).toEqual([...PATCH_THEN_TYPING_LINES]);
      expect(markerLines(serializeFragment(client.fragment))).toEqual([...PATCH_THEN_TYPING_LINES]);
      assertBridgeInvariant(client.ytext, client.fragment);
    }
  } finally {
    await Promise.all(clients.map((client) => client.cleanup()));
  }
}
