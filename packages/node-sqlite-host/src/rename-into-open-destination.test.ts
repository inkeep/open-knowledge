import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  bootFolderHostRig,
  call,
  changeFolderOnDisk,
  documentIdOf,
  type FolderHostRig,
  writeAt,
} from './folder-host-rig.test-helper.ts';

const POLL = { timeout: 15_000, interval: 50 };
const MOVED =
  '---\ntype: memo\ntitle: Before\ndescription: Description before\ntags:\n  - maple\n  - cedar\n---\n\n# Sample\n\nThis body stays.\n';
const FRONTMATTER_PATCH = { title: 'After', description: 'Description after' };
const MOVED_AFTER_PATCH = MOVED.replace('title: Before', 'title: After').replace(
  'description: Description before',
  'description: Description after',
);

interface OpenEditor {
  readonly doc: Y.Doc;
  readonly source: Y.Text;
  readonly provider: HocuspocusProvider;
  readonly closeReasons: string[];
  close(): void;
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function awaitWithTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function openEditor(
  wsUrl: string,
  docName: string,
  reauthOnReset = false,
): Promise<OpenEditor> {
  const doc = new Y.Doc();
  const synced = Promise.withResolvers<void>();
  const closeReasons: string[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${wsUrl}/collab`,
    name: docName,
    document: doc,
    onSynced: ({ state }) => {
      if (state) synced.resolve();
    },
    onClose: ({ event }) => {
      const reason = event?.reason ?? '';
      closeReasons.push(reason);
      if (reauthOnReset && reason === 'Reset Connection') {
        void provider.onOpen(new Event('open')).catch(() => undefined);
      }
    },
  });
  const close = () => {
    provider.destroy();
    doc.destroy();
  };
  cleanups.push(close);
  await awaitWithTimeout(synced.promise, `${docName} initial sync`);
  return { doc, source: doc.getText('source'), provider, closeReasons, close };
}

async function openDestinationRig() {
  const from = `moved-${randomUUID().slice(0, 8)}`;
  const to = `${from}-renamed`;
  const rig: FolderHostRig = await bootFolderHostRig({ [`${from}.md`]: MOVED });
  cleanups.push(() => rig.close());
  await rig.host.opening;
  const wsUrl = rig.url.replace(/^http/, 'ws');
  const brainMcp = await connectFetchMcpClient(`${rig.url}/brain-mcp`, fetch, {
    name: 'prd9902-brain-mcp',
  });
  cleanups.push(() => brainMcp.close());
  const v1 = async (path: string, body: unknown) => {
    const result = await call(rig.host, 'POST', path, body);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result;
  };
  const execCommand = async (command: string) => {
    const result = await brainMcp.callTool({ name: 'exec', arguments: { command } });
    expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
    return result;
  };
  const sourcePath = join(rig.folder, `${from}.md`);
  const targetPath = join(rig.folder, `${to}.md`);
  const early = await openEditor(wsUrl, to, true);
  expect({ disk: existsSync(targetPath), editor: early.source.toString() }).toEqual({
    disk: false,
    editor: '',
  });
  return {
    rig,
    wsUrl,
    from,
    to,
    sourcePath,
    targetPath,
    early,
    v1,
    execCommand,
    async expectDestinationHoldsMovedDocument() {
      await expect.poll(() => existsSync(targetPath), POLL).toBe(true);
      await expect.poll(() => readFileSync(targetPath, 'utf8'), POLL).toBe(MOVED);
      await expect.poll(() => early.closeReasons, POLL).toContain('Reset Connection');
      await expect.poll(() => early.source.toString(), POLL).toBe(MOVED);
      expect(early.doc.getMap('lifecycle').get('status')).toBeUndefined();
      const fresh = await openEditor(wsUrl, to);
      expect(fresh.source.toString()).toBe(MOVED);
      await v1(`documents/${await documentIdOf(rig.host, `${to}.md`)}/content/frontmatter/patch`, {
        set: FRONTMATTER_PATCH,
      });
      await expect.poll(() => readFileSync(targetPath, 'utf8'), POLL).toBe(MOVED_AFTER_PATCH);
      await expect.poll(() => early.source.toString(), POLL).toBe(MOVED_AFTER_PATCH);
      await expect.poll(() => fresh.source.toString(), POLL).toBe(MOVED_AFTER_PATCH);
    },
  };
}

test('a managed move into a name an editor already has open converges to the moved content', async () => {
  const rig = await openDestinationRig();

  await rig.v1(`documents/${await documentIdOf(rig.rig.host, `${rig.from}.md`)}/move`, {
    path: `${rig.to}.md`,
  });

  await rig.expectDestinationHoldsMovedDocument();
});

test('an exec mv into a name an editor already has open converges to the moved content', async () => {
  const rig = await openDestinationRig();

  await rig.execCommand(`mv ${rig.from}.md ${rig.to}.md`);

  await rig.expectDestinationHoldsMovedDocument();
});

test('an outside filesystem rename into a name an editor already has open converges to the moved content', async () => {
  const rig = await openDestinationRig();
  const sourceEditor = await openEditor(rig.wsUrl, rig.from);
  expect(sourceEditor.source.toString()).toBe(MOVED);
  const sourceClosed = Promise.withResolvers<void>();
  sourceEditor.provider.on('close', () => sourceClosed.resolve());

  await changeFolderOnDisk(() => renameSync(rig.sourcePath, rig.targetPath));
  await rig.rig.host.localBrain.files.reconcile();
  await awaitWithTimeout(sourceClosed.promise, `${rig.from} source editor close`);

  await rig.expectDestinationHoldsMovedDocument();
});

test('creating a page via first-edit or API while an editor holds a first-edit view still allows agent writes to converge in that editor', async () => {
  const rig = await openDestinationRig();
  const createdBody = '# Created by agent\n\nLive into open editor.\n';

  const created = await fetch(`${rig.rig.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      origin: rig.rig.url,
    },
    body: JSON.stringify({ path: rig.to, content: '' }),
  });
  expect(created.status, await created.text()).toBe(201);

  await expect
    .poll(async () => {
      const result = await writeAt(rig.rig.host, `${rig.to}.md`, {
        content: createdBody,
        mode: 'replace',
      });
      return result.status === 200;
    }, POLL)
    .toBe(true);

  await expect.poll(() => existsSync(rig.targetPath), POLL).toBe(true);
  await expect.poll(() => readFileSync(rig.targetPath, 'utf8'), POLL).toBe(createdBody);
  await expect.poll(() => rig.early.source.toString(), POLL).toBe(createdBody);
  expect(rig.early.doc.getMap('lifecycle').get('status')).toBeUndefined();
});
