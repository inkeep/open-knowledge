import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { resolveUnresolvedWikiEmbedSrc } from '../../src/editor/wiki-embed-target';
import {
  fetchBrainListing,
  readBrainListing,
  readListedDocumentNames,
} from '../brain-listing.test-helper';
import { fetchWithHostHeader } from './host-header-request.test-helper';
import {
  awaitConvergedServerText,
  brainApiUrl,
  createDocument,
  createPublicationHold,
  createTestClient,
  createTestServer,
  type PublicApiErrorBody,
  pollUntil,
  recheckLocalFiles,
  type TestServer,
} from './test-harness';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const dirsToClean: string[] = [];
function readUnlessMissing(path: string): string {
  try {
    return readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function ephemeralContentDir(files: Record<string, string | Buffer>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-single-file-')));
  dirsToClean.push(root);
  writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const dir = join(root, 'content');
  for (const [rel, contents] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, contents);
  }
  return dir;
}

afterEach(() => {
  for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true });
});

function typeParagraph(fragment: Y.XmlFragment, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const ytext = new Y.XmlText();
  ytext.applyDelta([{ insert: text }]);
  paragraph.insert(0, [ytext]);
  fragment.push([paragraph]);
}

function setSource(ytext: Y.Text, value: string): void {
  ytext.delete(0, ytext.length);
  ytext.insert(0, value);
}

async function settleStores(server: TestServer): Promise<void> {
  await recheckLocalFiles(server);
}

describe('single-file mode — content scope (D3)', () => {
  test('admits only the target doc; siblings are unscoped', async () => {
    const contentDir = ephemeralContentDir({
      'notes.md': '# Notes\n\nbody\n',
      'secret.md': '# Secret\n\nprivate\n',
      'journal.md': '# Journal\n',
    });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    try {
      const { contentFilter } = server;
      expect(contentFilter.isExcluded('notes.md')).toBe(false);
      expect(contentFilter.isExcluded('secret.md')).toBe(true);
      expect(contentFilter.isExcluded('journal.md')).toBe(true);

      const documentPaths = await readListedDocumentNames(server.port);
      expect(documentPaths).toContain('notes.md');
      expect(documentPaths).not.toContain('secret.md');
      expect(documentPaths).not.toContain('journal.md');
    } finally {
      await server.cleanup();
    }
  });

  test('a create for the session document is tolerated and a create for any other document is refused', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n' });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    try {
      await expect(createDocument(server.port, 'notes.md')).resolves.toBeUndefined();
      await expect(createDocument(server.port, 'other.md')).rejects.toThrow(
        'creating other.md failed: 403',
      );
    } finally {
      await server.cleanup();
    }
  });
});

describe('single-file mode — sibling-asset embeds (D9)', () => {
  test('an image beside the file resolves; one in a subfolder stays unresolved', async () => {
    const contentDir = ephemeralContentDir({
      'notes.md': '# Notes\n\n![[pic.png]]\n\n![[deep.png]]\n',
      'pic.png': PNG,
      'sub/deep.png': PNG,
    });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    const client = await createTestClient(server.port, 'notes.md');
    try {
      const { items } = await readBrainListing(server.port, {});
      const pathsOf = (kind: string) =>
        new Set(items.flatMap((entry) => (entry.kind === kind && entry.path ? [entry.path] : [])));
      const listing = { assetPaths: pathsOf('asset'), filePaths: pathsOf('file') };
      const rendered = new Map<string, unknown>();
      for (const node of client.fragment.toArray()) {
        if (!(node instanceof Y.XmlElement)) continue;
        if (node.getAttribute('componentName') !== 'WikiEmbedImage') continue;
        const props = node.getAttribute('props') as unknown as { src: unknown; target: unknown };
        rendered.set(
          String(props.target),
          resolveUnresolvedWikiEmbedSrc(props.src, props.target, 'notes.md', listing) ?? props.src,
        );
      }
      expect(Object.fromEntries(rendered)).toEqual({
        'pic.png': '/pic.png',
        'deep.png': 'deep.png',
      });
      expect(server.contentFilter.isExcluded('sub/deep.png')).toBe(true);
    } finally {
      await client.cleanup();
      await server.cleanup();
    }
  });

  test('the folder host serves the resolved src of an image beside the file', async () => {
    const contentDir = ephemeralContentDir({
      'notes.md': '# Notes\n\n![[pic.png]]\n',
      'pic.png': PNG,
    });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    try {
      const served = await fetch(`http://127.0.0.1:${server.port}/pic.png`);
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);
    } finally {
      await server.cleanup();
    }
  });
});

