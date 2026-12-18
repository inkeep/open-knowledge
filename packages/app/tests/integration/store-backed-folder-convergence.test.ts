import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { DocumentSchema, readFmMap } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
  VersionPageSchema,
} from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { parseAuthRejectionWire, toBroadcasterKey } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import { remainingTestBudgetMs } from '../../../server/src/wait-within-test-budget.test-helper.ts';
import { type DocumentWriteBody, writeDocumentAt } from '../write-document.test-helper.ts';

interface Peer {
  readonly name: string;
  readonly document: Y.Doc;
  readonly refusals: string[];
  text(): string;
  pendingUpdates(): number;
  insertAfter(anchor: string, addition: string): void;
  destroy(): void;
}

let root: string;
let folder: string;
let host: LocalFolderHost;
let peers: Peer[];

const POLL = { timeout: 15_000, interval: 50 };
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function seed(files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-t15-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await seed({
    'notes.md': '# Notes\n\nAlpha.\n\nOmega.\n',
    'docs/page.md': '# Page\n\nBefore the move.\n',
    'docs/pic.png': PNG_1X1,
  });
  peers = [];
});

async function openHost(
  agentSessionOptions?: Parameters<typeof startLocalFolderHost>[0]['agentSessionOptions'],
) {
  host = await startLocalFolderHost({
    ...(agentSessionOptions && { agentSessionOptions }),
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
    port: 0,
  });
}

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.destroy();
  await host.close();
  await rm(root, { recursive: true, force: true });
});

function connectPeer(name: string): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const refusals: string[] = [];
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 15_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve(peer);
      },
      onAuthenticationFailed: ({ reason }) => {
        refusals.push(reason);
        clearTimeout(timer);
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    provider.on('close', () => {
      void provider.sendToken();
    });
    const source = document.getText('source');
    const peer: Peer = {
      name,
      document,
      refusals,
      text: () => source.toString(),
      pendingUpdates: () => provider.unsyncedChanges,
      insertAfter(anchor, addition) {
        const at = source.toString().indexOf(anchor);
        if (at < 0) throw new Error(`${anchor} is not in ${name}`);
        source.insert(at + anchor.length, addition);
      },
      destroy() {
        provider.destroy();
        document.destroy();
      },
    };
    peers.push(peer);
  });
}

