import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  createTreePlaceholder,
  namedPlaceholderDestination,
} from '../../src/components/file-tree-adapter';
import { newItemDestination } from '../../src/components/NewItemDialog';
import { createPagePathFromSeed } from '../../src/lib/create-page';
import {
  fileTreeOpening,
  type LocalHostProbe,
  withHarnessLocalHost,
} from './local-kind-characterization.test-helper';
import { cliFetch } from './test-harness';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const CREATIONS = [
  {
    from: 'New file',
    typed: 'test.py',
    path: 'notes/test.py',
    editor: 'text',
  },
  {
    from: 'New file',
    typed: 'flow.mmd',
    path: 'notes/flow.mmd',
    editor: 'mermaid',
  },
  {
    from: 'New file',
    typed: 'board.excalidraw',
    path: 'notes/board.excalidraw',
    editor: 'excalidraw',
  },
  {
    from: 'New file',
    typed: 'Release v1.2',
    path: 'notes/Release v1.2.md',
    editor: 'markdown',
  },
  {
    from: 'New file',
    typed: 'v2.final',
    path: 'notes/v2.final.md',
    editor: 'markdown',
  },
  {
    from: 'a link',
    typed: 'helper.py',
    path: 'notes/helper.py',
    editor: 'text',
  },
  {
    from: 'a link',
    typed: 'Dr. Smith',
    path: 'notes/Dr. Smith.md',
    editor: 'markdown',
  },
] as const;

function requestedPath(creation: (typeof CREATIONS)[number]): string {
  if (creation.from === 'a link')
    return createPagePathFromSeed({ initialDir: 'notes', suggestedName: creation.typed });
  const destination = newItemDestination({
    kind: 'file',
    initialDir: 'notes',
    fileName: creation.typed,
  });
  if (!destination.ok) throw new Error(destination.reason);
  return destination.path;
}

function registeredPath(probe: LocalHostProbe, path: string): string | undefined {
  const registry = probe.server.localBrain.storage.docRegistry;
  const id = registry.idForPath(path);
  return id === undefined ? undefined : registry.pathForId(id);
}

test.each(CREATIONS)(
  'creating $typed from $from on the local host makes $path and opens it in the $editor editor',
  async (creation) => {
    await withHarnessLocalHost(new Map([['notes/intro.md', utf8('# Intro\n')]]), async (probe) => {
      expect(requestedPath(creation)).toBe(creation.path);
      const response = await cliFetch(`http://127.0.0.1:${probe.port}/api/create-page`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: requestedPath(creation) }),
      });
      const body = await response.text();
      expect(response.status, body).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ docName: creation.path });
      expect(registeredPath(probe, creation.path)).toBe(creation.path);

      await probe.server.localBrain.files.reconcile();
      const folder = probe.server.localBrain.project.folder;
      await expect
        .poll(() => readFile(join(folder, creation.path), 'utf8').catch(() => null), {
          timeout: 15_000,
          interval: 100,
        })
        .toBe('');
      if (!creation.path.endsWith('.md'))
        await expect(access(join(folder, `${creation.path}.md`))).rejects.toThrow();
      expect(await fileTreeOpening(probe.port, creation.path)).toEqual({
        kind: 'document',
        docName: creation.path,
        editor: creation.editor,
      });
    });
  },
);

const INLINE_NAMINGS = [
  { typed: 'test.py', path: 'notes/test.py', editor: 'text' },
  {
    typed: 'Release v1.2',
    path: 'notes/Release v1.2.md',
    editor: 'markdown',
  },
] as const;

async function postJson(port: number, route: string, payload: unknown): Promise<unknown> {
  const response = await cliFetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.text();
  expect(response.status, `${route} ${body}`).toBe(200);
  return JSON.parse(body);
}

test.each(INLINE_NAMINGS)(
  'the sidebar names new file $typed as $path, which the local host creates and opens in the $editor editor',
  async (naming) => {
    await withHarnessLocalHost(new Map([['notes/intro.md', utf8('# Intro\n')]]), async (probe) => {
      const placeholder = createTreePlaceholder('file', 'notes', ['notes/intro.md']);
      const named = namedPlaceholderDestination(placeholder.renamePath, `notes/${naming.typed}`);
      expect(named).toBe(naming.path);

      expect(await postJson(probe.port, '/api/create-page', { path: named })).toMatchObject({
        docName: naming.path,
      });

      await probe.server.localBrain.files.reconcile();
      const folder = probe.server.localBrain.project.folder;
      await expect
        .poll(() => readFile(join(folder, naming.path), 'utf8').catch(() => null), {
          timeout: 15_000,
          interval: 100,
        })
        .toBe('');
      expect(registeredPath(probe, naming.path)).toBe(naming.path);
      expect(await fileTreeOpening(probe.port, naming.path)).toEqual({
        kind: 'document',
        docName: naming.path,
        editor: naming.editor,
      });
    });
  },
);

test('undoing a sidebar new file named test.py on the local host removes test.py', async () => {
  await withHarnessLocalHost(new Map([['notes/intro.md', utf8('# Intro\n')]]), async (probe) => {
    await postJson(probe.port, '/api/create-page', { path: 'notes/test.py' });
    await probe.server.localBrain.files.reconcile();
    const file = join(probe.server.localBrain.project.folder, 'notes/test.py');
    await expect
      .poll(() => readFile(file, 'utf8').catch(() => null), { timeout: 15_000, interval: 100 })
      .toBe('');

    await postJson(probe.port, '/api/delete-path', { kind: 'file', path: 'notes/test.py' });

    await probe.server.localBrain.files.reconcile();
    await expect
      .poll(
        () =>
          access(file).then(
            () => 'present',
            () => 'absent',
          ),
        { timeout: 15_000, interval: 100 },
      )
      .toBe('absent');
    expect(registeredPath(probe, 'notes/test.py')).toBeUndefined();
  });
});
