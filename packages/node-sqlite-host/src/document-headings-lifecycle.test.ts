import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const PAGE = '# Notes\n\n## Plan\n\nBody.\n';
const HEADINGS = [
  { level: 1, text: 'Notes', slug: 'notes' },
  { level: 2, text: 'Plan', slug: 'plan' },
];

async function bootWithPage() {
  const rig = await bootFolderHostRig({ 'notes.md': PAGE });
  onTestFinished(() => rig.close());
  await rig.host.opening;
  await rig.host.localBrain.files.reconcile();
  return rig.host;
}

function collaborate(host: LocalFolderHost, name: string, document: Y.Doc): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve();
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    onTestFinished(() => provider.destroy());
  });
}

async function get(host: LocalFolderHost, route: string) {
  const response = await fetch(`${host.url}/v1/brains/local/documents/${route}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function documentIdOf(host: LocalFolderHost, path: string): Promise<string> {
  const { status, body } = await get(host, `lookup?${new URLSearchParams({ path })}`);
  expect(status, JSON.stringify(body)).toBe(200);
  return String(body.id);
}

function content(host: LocalFolderHost, id: string) {
  return get(host, `${encodeURIComponent(id)}/content`);
}

function headings(host: LocalFolderHost, id: string) {
  return get(host, `${encodeURIComponent(id)}/headings`);
}

type Extension = LocalFolderHost['runtime']['hocuspocus']['configuration']['extensions'][number];

function holdUnload(host: LocalFolderHost, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const extension: Extension = {
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== documentPath) return;
      reached.resolve();
      await release.promise;
    },
  };
  const extensions = host.runtime.hocuspocus.configuration.extensions;
  extensions.push(extension);
  onTestFinished(() => {
    release.resolve();
    extensions.splice(extensions.indexOf(extension), 1);
  });
  return { reached: reached.promise, release: () => release.resolve() };
}

async function untilUnloadHeld(
  reached: Promise<void>,
  answered: Promise<Response>,
  documentPath: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    reached.then(() => ({ kind: 'reached' }) as const),
    answered.then(
      (response) => ({ kind: 'answered', response }) as const,
      (error: unknown) => ({ kind: 'failed', error }) as const,
    ),
    new Promise<{ readonly kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), 10_000);
    }),
  ]).finally(() => clearTimeout(timer));
  switch (first.kind) {
    case 'reached':
      return;
    case 'answered':
      throw new Error(
        `The retire request answered ${first.response.status} ${await first.response.clone().text()} before ${documentPath} reached its unload`,
      );
    case 'failed':
      throw new Error(`The retire request failed before ${documentPath} reached its unload`, {
        cause: first.error,
      });
    case 'timeout':
      throw new Error(`${documentPath} did not reach its unload within 10 s`);
  }
}

function residentStatus(host: LocalFolderHost, name: string): unknown {
  return host.runtime.hocuspocus.documents.get(name)?.getMap('lifecycle').get('status');
}

test.each(['renamed', 'deleted-upstream'])(
  'a live page a collaboration client marks %s still lists its headings',
  async (status) => {
    const host = await bootWithPage();
    const id = await documentIdOf(host, 'notes.md');
    const client = new Y.Doc();
    await collaborate(host, 'notes.md', client);
    client.getMap('lifecycle').set('status', status);
    await expect.poll(() => residentStatus(host, 'notes.md'), { timeout: 5_000 }).toBe(status);

    expect(await headings(host, id)).toEqual({
      status: 200,
      body: {
        document: expect.objectContaining({ id, path: 'notes.md' }),
        items: HEADINGS,
        nextCursor: null,
      },
    });
  },
);

test.each([
  {
    removal: 'renamed',
    request: { method: 'POST', action: '/move', body: { path: 'renamed.md' } },
    retiredTo: 'renamed.md',
  },
  {
    removal: 'deleted-upstream',
    request: { method: 'DELETE', action: '', body: undefined },
    retiredTo: null,
  },
])(
  'a page the server retires as $removal lists headings by its ID exactly while its content reads by that ID',
  async ({ removal, request, retiredTo }) => {
    const host = await bootWithPage();
    const id = await documentIdOf(host, 'notes.md');
    await collaborate(host, 'notes.md', new Y.Doc());
    const unload = holdUnload(host, 'notes.md');

    const answered = fetch(
      `${host.url}/v1/brains/local/documents/${encodeURIComponent(id)}${request.action}`,
      {
        method: request.method,
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      },
    );
    onTestFinished(async () => {
      unload.release();
      await (await answered).body?.cancel();
    });
    await untilUnloadHeld(unload.reached, answered, 'notes.md');
    expect(residentStatus(host, 'notes.md')).toBe(removal);

    const held = await content(host, id);
    expect(held.status).toBe(retiredTo === null ? 404 : 200);
    expect(await headings(host, id)).toMatchObject(
      held.status === 200
        ? { status: 200, body: { items: HEADINGS, nextCursor: null } }
        : { status: 404, body: { code: 'NOT_FOUND' } },
    );
    unload.release();
    expect((await answered).status).toBe(200);
    expect(await get(host, 'content?path=notes.md')).toMatchObject({ status: 404 });
    expect(await headings(host, id)).toEqual(
      retiredTo === null
        ? { status: 404, body: expect.objectContaining({ code: 'NOT_FOUND' }) }
        : {
            status: 200,
            body: {
              document: expect.objectContaining({ id, path: retiredTo }),
              items: HEADINGS,
              nextCursor: null,
            },
          },
    );
  },
);

test('a page open in the editor but never saved is no document yet, so its path reads as not found', async () => {
  const host = await bootWithPage();
  await collaborate(host, 'fresh.md', new Y.Doc());
  expect(host.runtime.hocuspocus.documents.has('fresh.md')).toBe(true);
  expect(
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('fresh.md')),
  ).toBeUndefined();

  expect(await get(host, 'content?path=fresh.md')).toMatchObject({
    status: 404,
    body: { code: 'NOT_FOUND' },
  });
  expect(await get(host, 'lookup?path=fresh.md')).toMatchObject({
    status: 404,
    body: { code: 'NOT_FOUND' },
  });
});