describe('single-file mode — no MCP (FR5)', () => {
  test('the /brain-mcp endpoint is not mounted, though a brain-mode host mounts it', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n' });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    const brainHost = await createTestServer();
    const probe = (port: number) =>
      fetch(`http://127.0.0.1:${port}/brain-mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    try {
      expect((await probe(server.port)).status).toBe(404);
      expect((await probe(brainHost.port)).status).not.toBe(404);
    } finally {
      await brainHost.cleanup();
      await server.cleanup();
    }
  });
});

describe('single-file mode — write-back (FR3)', () => {
  test('a user edit reaches the on-disk file', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n\nstart\n' });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
      debounce: 100,
    });
    const client = await createTestClient(server.port, 'notes.md');
    try {
      typeParagraph(client.fragment, 'PERSISTED-EDIT');
      await pollUntil(
        () => readUnlessMissing(join(contentDir, 'notes.md')).includes('PERSISTED-EDIT'),
        4000,
      );
      expect(readFileSync(join(contentDir, 'notes.md'), 'utf-8')).toContain('PERSISTED-EDIT');
    } finally {
      await client.cleanup();
      await server.cleanup();
    }
  });
});

describe('single-file mode — no rewrite on open (FR4 / G8)', () => {
  test('an open with no edit stores nothing, so a non-canonical file keeps its bytes; a genuine edit persists', async () => {
    const NONCANONICAL = '## Heading\nA paragraph right under it\n\tindented\n';
    const contentDir = ephemeralContentDir({ 'notes.md': NONCANONICAL });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
      debounce: 100,
    });
    const client = await createTestClient(server.port, 'notes.md');
    try {
      await awaitConvergedServerText(server, client);
      await settleStores(server);
      expect(client.ytext.toString()).toBe(NONCANONICAL);
      expect(readFileSync(join(contentDir, 'notes.md'), 'utf-8')).toBe(NONCANONICAL);

      setSource(client.ytext, '# Edited\n\nGENUINE-EDIT\n');
      await pollUntil(
        () => readUnlessMissing(join(contentDir, 'notes.md')).includes('GENUINE-EDIT'),
        4000,
      );
      expect(readFileSync(join(contentDir, 'notes.md'), 'utf-8')).toBe(
        '# Edited\n\nGENUINE-EDIT\n',
      );
    } finally {
      await client.cleanup();
      await server.cleanup();
    }
  });

  test('a store of the file’s own canonical form leaves its bytes on disk; the next genuine edit writes the whole source', async () => {
    const LISTED = '# Todo\n\n1. first\n1. second\n';
    const RENUMBERED = '# Todo\n\n1. first\n2. second\n';
    const EDITED = '# Todo\n\n1. first\n2. second\n3. third\n';
    const contentDir = ephemeralContentDir({ 'todo.md': LISTED });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'todo.md',
      debounce: 100,
    });
    const client = await createTestClient(server.port, 'todo.md');
    try {
      setSource(client.ytext, RENUMBERED);
      await awaitConvergedServerText(server, client);
      await settleStores(server);
      expect(readFileSync(join(contentDir, 'todo.md'), 'utf-8')).toBe(LISTED);

      setSource(client.ytext, EDITED);
      await pollUntil(() => readUnlessMissing(join(contentDir, 'todo.md')) === EDITED, 4000);
      expect(readFileSync(join(contentDir, 'todo.md'), 'utf-8')).toBe(EDITED);
    } finally {
      await client.cleanup();
      await server.cleanup();
    }
  });

  const LISTED = '# Todo\n\n1. first\n1. second\n';
  const RENUMBERED = '# Todo\n\n1. first\n2. second\n';

  async function afterOutsideChange(
    file: string,
    store: string | undefined,
    change: (path: string) => void,
    diskAfterStore = file,
  ): Promise<{ files: string[]; disk: string; served: string[]; replica: string | null }> {
    const contentDir = ephemeralContentDir({ 'todo.md': file });
    const path = join(contentDir, 'todo.md');
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'todo.md',
      debounce: 100,
    });
    const client = await createTestClient(server.port, 'todo.md');
    try {
      if (store !== undefined) setSource(client.ytext, store);
      await awaitConvergedServerText(server, client);
      await recheckLocalFiles(server);
      expect(readFileSync(path, 'utf-8')).toBe(diskAfterStore);
      change(path);
      await recheckLocalFiles(server);
      await recheckLocalFiles(server);
      const served = await readListedDocumentNames(server.port);
      return {
        files: readdirSync(contentDir).sort(),
        disk: readUnlessMissing(path),
        served,
        replica: served.includes('todo.md') ? await awaitConvergedServerText(server, client) : null,
      };
    } finally {
      await client.cleanup();
      await server.cleanup();
    }
  }

  test('an outside edit after a store of the file’s own canonical form is taken whole, as with no store', async () => {
    const OUTSIDE = '# Todo\n\n1. first\n1. second, edited outside\n';
    const edit = (path: string) => writeFileSync(path, OUTSIDE);
    const expected = { files: ['todo.md'], disk: OUTSIDE, served: ['todo.md'], replica: OUTSIDE };
    expect(await afterOutsideChange(LISTED, undefined, edit)).toEqual(expected);
    expect(await afterOutsideChange(LISTED, RENUMBERED, edit)).toEqual(expected);
  });

  test('an outside delete after a store of the file’s own canonical form removes the document, as with no store', async () => {
    const remove = (path: string) => rmSync(path);
    const removed = { files: [], disk: '', served: [], replica: null };
    expect(await afterOutsideChange(LISTED, undefined, remove)).toEqual(removed);
    expect(await afterOutsideChange(LISTED, RENUMBERED, remove)).toEqual(removed);
  });

  test('a stored edit the bridge normal form folds reaches disk, so an outside edit made from the file keeps it', async () => {
    for (const [file, stored] of [
      ['\\*literal\\* note\n\nsecond line\n', '*literal* note\n\nsecond line\n'],
      ['line one\nline two\n\nsecond line\n', 'line one  \nline two\n\nsecond line\n'],
    ] as const) {
      const outside = stored.replace('second line', 'second line, edited outside');
      const result = await afterOutsideChange(
        file,
        stored,
        (path) => writeFileSync(path, outside),
        stored,
      );
      expect(result).toEqual({
        files: ['todo.md'],
        disk: outside,
        served: ['todo.md'],
        replica: outside,
      });
    }
  });

  test('an outside delete after a stored edit the bridge normal form folds removes the document, as after any saved edit', async () => {
    const stored = '*literal* note\n';
    expect(await afterOutsideChange('\\*literal\\* note\n', stored, rmSync, stored)).toEqual({
      files: [],
      disk: '',
      served: [],
      replica: null,
    });
  });

  async function whileStoreWaits(
    file: string,
    stored: string,
    change: (path: string) => void,
  ): Promise<{ files: string[]; disk: string; served: string[]; replica: string | null }> {
    const publication = createPublicationHold();
    const contentDir = ephemeralContentDir({ 'todo.md': file });
    const path = join(contentDir, 'todo.md');
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'todo.md',
      debounce: 100,
      ...publication.options,
    });
    const client = await createTestClient(server.port, 'todo.md');
    try {
      await awaitConvergedServerText(server, client);
      await recheckLocalFiles(server);
      publication.hold('todo.md');
      setSource(client.ytext, stored);
      await awaitConvergedServerText(server, client);
      await recheckLocalFiles(server);
      expect(readFileSync(path, 'utf-8')).toBe(file);
      change(path);
      await recheckLocalFiles(server);
      publication.release();
      await recheckLocalFiles(server);
      await recheckLocalFiles(server);
      const served = await readListedDocumentNames(server.port);
      return {
        files: readdirSync(contentDir).sort(),
        disk: readUnlessMissing(path),
        served,
        replica: served.includes('todo.md') ? await awaitConvergedServerText(server, client) : null,
      };
    } finally {
      publication.release();
      await client.cleanup();
      await server.cleanup();
    }
  }

  test('an outside edit to another line while a stored edit the bridge normal form folds waits to publish keeps both edits', async () => {
    const file = '\\*literal\\* note\n\nsecond line\n';
    const stored = '*literal* note\n\nsecond line\n';
    const merged = '*literal* note\n\nsecond line, edited outside\n';
    expect(
      await whileStoreWaits(file, stored, (path) =>
        writeFileSync(path, file.replace('second line', 'second line, edited outside')),
      ),
    ).toEqual({ files: ['todo.md'], disk: merged, served: ['todo.md'], replica: merged });
  });

  test('an outside delete while a stored edit the bridge normal form folds waits to publish keeps the document and its edit', async () => {
    const stored = '*literal* note\n';
    expect(await whileStoreWaits('\\*literal\\* note\n', stored, rmSync)).toEqual({
      files: ['todo.md'],
      disk: stored,
      served: ['todo.md'],
      replica: stored,
    });
  });
});

describe('single-file mode — /api host gate (DNS-rebinding defense)', () => {
  const REBIND_HOST = 'attacker.example.com';

  test('a rebound Host is refused on getDocument and on the file download for a text file and an image (403)', async () => {
    const contentDir = ephemeralContentDir({
      'notes.md': '# Notes\n',
      'secret.md': '# Secret\n\nprivate\n',
      'secret.txt': 'plaintext secret',
      'secret.png': 'PNGDATA',
    });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    try {
      const read = await fetchWithHostHeader(
        brainApiUrl(server.port, 'documents/content', { path: 'secret.md' }),
        REBIND_HOST,
      );
      expect(read.status).toBe(403);
      expect(((await read.json()) as PublicApiErrorBody).code).toBe('HOST_NOT_ALLOWED');

      for (const path of ['secret.txt', 'secret.png']) {
        const asset = await fetchWithHostHeader(
          brainApiUrl(server.port, 'assets/download', { path }),
          REBIND_HOST,
        );
        expect(asset.status, path).toBe(403);
        expect(await asset.json(), path).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
      }
    } finally {
      await server.cleanup();
    }
  });

  test('a loopback Host still serves the legit editor traffic in ephemeral mode', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n' });
    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
    });
    try {
      const res = await fetchBrainListing(server.port, {});
      expect(res.status).toBe(200);
    } finally {
      await server.cleanup();
    }
  });

  test('non-ephemeral (brain mode): a rebound Host on a read is refused too', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n' });
    const server = await createTestServer({ contentDir, keepContentDir: true });
    try {
      const res = await fetchWithHostHeader(
        brainApiUrl(server.port, 'documents/content', { path: 'notes.md' }),
        REBIND_HOST,
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as PublicApiErrorBody).code).toBe('HOST_NOT_ALLOWED');
    } finally {
      await server.cleanup();
    }
  });
});

describe('single-file mode — zero user-dir artifacts (FR2 / G4)', () => {
  test('open + edit + close leaves the directory clean except the edited file', async () => {
    const contentDir = ephemeralContentDir({ 'notes.md': '# Notes\n\nstart\n' });
    const before = readdirSync(contentDir).sort();
    expect(before).toEqual(['notes.md']);

    const server = await createTestServer({
      ephemeral: true,
      contentDir,
      keepContentDir: true,
      singleDocRelPath: 'notes.md',
      debounce: 100,
    });
    const client = await createTestClient(server.port, 'notes.md');
    typeParagraph(client.fragment, 'EDIT');
    await pollUntil(() => readUnlessMissing(join(contentDir, 'notes.md')).includes('EDIT'), 4000);
    await client.cleanup();
    await server.cleanup();

    const after = readdirSync(contentDir).sort();
    expect(after).toEqual(['notes.md']);
  });
});