function v1(path: string, init: RequestInit & { readonly json?: unknown } = {}) {
  const { json, ...rest } = init;
  return fetch(`${host.url}/v1/brains/local/${path}`, {
    ...rest,
    headers: {
      [CONNECTION_TYPE_HEADER]: 'cli',
      'content-type': 'application/json',
      ...rest.headers,
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
}

async function undoIn(documentPath: string, sessionId: string) {
  const lookup = await v1(`documents/lookup?path=${encodeURIComponent(documentPath)}`);
  expect(lookup.status, await lookup.clone().text()).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  return v1(`documents/${encodeURIComponent(id)}/undo`, {
    method: 'POST',
    json: { sessionId },
  });
}

async function readDocument(name: string): Promise<{ content: string; etag: string } | null> {
  const response = await v1(`documents/content?path=${encodeURIComponent(name)}`);
  if (response.status === 404) return null;
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function storedHead(name: string): Promise<string | null> {
  return (await readDocument(name))?.content ?? null;
}

function onDisk(name: string): Promise<string | null> {
  return readFile(join(folder, name), 'utf8').catch(() => null);
}

async function expectConverged(name: string, expected: string, on: readonly Peer[]) {
  await expect.poll(() => on.map((peer) => peer.text()), POLL).toEqual(on.map(() => expected));
  await expect.poll(() => storedHead(name), POLL).toBe(expected);
  await expect.poll(() => onDisk(name), POLL).toBe(expected);
}

async function shellWriter(id: string) {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(SESSION_ID_HEADER, id);
    return fetch(input, { ...init, headers });
  });
  onTestFinished(() => client.close());
  return {
    exec: (command: string) => client.callTool({ name: 'exec', arguments: { command } }),
    undo: (documentPath = 'notes.md') => undoIn(documentPath, `mcp-${id}`),
  };
}

describe('two peers on the store-backed folder host', () => {
  beforeEach(() => openHost());
  test('a document created through /v1 opens in both peers and lands on disk', async () => {
    const created = await v1('documents', {
      method: 'POST',
      json: { path: 'created.md', content: '' },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    expect(existsSync(join(folder, 'created.md'))).toBe(true);
    const a = await connectPeer('created.md');
    const b = await connectPeer('created.md');
    await expectConverged('created.md', '', [a, b]);
    a.insertAfter('', '# Created\n');
    await expectConverged('created.md', '# Created\n', [a, b]);
  });

  test('restoring a version through /v1 converges both peers, the store and the file', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
    const metadata = await v1('documents/lookup?path=notes.md');
    expect(metadata.status, await metadata.clone().text()).toBe(200);
    const { id: docId } = DocumentSchema.parse(await metadata.json());
    const listed = await v1(`documents/${docId}/versions`);
    expect(listed.status, await listed.clone().text()).toBe(200);
    const [newest] = VersionPageSchema.parse(await listed.json()).items;
    if (newest === undefined) throw new Error('notes lists no versions');
    const { version } = newest;
    await host.opening;
    a.insertAfter('Alpha', ' edited by A');
    await expectConverged('notes.md', '# Notes\n\nAlpha edited by A.\n\nOmega.\n', [a, b]);
    const restored = await v1(
      `documents/${docId}/versions/${encodeURIComponent(version)}/restore`,
      { method: 'POST', json: {} },
    );
    expect(restored.status, await restored.clone().text()).toBe(200);
    const { version: restoredVersion } = (await restored.json()) as { version: string | null };
    expect(restoredVersion).toEqual(expect.any(String));
    expect(restoredVersion).not.toBe(version);
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
  });

  test('a folder create and document moves, copies and deletes through /v1 keep disk and catalog equal and tell open peers', async () => {
    const folderCreated = await v1('folders', {
      method: 'POST',
      json: { path: 'archive' },
    });
    expect(folderCreated.status, await folderCreated.clone().text()).toBe(201);
    expect(existsSync(join(folder, 'archive'))).toBe(true);

    const mover = await connectPeer('notes.md');
    const notesId = await documentIdAt('notes.md');
    const moved = await v1(`documents/${notesId}/move`, {
      method: 'POST',
      json: { path: 'archive/notes.md' },
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await onDisk('notes.md')).toBeNull();
    expect(await onDisk('archive/notes.md')).toBe('# Notes\n\nAlpha.\n\nOmega.\n');
    expect(await storedHead('notes.md')).toBeNull();
    expect(await storedHead('archive/notes.md')).toBe('# Notes\n\nAlpha.\n\nOmega.\n');
    await expect
      .poll(() => mover.refusals.map((reason) => parseAuthRejectionWire(reason)), POLL)
      .toContainEqual({ kind: 'rename-redirect', payload: 'archive/notes.md' });

    const duplicated = await v1(`documents/${notesId}/duplicate`, { method: 'POST', json: {} });
    expect(duplicated.status, await duplicated.clone().text()).toBe(201);
    const copy = DocumentSchema.parse(await duplicated.json());
    expect(await onDisk(copy.path)).toBe('# Notes\n\nAlpha.\n\nOmega.\n');
    expect(await storedHead(copy.path)).toBe('# Notes\n\nAlpha.\n\nOmega.\n');

    const reader = await connectPeer(copy.path);
    const deleted = await v1(`documents/${copy.id}`, { method: 'DELETE' });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(await onDisk(copy.path)).toBeNull();
    expect(await storedHead(copy.path)).toBeNull();
    await expect
      .poll(() => reader.refusals.map((reason) => parseAuthRejectionWire(reason).kind), POLL)
      .toContain('doc-deleted');
  });

  test('a page moved right after a live edit added its image link keeps the link and rewrites it', async () => {
    const editor = await connectPeer('docs/page.md');
    await expectConverged('docs/page.md', '# Page\n\nBefore the move.\n', [editor]);
    await host.opening;

    editor.insertAfter('Before the move.\n', '\n![](pic.png)\n');
    await expect.poll(() => editor.pendingUpdates(), POLL).toBe(0);
    const moved = await v1(`documents/${await documentIdAt('docs/page.md')}/move`, {
      method: 'POST',
      json: { path: 'archive/page.md' },
    });
    expect(moved.status, await moved.clone().text()).toBe(200);

    const expected = '# Page\n\nBefore the move.\n\n![](../docs/pic.png)\n';
    await expect.poll(() => onDisk('archive/page.md'), POLL).toBe(expected);
    await expect.poll(() => storedHead('archive/page.md'), POLL).toBe(expected);
    expect(await onDisk('docs/page.md')).toBeNull();
  });

  test('a write refused for its origin leaves both peers, the store and the file unchanged', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const original = '# Notes\n\nAlpha.\n\nOmega.\n';
    await expectConverged('notes.md', original, [a, b]);
    const foreign = { origin: 'https://foreign.example' };
    const moved = await v1(`documents/${await documentIdAt('notes.md')}/move`, {
      method: 'POST',
      headers: foreign,
      json: { path: 'moved.md' },
    });
    expect(moved.status).toBe(403);
    const created = await v1('documents', {
      method: 'POST',
      headers: foreign,
      json: { path: 'intruder.md', content: '' },
    });
    expect(created.status).toBe(403);
    expect(existsSync(join(folder, 'intruder.md'))).toBe(false);
    expect(await onDisk('moved.md')).toBeNull();
    expect(await storedHead('moved.md')).toBeNull();
    await expectConverged('notes.md', original, [a, b]);
    expect([...a.refusals, ...b.refusals]).toEqual([]);
  });

  test('a peer edit and an external disk edit to another paragraph both reach every peer', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
    await host.opening;
    a.insertAfter('Alpha', ' from A');
    const current = await readFile(join(folder, 'notes.md'), 'utf8');
    await writeFile(join(folder, 'notes.md'), current.replace('Omega.', 'Omega from disk.'));
    await expectConverged('notes.md', '# Notes\n\nAlpha from A.\n\nOmega from disk.\n', [a, b]);
  });

  async function agentWritesThenPeerEdits(): Promise<readonly Peer[]> {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set(SESSION_ID_HEADER, 't15-agent');
      return fetch(input, { ...init, headers });
    });
    onTestFinished(() => client.close());
    const written = await client.callTool({
      name: 'exec',
      arguments: {
        command:
          "cat notes.md > /dev/null && printf '# Notes\\n\\nAlpha from the agent.\\n\\nOmega.\\n' > notes.md",
      },
    });
    expect(written.isError, JSON.stringify(written)).not.toBe(true);
    await expectConverged('notes.md', '# Notes\n\nAlpha from the agent.\n\nOmega.\n', [a, b]);
    b.insertAfter('Omega', ' from B');
    await expectConverged('notes.md', '# Notes\n\nAlpha from the agent.\n\nOmega from B.\n', [
      a,
      b,
    ]);
    return [a, b];
  }

  test('an agent write through MCP and a later peer edit converge everywhere', async () => {
    await agentWritesThenPeerEdits();
  });

  test('undoing an MCP exec write through /v1 keeps the later peer edit', async () => {
    const converged = await agentWritesThenPeerEdits();
    const noSession = await undoIn('notes.md', 'mcp-never-edited');
    expect(noSession.status).toBe(404);
    expect(await noSession.json()).toMatchObject({
      code: 'NO_ACTIVE_SESSION',
      message: 'This session has no live edit history on this document.',
    });

    const undone = await undoIn('notes.md', 'mcp-t15-agent');
    expect(undone.status, await undone.clone().text()).toBe(200);
    expect(await undone.json()).toMatchObject({ undone: true });
    const expected = '# Notes\n\nAlpha.\n\nOmega from B.\n';
    await expectConverged('notes.md', expected, converged);
    await expect
      .poll(
        () => host.runtime.application.documentCorpusReadService.readMirroredHead('notes.md'),
        POLL,
      )
      .toMatchObject({ ok: true, content: expected });
  });

  test('undoing an MCP exec write keeps pending editor input and a later source edit', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const base = '# Notes\n\nAlpha.\n\nOmega.\n';
    const steps = '\n<Tabs>\n\n<Tab>\n\nStep one bod\n\n</Tab>\n\n</Tabs>\n';
    await host.opening;
    await writeAt('notes.md', { mode: 'replace', content: base + steps });
    await expectConverged('notes.md', base + steps, [a, b]);
    const leaf = Array.from(a.document.getXmlFragment('default').createTreeWalker(() => true)).find(
      (node): node is Y.XmlText => node instanceof Y.XmlText && node.toString() === 'Step one bod',
    );
    if (!leaf) throw new Error('the editor did not load the step text');

    const freshnessClock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    onTestFinished(() => freshnessClock.mockRestore());
    a.insertAfter('Alpha.', ' Keep\tthese bytes   ');
    leaf.insert(leaf.length, 'y.');
    await expect
      .poll(() => b.document.getXmlFragment('default').toString(), POLL)
      .toContain('Step one body.');
    expect(b.text()).not.toContain('Step one body.');
    b.insertAfter('Omega.', ' Before the shell.');
    await expect.poll(() => a.text(), POLL).toContain('Before the shell.');

    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set(SESSION_ID_HEADER, 'pending-editor-shell');
      return fetch(input, { ...init, headers });
    });
    onTestFinished(() => client.close());
    const write = await client.callTool({
      name: 'exec',
      arguments: {
        command: "cat notes.md > /dev/null && printf '\\nShell contribution.\\n' >> notes.md",
      },
    });
    freshnessClock.mockRestore();
    expect(write.isError, JSON.stringify(write)).not.toBe(true);
    await expect.poll(() => b.text(), POLL).toContain('Shell contribution.');
    expect(b.text()).toContain('Keep\tthese bytes   ');
    b.insertAfter('Omega.', ' Later peer.');
    await expect.poll(() => a.text(), POLL).toContain('Later peer.');

    const undo = await undoIn('notes.md', 'mcp-pending-editor-shell');
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect(await undo.json()).toMatchObject({ undone: true });
    await expect.poll(() => a.text(), POLL).not.toContain('Shell contribution.');
    const restored =
      '# Notes\n\nAlpha. Keep\tthese bytes   \n\nOmega. Later peer. Before the shell.\n' +
      steps.replace('Step one bod', 'Step one body.');
    expect(a.text()).toContain('Step one body.');
    expect(a.text()).toContain('Omega. Later peer. Before the shell.');
    expect(a.text()).toContain('Keep\tthese bytes   ');
    expect(a.text()).toBe(restored);
    await expectConverged('notes.md', restored, [a, b]);
    await expect
      .poll(
        () => host.runtime.application.documentCorpusReadService.readMirroredHead('notes.md'),
        POLL,
      )
      .toMatchObject({ ok: true, content: restored });
  });

  async function stageShellBesideEditor() {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const writer = await shellWriter('publication');
    const steps =
      '\n<Tabs>\n\n<Tab>\n\nFirst draft.\n\nOld target.\n\nLast draft.\n\n</Tab>\n\n</Tabs>\n';
    const base = `# Notes\n\nAlpha.\n\nOmega.\n${steps}`;
    await host.opening;
    await writeAt('notes.md', { mode: 'replace', content: base });
    await expectConverged('notes.md', base, [a, b]);
    const { admission } = host.runtime;
    const admit = admission.admit.bind(admission);

    const withRaw = base.replace('Alpha.', 'Alpha. Keep\tthese bytes   ');
    const withPeer = withRaw
      .replace('First draft.', 'First draft. A')
      .replace('Last draft.', 'Last draft. B');
    const command = "sed -i 's/Old target/New target/' notes.md";
    const publish = async () => {
      let witness: { source: string; fragment: string } | undefined;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const boundary = vi
        .spyOn(admission, 'admit')
        .mockImplementationOnce(async (keys, purpose) => {
          expect(purpose).toBe('mutation');
          const heldKeys = [...keys];
          expect(heldKeys).toContain('ns:notes.md');
          a.insertAfter('Alpha.', ' Keep\tthese bytes   ');
          await expect.poll(() => b.text(), POLL).toBe(withRaw);
          const editor = a.document.getXmlFragment('default');
          const leaves = Array.from(editor.createTreeWalker((node) => node instanceof Y.XmlText));
          a.document.transact(() => {
            for (const [anchor, addition] of [
              ['First draft.', ' A'],
              ['Last draft.', ' B'],
            ] as const) {
              const leaf = leaves.find(
                (node) => node instanceof Y.XmlText && node.toString() === anchor,
              );
              if (!(leaf instanceof Y.XmlText)) throw new Error(`missing editor text: ${anchor}`);
              leaf.insert(leaf.length, addition);
            }
          });
          await expect
            .poll(() => b.document.getXmlFragment('default').toString(), POLL)
            .toContain('Last draft. B');
          const resident = host.runtime.hocuspocus.documents.get('notes.md');
          if (!resident) throw new Error('notes must be resident');
          witness = {
            source: resident.getText('source').toString(),
            fragment: resident.getXmlFragment('default').toString(),
          };
          return admit(heldKeys, purpose);
        });
      try {
        const result = await writer.exec(command);
        expect(witness).toMatchObject({
          source: withRaw,
          fragment: expect.stringContaining('First draft. A'),
        });
        expect(witness?.fragment).toContain('Last draft. B');
        return result;
      } finally {
        clock.mockRestore();
        boundary.mockRestore();
      }
    };
    return { a, b, writer, withPeer, command, publish };
  }

  test('a shell replacement staged before peer typing keeps both edits at publication', async () => {
    const { a, b, writer, withPeer, publish } = await stageShellBesideEditor();
    const written = await publish();
    expect(written.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/notes.md' }],
    });
    const published = withPeer.replace('Old target', 'New target');
    expect(await storedHead('notes.md')).toBe(published);
    await expectConverged('notes.md', published, [a, b]);
    b.insertAfter('Omega.', ' Later peer.');
    await expect.poll(() => a.text(), POLL).toContain('Omega. Later peer.');
    const undo = await writer.undo();
    expect(await undo.json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', withPeer.replace('Omega.', 'Omega. Later peer.'), [a, b]);
  });

  test('two shell replacements keep a peer insertion between them on the same line', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const writer = await shellWriter('two-replacements');
    const before = '# Notes\n\nLeft side. Middle sentence. Right side.\n';
    await host.opening;
    await writeAt('notes.md', { mode: 'replace', content: before });
    await expectConverged('notes.md', before, [a, b]);
    const { admission } = host.runtime;
    const admit = admission.admit.bind(admission);
    const withPeer = before.replace('Middle', 'Middle peer');
    const boundary = vi.spyOn(admission, 'admit').mockImplementationOnce(async (keys, purpose) => {
      expect(purpose).toBe('mutation');
      a.insertAfter('Middle', ' peer');
      await expect.poll(() => b.text(), POLL).toBe(withPeer);
      return admit(keys, purpose);
    });
    onTestFinished(() => boundary.mockRestore());
    const write = await writer.exec("sed -i -e 's/Left/Start/' -e 's/Right/End/' notes.md");
    expect(write.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/notes.md' }],
    });
    expect(await storedHead('notes.md')).toBe(
      withPeer.replace('Left', 'Start').replace('Right', 'End'),
    );
    await expectConverged('notes.md', withPeer.replace('Left', 'Start').replace('Right', 'End'), [
      a,
      b,
    ]);
    expect(await (await writer.undo()).json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', withPeer, [a, b]);
  });

  test('a shell replacement refuses a target removed by a peer during publication', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const writer = await shellWriter('overlap');
    const initial = '# Notes\n\nOld target.\n';
    const afterPeer = '# Notes\n\nPeer target.\n';
    await host.opening;
    await writeAt('notes.md', { mode: 'replace', content: initial });
    await expectConverged('notes.md', initial, [a, b]);
    const { admission } = host.runtime;
    const admit = admission.admit.bind(admission);
    const boundary = vi.spyOn(admission, 'admit').mockImplementationOnce(async (keys, purpose) => {
      expect(purpose).toBe('mutation');
      const source = a.document.getText('source');
      a.document.transact(() => {
        const start = initial.indexOf('Old');
        source.delete(start, 3);
        source.insert(start, 'Peer');
      });
      await expect.poll(() => b.text(), POLL).toBe(afterPeer);
      return admit(keys, purpose);
    });
    onTestFinished(() => boundary.mockRestore());
    const result = await writer.exec("sed -i 's/Old/New/' notes.md");
    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: {
        code: 'brain-changed',
        retryable: true,
        message: expect.stringContaining('/brain/notes.md'),
      },
    });
    await expectConverged('notes.md', afterPeer, [a, b]);
    expect((await writer.undo()).status).toBe(404);
    const retried = await writer.exec("sed -i 's/Peer target/Peer revised/' notes.md");
    expect(retried.structuredContent).toMatchObject({ exitCode: 0 });
    await expectConverged('notes.md', '# Notes\n\nPeer revised.\n', [a, b]);
    expect(await (await writer.undo()).json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', afterPeer, [a, b]);
  });

  test('accepted editor input stays durable when a shell publication commits beside it', async () => {
    const { withPeer, publish } = await stageShellBesideEditor();
    const { storage } = host.localBrain;
    expect((await publish()).structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/notes.md' }],
    });
    const { collaborationPersistence } = storage;
    expect(await collaborationPersistence.drain?.(5000, { stop: false })).toBe(true);
    const replay = new Y.Doc();
    try {
      expect(await collaborationPersistence.replayStoredState?.('notes.md', replay)).toMatchObject({
        ok: true,
      });
      const durable = replay.getText('source').toString();
      expect(durable).toContain('First draft. A');
      expect(durable).toContain('Last draft. B');
      expect(durable).toBe(withPeer.replace('Old target', 'New target'));
    } finally {
      replay.destroy();
    }
  });

  test('last undo on a page selects its latest shell edit from a multi-page command', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const page = await connectPeer('docs/page.md');
    const pageBefore = '# Page\n\nBefore the move.\n';
    const pageAfter = '# Page\n\nAfter the move.\n';
    await expectConverged('docs/page.md', pageBefore, [page]);
    const writer = await shellWriter('last-command');
    const first = await writer.exec("sed -i 's/Alpha/First/' notes.md");
    expect(first.structuredContent).toMatchObject({ exitCode: 0 });
    const second = await writer.exec(
      "sed -i 's/Omega/Latest/' notes.md && sed -i 's/Before/After/' docs/page.md",
    );
    expect(second.structuredContent).toMatchObject({ exitCode: 0 });
    expect(await storedHead('docs/page.md')).toBe(pageAfter);
    await expectConverged('docs/page.md', pageAfter, [page]);
    await expectConverged('notes.md', '# Notes\n\nFirst.\n\nLatest.\n', [a, b]);
    b.insertAfter('First.', ' Peer.');
    await expectConverged('notes.md', '# Notes\n\nFirst. Peer.\n\nLatest.\n', [a, b]);
    const undone = await writer.undo();
    expect(undone.status).toBe(200);
    expect(await undone.json()).toMatchObject({ undone: true });
    const notesUndone = '# Notes\n\nFirst. Peer.\n\nOmega.\n';
    expect(await storedHead('notes.md')).toBe(notesUndone);
    await expectConverged('notes.md', notesUndone, [a, b]);
    await expectConverged('docs/page.md', pageAfter, [page]);
    const pageUndone = await writer.undo('docs/page.md');
    expect(pageUndone.status, await pageUndone.clone().text()).toBe(200);
    expect(await pageUndone.json()).toMatchObject({ undone: true });
    await expectConverged('docs/page.md', pageBefore, [page]);
    await expectConverged('notes.md', notesUndone, [a, b]);
  });

  test('connected shell writers undo their own successful commands', async ({ onTestFinished }) => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const connectWriter = async (id: string) => {
      const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set(SESSION_ID_HEADER, id);
        headers.set(SESSION_NAME_HEADER, 'shell-writer');
        return fetch(input, { ...init, headers });
      });
      onTestFinished(() => client.close());
      return {
        append: (text: string) =>
          client.callTool({
            name: 'exec',
            arguments: {
              command: `cat notes.md > /dev/null && printf '\\n${text}\\n' >> notes.md`,
            },
          }),
        undo: () => undoIn('notes.md', `mcp-${id}`),
      };
    };
    const first = await connectWriter('shell-first');
    const second = await connectWriter('shell-second');
    const base = '# Notes\n\nAlpha.\n\nOmega.\n';
    await expectConverged('notes.md', base, [a, b]);

    const { storage } = host.localBrain;
    await storage.transactCanonical((tx) => {
      tx.query(`CREATE TRIGGER refuse_shell_append BEFORE INSERT ON doc_updates
                WHEN NEW.session = 'mcp-shell-second'
                BEGIN SELECT RAISE(ABORT, 'shell append refused'); END`);
    });
    try {
      const refused = await second.append('Refused edit.');
      expect(refused.structuredContent).toMatchObject({
        exitCode: 1,
        wrote: [],
        error: { code: 'exec-failed', message: expect.stringContaining('shell append refused') },
      });
      expect((await second.undo()).status).toBe(404);
      await expectConverged('notes.md', base, [a, b]);
    } finally {
      await storage.transactCanonical((tx) => {
        tx.query('DROP TRIGGER refuse_shell_append');
      });
    }

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (const [writer, text] of [
        [first, 'First edit.'],
        [second, 'Second writer edit.'],
        [first, 'Third edit.'],
      ] as const) {
        const result = await writer.append(text);
        expect(result.structuredContent).toMatchObject({ exitCode: 0 });
      }
    } finally {
      clock.mockRestore();
    }
    const throughFirst = `${base}\nFirst edit.\n`;
    const throughSecond = `${throughFirst}\nSecond writer edit.\n`;
    await expectConverged('notes.md', `${throughSecond}\nThird edit.\n`, [a, b]);

    const firstUndo = await first.undo();
    expect(firstUndo.status, await firstUndo.clone().text()).toBe(200);
    expect(await firstUndo.json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', throughSecond, [a, b]);

    const secondUndo = await second.undo();
    expect(secondUndo.status, await secondUndo.clone().text()).toBe(200);
    expect(await secondUndo.json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', throughFirst, [a, b]);
  });

  test('retrying a committed shell write leaves exactly one edit to undo', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const writer = await shellWriter('retry');
    const command = "cat notes.md > /dev/null && printf '\\nOnce.\\n' >> notes.md";
    expect((await writer.exec(command)).structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/notes.md' }],
    });
    expect((await writer.exec(command)).structuredContent).toMatchObject({
      exitCode: 0,
      duplicateOf: { files: 1 },
      wrote: [],
    });
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n\nOnce.\n', [a, b]);
    b.insertAfter('Alpha.', ' Peer.');
    await expect.poll(() => a.text(), POLL).toContain('Alpha. Peer.');
    expect(await (await writer.undo()).json()).toMatchObject({ undone: true });
    expect(await (await writer.undo()).json()).toMatchObject({ undone: false });
    await expectConverged('notes.md', '# Notes\n\nAlpha. Peer.\n\nOmega.\n', [a, b]);
  });

  test('a committed shell update without live capture stops last undo at that page', async () => {
    const peer = await connectPeer('notes.md');
    const writer = await shellWriter('uncaptured');
    const first = await writer.exec("sed -i 's/Alpha/First/' notes.md");
    expect(first.structuredContent).toMatchObject({ exitCode: 0 });
    const manager = host.runtime.application.sessionManager;
    const bind = manager.bindStagedWriter.bind(manager);
    const closing = vi.spyOn(manager, 'bindStagedWriter').mockImplementationOnce((...args) => {
      const bound = bind(...args);
      if (!bound) throw new Error('expected an open page');
      return {
        ...bound,
        async publish(apply) {
          const reopen = manager.holdClosingDocuments([bound.documentName]);
          try {
            return await bound.publish(apply);
          } finally {
            reopen();
          }
        },
      };
    });
    try {
      const latest = await writer.exec("sed -i 's/Omega/Latest/' notes.md");
      expect(latest.structuredContent).toMatchObject({
        exitCode: 0,
        wrote: [{ path: '/brain/notes.md' }],
      });
    } finally {
      closing.mockRestore();
    }
    const expected = '# Notes\n\nFirst.\n\nLatest.\n';
    await expectConverged('notes.md', expected, [peer]);
    const undo = await writer.undo();
    expect(undo.status).toBe(200);
    expect(await undo.json()).toMatchObject({ undone: false });
    await expectConverged('notes.md', expected, [peer]);
  });

  const AGENT = { [SESSION_ID_HEADER]: 't15-editor', [SESSION_NAME_HEADER]: 't15-editor' };

  async function answered(response: Response, status: number) {
    const answer = await response.json();
    expect(response.status, JSON.stringify(answer)).toBe(status);
    return answer;
  }

  async function edit(
    kind: 'write' | 'find-replace' | 'frontmatter/patch',
    documentId: string,
    json: Record<string, unknown>,
    status = 200,
  ) {
    return answered(
      await v1(`documents/${documentId}/content/${kind}`, { method: 'POST', headers: AGENT, json }),
      status,
    );
  }

  async function writeAt(path: string, json: DocumentWriteBody, status = 200) {
    return answered(
      await writeDocumentAt(`${host.url}/v1/brains/local`, path, json, { headers: AGENT }),
      status,
    );
  }

  function etagOf(documentId: string, source: string): string {
    const digest = createHash('sha256')
      .update(documentId)
      .update('\0')
      .update(source)
      .digest('hex');
    return `"sha256-${digest}"`;
  }

  async function documentIdAt(path: string): Promise<string> {
    const response = await v1(`documents/lookup?path=${encodeURIComponent(path)}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return DocumentSchema.parse(await response.json()).id;
  }

  test('agent writes, patches and property changes through /v1 converge everywhere', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
    const notesId = await documentIdAt('notes.md');
    const written = await edit('write', notesId, { content: 'Appended.\n', mode: 'append' });
    const appended = '# Notes\n\nAlpha.\n\nOmega.\n\nAppended.\n';
    expect(written).toMatchObject({
      document: { id: notesId, path: 'notes.md' },
      etag: etagOf(notesId, appended),
    });
    await expectConverged('notes.md', appended, [a, b]);
    const patched = await edit('find-replace', notesId, {
      find: 'Alpha.',
      replace: 'Alpha, patched.',
    });
    const afterPatch = appended.replace('Alpha.', 'Alpha, patched.');
    expect(patched).toMatchObject({
      document: { id: notesId, path: 'notes.md' },
      etag: etagOf(notesId, afterPatch),
    });
    await expectConverged('notes.md', afterPatch, [a, b]);
    const titled = await edit('frontmatter/patch', notesId, { set: { title: 'Notes' } });
    const withTitle = `---\ntitle: Notes\n---\n\n${afterPatch}`;
    await expectConverged('notes.md', withTitle, [a, b]);
    expect(titled).toMatchObject({
      changedKeys: ['title'],
      properties: { title: 'Notes' },
      etag: etagOf(notesId, withTitle),
    });
    await edit('find-replace', notesId, { find: 'Not in the page', replace: 'x' }, 404);
    expect(
      await edit('find-replace', notesId, { find: 'title', replace: 'name' }, 400),
    ).toMatchObject({
      code: 'FRONTMATTER_EDIT_NOT_SUPPORTED',
    });
    await edit('frontmatter/patch', crypto.randomUUID(), { set: { title: 'Missing' } }, 404);
    await expectConverged('notes.md', withTitle, [a, b]);
    expect([...a.refusals, ...b.refusals]).toEqual([]);
  });

  test('list changes through /v1 add and remove values beside a peer edit and converge everywhere', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const body = '# Notes\n\nAlpha.\n\nOmega.\n';
    await expectConverged('notes.md', body, [a, b]);
    const notesId = await documentIdAt('notes.md');
    await edit('frontmatter/patch', notesId, {
      set: { title: 'Notes', tags: ['a', 'draft', 'b', 'draft'] },
    });
    await expect.poll(() => a.text(), POLL).toMatch(/^---\n/);
    b.insertAfter('Alpha', ' from B');
    await expect.poll(() => a.text(), POLL).toContain('Alpha from B.');
    const changed = await edit('frontmatter/patch', notesId, {
      listChanges: { tags: { add: ['c', 'a'], remove: ['draft'] }, aliases: { add: ['Notebook'] } },
    });
    const expected =
      '---\ntitle: Notes\ntags:\n  - a\n  - b\n  - c\naliases:\n  - Notebook\n---\n\n# Notes\n\nAlpha from B.\n\nOmega.\n';
    expect(changed).toMatchObject({
      changedKeys: ['tags', 'aliases'],
      etag: etagOf(notesId, expected),
    });
    await expectConverged('notes.md', expected, [a, b]);
    const unchanged = await edit('frontmatter/patch', notesId, {
      listChanges: { tags: { add: ['a'], remove: ['draft'] } },
    });
    expect(unchanged.etag).toBe(etagOf(notesId, expected));
    const refused = await edit(
      'frontmatter/patch',
      notesId,
      { listChanges: { title: { add: ['x'] } } },
      400,
    );
    expect(JSON.stringify(refused)).toContain('not a list of text values');
    const overlapping = await edit(
      'frontmatter/patch',
      notesId,
      { set: { tags: [] }, listChanges: { tags: { add: ['x'] } } },
      400,
    );
    expect(JSON.stringify(overlapping)).toContain(
      'tags is named in both set and listChanges; name each property once',
    );
    await edit(
      'frontmatter/patch',
      notesId,
      { listChanges: { tags: { add: ['x'], remove: ['x'] } } },
      400,
    );
    await expectConverged('notes.md', expected, [a, b]);
    expect([...a.refusals, ...b.refusals]).toEqual([]);
  });

  test('list changes sent at once all land, and a retried change applies once', async () => {
    const a = await connectPeer('notes.md');
    const notesId = await documentIdAt('notes.md');
    await edit('frontmatter/patch', notesId, { set: { tags: ['a', 'b'] } });
    const added = Array.from({ length: 6 }, (_, index) => `added-${index}`);
    await Promise.all([
      ...added.map((value) =>
        edit('frontmatter/patch', notesId, { listChanges: { tags: { add: [value] } } }),
      ),
      edit('frontmatter/patch', notesId, { listChanges: { tags: { remove: ['a'] } } }),
    ]);
    const settled = await storedHead('notes.md');
    if (settled === null) throw new Error('notes vanished');
    expect(readFmMap(settled).tags).toEqual(expect.arrayContaining(['b', ...added]));
    expect(readFmMap(settled).tags).toHaveLength(added.length + 1);
    await expectConverged('notes.md', settled, [a]);
    const request = {
      listChanges: { tags: { add: ['once'] } },
      idempotencyKey: '0c2b5d8e-0d43-4b7e-9b8e-7c1f2d4a6e10',
    };
    const first = await edit('frontmatter/patch', notesId, request);
    const once = settled.replace(/(tags:\n(?: {2}- .+\n)+)/, '$1  - once\n');
    expect(once).not.toBe(settled);
    await expectConverged('notes.md', once, [a]);
    await edit('frontmatter/patch', notesId, { listChanges: { tags: { remove: ['once'] } } });
    await expectConverged('notes.md', settled, [a]);
    expect(await edit('frontmatter/patch', notesId, request)).toEqual(first);
    const reused = await edit(
      'frontmatter/patch',
      notesId,
      { ...request, listChanges: { tags: { add: ['twice'] } } },
      409,
    );
    expect(reused).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await expectConverged('notes.md', settled, [a]);
  });

  test('an occurrence, a summary, a removed property and an extension each change what the edit does', async () => {
    const a = await connectPeer('notes.md');
    const original = '# Notes\n\nAlpha.\n\nOmega.\n';
    await expectConverged('notes.md', original, [a]);
    const notesId = await documentIdAt('notes.md');
    const targeted = await edit('find-replace', notesId, {
      find: 'a.',
      replace: 'a!',
      occurrence: 2,
      ifMatch: etagOf(notesId, original),
      summary: 'Mark the end',
    });
    expect(targeted.summary).toEqual({ value: 'Mark the end', truncatedFrom: null, hint: null });
    const marked = '# Notes\n\nAlpha.\n\nOmega!\n';
    await expectConverged('notes.md', marked, [a]);
    await edit('frontmatter/patch', notesId, { set: { title: 'Notes', status: 'draft' } });
    await edit('frontmatter/patch', notesId, { remove: ['status'] });
    await expectConverged('notes.md', `---\ntitle: Notes\n---\n\n${marked}`, [a]);
    await writeAt('fresh.mdx', { content: '# Fresh\n', mode: 'append' });
    await expect
      .poll(() => readFile(join(folder, 'fresh.mdx'), 'utf8').catch(() => null), POLL)
      .toBe('# Fresh\n');
    expect(await onDisk('fresh.md')).toBeNull();
    expect(a.refusals).toEqual([]);
  });

  test('an edit with a stale etag answers 412 and leaves both peers, the store and the file unchanged', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    const original = '# Notes\n\nAlpha.\n\nOmega.\n';
    await expectConverged('notes.md', original, [a, b]);
    const notesId = await documentIdAt('notes.md');
    const read = await readDocument('notes.md');
    expect(read?.etag).toBe(etagOf(notesId, original));
    if (read === null) return;
    await host.opening;
    a.insertAfter('Alpha', ' from A');
    const edited = '# Notes\n\nAlpha from A.\n\nOmega.\n';
    await expectConverged('notes.md', edited, [a, b]);
    const stale = await edit(
      'write',
      notesId,
      { content: '# Replaced\n', mode: 'replace', ifMatch: read.etag },
      412,
    );
    expect(stale).toMatchObject({
      code: 'PRECONDITION_FAILED',
      data: { etag: etagOf(notesId, edited) },
    });
    await edit('find-replace', notesId, { find: 'Omega', replace: 'Z', ifMatch: read.etag }, 412);
    await edit('frontmatter/patch', notesId, { set: { title: 'T' }, ifMatch: read.etag }, 412);
    await expectConverged('notes.md', edited, [a, b]);
    const current = await edit('find-replace', notesId, {
      find: 'Omega.',
      replace: 'Omega, current.',
      ifMatch: etagOf(notesId, edited),
    });
    expect(current.etag).toBe(etagOf(notesId, edited.replace('Omega.', 'Omega, current.')));
    await expectConverged('notes.md', edited.replace('Omega.', 'Omega, current.'), [a, b]);
  });

  test('a write to a newly created page answers an etag the next guarded edit accepts', async () => {
    const created = await writeAt('fresh.md', {
      content: '# Fresh\n\nFirst.\n',
      mode: 'append',
    });
    expect(created).toMatchObject({ document: { path: 'fresh.md' } });
    const a = await connectPeer('fresh.md');
    const source = a.text();
    const freshId = await documentIdAt('fresh.md');
    expect(created.document.id).toBe(freshId);
    expect(created.etag).toBe(etagOf(freshId, source));
    expect((await readDocument('fresh.md'))?.etag).toBe(created.etag);
    const chained = await edit('find-replace', freshId, {
      find: 'First.',
      replace: 'First, then patched.',
      ifMatch: created.etag,
    });
    const patched = source.replace('First.', 'First, then patched.');
    expect(chained.etag).toBe(etagOf(freshId, patched));
    await expectConverged('fresh.md', patched, [a]);
  });

  test('a retried write with the same idempotency key applies once', async () => {
    const a = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a]);
    const notesId = await documentIdAt('notes.md');
    const request = {
      content: 'Once.\n',
      mode: 'append',
      idempotencyKey: '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11',
    };
    const first = await edit('write', notesId, request);
    const again = await edit('write', notesId, request);
    expect(again).toEqual(first);
    const once = '# Notes\n\nAlpha.\n\nOmega.\n\nOnce.\n';
    await expectConverged('notes.md', once, [a]);
    const reused = await edit('write', notesId, { ...request, content: 'Twice.\n' }, 409);
    expect(reused).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await expectConverged('notes.md', once, [a]);
  });

  test('undoing an agent write through /v1 keeps the later peer edit', async () => {
    const a = await connectPeer('notes.md');
    const b = await connectPeer('notes.md');
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [a, b]);
    const written = await edit('find-replace', await documentIdAt('notes.md'), {
      find: 'Alpha.',
      replace: 'Alpha from the agent.',
    });
    expect(written.sessionId).toMatch(/^api-caller-[\w-]{43}$/);
    await expectConverged('notes.md', '# Notes\n\nAlpha from the agent.\n\nOmega.\n', [a, b]);
    b.insertAfter('Omega', ' from B');
    await expectConverged('notes.md', '# Notes\n\nAlpha from the agent.\n\nOmega from B.\n', [
      a,
      b,
    ]);
    const undone = await undoIn('notes.md', written.sessionId);
    expect(undone.status, await undone.clone().text()).toBe(200);
    expect(await undone.json()).toMatchObject({ undone: true });
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega from B.\n', [a, b]);
  });
});

describe('connected shell edits at session capacity', () => {
  beforeEach(() => openHost({ maxSessions: 1, minEvictableIdleMs: 0 }));

  test('an idle session on another page makes room for the shell writer', async () => {
    const peer = await connectPeer('notes.md');
    await host.opening;
    const page = await v1('documents/lookup?path=docs%2Fpage.md');
    expect(page.status, await page.clone().text()).toBe(200);
    const pageId = DocumentSchema.parse(await page.json()).id;
    const earlier = await v1(`documents/${pageId}/content/find-replace`, {
      method: 'POST',
      headers: { [SESSION_ID_HEADER]: 'idle-editor' },
      json: { find: 'Before', replace: 'After' },
    });
    expect(earlier.status, await earlier.clone().text()).toBe(200);
    const { sessionManager } = host.runtime.application;
    const { sessionId: session } = await earlier.json();
    expect(sessionManager.liveSessionCount).toBe(sessionManager.sessionLimit);
    expect(sessionManager.protectedSessionCount).toBe(0);
    const writer = await shellWriter('incoming');
    const command = "sed -i 's/Alpha/Incoming/' notes.md";
    await sessionManager.withSessions(async (getSession) => {
      await getSession('docs/page.md', toBroadcasterKey(session));
      expect(sessionManager.protectedSessionCount).toBe(1);
      const busy = await writer.exec(command);
      expect
        .soft(busy.structuredContent)
        .toMatchObject({ exitCode: 1, wrote: [], error: { retryable: true } });
      expect(await onDisk('notes.md')).toBe('# Notes\n\nAlpha.\n\nOmega.\n');
      const rows = await host.localBrain.project.db.query(
        'SELECT seq FROM doc_updates WHERE session = ?',
        ['mcp-incoming'],
      );
      expect(rows.rows).toEqual([]);
    });
    expect(sessionManager.protectedSessionCount).toBe(0);
    const result = await writer.exec(command);
    expect(result.structuredContent, JSON.stringify(result.structuredContent)).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/notes.md' }],
    });
    await expectConverged('notes.md', '# Notes\n\nIncoming.\n\nOmega.\n', [peer]);
    expect((await writer.undo()).status).toBe(200);
    await expectConverged('notes.md', '# Notes\n\nAlpha.\n\nOmega.\n', [peer]);
    expect(await storedHead('docs/page.md')).toBe('# Page\n\nAfter the move.\n');
  });
});

describe('skill list properties on the store-backed folder host', () => {
  beforeEach(() => openHost());
  const AGENT = { [SESSION_ID_HEADER]: 't15-skills', [SESSION_NAME_HEADER]: 't15-skills' };

  async function writeSkill(
    method: 'PUT' | 'PATCH',
    name: string,
    json: Record<string, unknown>,
    status = 200,
  ) {
    const response = await v1(`skills/${name}`, { method, headers: AGENT, json });
    const answer = await response.json();
    expect(response.status, JSON.stringify(answer)).toBe(status);
    return answer;
  }
  const putSkill = (name: string, json: Record<string, unknown>, status?: number) =>
    writeSkill('PUT', name, json, status);
  const patchSkill = (name: string, json: Record<string, unknown>, status?: number) =>
    writeSkill('PATCH', name, json, status);

  const onDiskSkill = (name: string) =>
    readFile(join(folder, '.agents/skills', name, 'SKILL.md'), 'utf8').catch(() => null);

  test('list changes on an existing skill keep its description and body, and never create one', async () => {
    const created = await putSkill(
      'writer',
      {
        frontmatter: { description: 'Writes.', owner: 'Docs team', tags: ['draft', 'docs'] },
        body: '# Writer\n\nWrites things.\n',
      },
      201,
    );
    expect(created).toMatchObject({ path: '.agents/skills/writer/SKILL.md' });
    expect(created).not.toHaveProperty('warnings');
    const patched = await patchSkill('writer', {
      listChanges: { tags: { add: ['prose', 'docs'], remove: ['draft'] } },
    });
    expect(patched).toMatchObject({ name: 'writer' });
    expect(patched).not.toHaveProperty('warnings');
    const changed =
      '---\nname: writer\ndescription: Writes.\nowner: Docs team\ntags:\n  - docs\n  - prose\n---\n# Writer\n\nWrites things.\n';
    await expect.poll(() => onDiskSkill('writer'), POLL).toBe(changed);
    await patchSkill('writer', { listChanges: { tags: { add: ['docs'], remove: ['draft'] } } });
    const refused = await patchSkill('writer', { listChanges: { owner: { add: ['x'] } } }, 400);
    expect(JSON.stringify(refused)).toContain('not a list of text values');
    await patchSkill(
      'writer',
      { frontmatter: { tags: ['x'] }, listChanges: { tags: { add: ['y'] } }, body: '# New\n' },
      400,
    );
    await patchSkill('writer', { listChanges: { description: { add: ['x'] } } }, 400);
    expect(await onDiskSkill('writer')).toBe(changed);
    await patchSkill('ghost', { listChanges: { tags: { add: ['x'] } } }, 404);
    expect(existsSync(join(folder, '.agents/skills/ghost'))).toBe(false);
  });

  test('PUT requires a body and refuses list changes, while PATCH can combine them with other edits', async () => {
    await putSkill(
      'writer',
      { frontmatter: { description: 'Writes.', tags: ['docs', 'prose'] }, body: '# Writer\n' },
      201,
    );
    const frontmatter = { description: 'Writes well.' };
    const listChanges = { tags: { remove: ['prose'] }, aliases: { add: ['scribe'] } };
    await putSkill('writer', { frontmatter }, 400);
    await putSkill('writer', { frontmatter, body: '# New\n', listChanges }, 400);
    await patchSkill('writer', { frontmatter, listChanges });
    await expect
      .poll(async () => readFmMap((await onDiskSkill('writer')) ?? ''), POLL)
      .toEqual({
        name: 'writer',
        description: 'Writes well.',
        tags: ['docs'],
        aliases: ['scribe'],
      });
    expect(await onDiskSkill('writer')).toMatch(/---\n# Writer\n$/);
    await patchSkill('writer', { body: '# New\n', listChanges: { tags: { add: ['new'] } } });
    const remaining = remainingTestBudgetMs();
    const timeout =
      remaining === undefined
        ? POLL.timeout
        : Math.max(1, Math.min(POLL.timeout, remaining - 1_000));
    await expect.poll(() => onDiskSkill('writer'), { ...POLL, timeout }).toMatch(/---\n# New\n$/);
    expect(readFmMap((await onDiskSkill('writer')) ?? '')).toMatchObject({
      description: 'Writes well.',
      tags: ['docs', 'new'],
    });
  });
});
