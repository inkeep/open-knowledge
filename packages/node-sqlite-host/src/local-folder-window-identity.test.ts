import { randomUUID } from 'node:crypto';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type HocuspocusAuthToken, loadPrincipal } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  bootFolderHostRig,
  type DocumentHistory,
  documentHistory,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

function openPage(host: LocalFolderHost, name: string, token: HocuspocusAuthToken) {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name,
    document,
    token: JSON.stringify({ ...token, clientConnectionType: 'browser' }),
  });
  onTestFinished(() => provider.destroy());
  return new Promise<Y.Doc>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    provider.on('synced', () => {
      clearTimeout(timer);
      resolve(document);
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      clearTimeout(timer);
      reject(new Error(`${name} was refused: ${reason}`));
    });
  });
}

function editors(history: DocumentHistory): (string | null)[] {
  return history.versions.flatMap((version) =>
    version.contributors.map((contributor) => contributor.userId),
  );
}

function addedSince(
  before: readonly (string | null)[],
  after: readonly (string | null)[],
): (string | null)[] {
  const unmatched = [...before];
  return after.filter((id) => {
    const index = unmatched.indexOf(id);
    if (index === -1) return true;
    unmatched.splice(index, 1);
    return false;
  });
}

test.each([
  { page: 'notes.md', described: 'a page that exists', exists: true },
  { page: 'fresh.md', described: 'a page that has no document yet', exists: false },
])(
  'an edit a window types into $described is stored under the person the window names',
  async ({ page, exists }) => {
    const rig = await bootFolderHostRig({ 'notes.md': '# Notes\n' });
    onTestFinished(() => rig.close());
    const principal = await loadPrincipal(rig.folder);
    const tabSessionId = randomUUID();
    const document = await openPage(rig.host, page, {
      principalId: principal.id,
      tabSessionId,
      collaborationRoleHint: 'page',
    });
    const importedBy = editors(await documentHistory(rig.host, page));
    expect(
      rig.host.localBrain.storage.docRegistry.idForPath(storedDocumentPath(page)) !== undefined,
    ).toBe(exists);

    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Typed in a window.')]);
    document.getXmlFragment('default').push([paragraph]);

    await expect
      .poll(async () => editors(await documentHistory(rig.host, page)).length, {
        timeout: 10_000,
        interval: 100,
      })
      .toBeGreaterThan(importedBy.length);
    expect(addedSince(importedBy, editors(await documentHistory(rig.host, page)))).toEqual([
      principal.id,
    ]);
  },
);
