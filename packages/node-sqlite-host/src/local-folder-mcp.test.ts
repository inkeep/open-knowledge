import type { Dirent } from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { discoverLocalBrains } from '@inkeep/openknowledge-local-brain';
import type { ExecCatalogRequest } from '@inkeep/openknowledge-server/storage-runtime';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  isPublicationArtifactOf,
  isUnhiddenOrPublicationArtifact,
} from '../../daemon/src/publication-artifact.test-helper.ts';
import { registryWriteAdvisoryTargets } from '../../server/src/write-advisory-links.ts';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

let root: string;
let folder: string;
let stateRoot: string;
let server: LocalFolderHost | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-mcp-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'notes');
  stateRoot = join(root, 'state');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'note.md'), '# Initial\n');
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<LocalFolderHost> {
  server = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot,
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  return server;
}

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await wait(50);
  }
}

const text = (result: unknown) => JSON.stringify(result);

test('the folder host serves the brain tools from its own runtime, and writes reach the editor and disk', async () => {
  const booted = await boot();
  const url = `${booted.url}/brain-mcp`;
  const probe = await fetch(url, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const [entry] = discoverLocalBrains({ stateRoot });
  expect(entry).toMatchObject({ kind: 'imported', projectRoot: folder });
  expect(probe.headers.get('openknowledge-brain-contract')).toBe('2');
  expect(probe.headers.get('openknowledge-brain-id')).toBe(
    entry?.kind === 'imported' ? entry.projectId : '',
  );

  const client = await connectFetchMcpClient(url, fetch);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(['exec', 'versions', 'skills', 'search']));
    expect(tools).not.toContain('write');
    expect(tools).not.toContain('edit');

    const read = await client.callTool({ name: 'exec', arguments: { command: 'cat note.md' } });
    expect(text(read)).toContain('# Initial');

    const written = await client.callTool({
      name: 'exec',
      arguments: { command: "printf '# From an agent\\n' > added.md" },
    });
    expect(written.isError, text(written)).not.toBe(true);
    const onDisk = await eventually(
      () => readFile(join(folder, 'added.md'), 'utf8').catch(() => ''),
      (value) => value.length > 0,
    );
    expect(onDisk).toBe('# From an agent\n');
    const editorView = await booted.runtime.application.documentReadService.readDoc(
      storedDocumentPath('added.md'),
    );
    expect(editorView).toMatchObject({ ok: true, content: '# From an agent\n' });

    await writeFile(join(folder, 'note.md'), '# Edited on disk\n');
    const reread = await eventually(
      async () => {
        await booted.localBrain.files.reconcile();
        return text(await client.callTool({ name: 'exec', arguments: { command: 'cat note.md' } }));
      },
      (value) => value.includes('# Edited on disk'),
    );
    expect(reread).toContain('# Edited on disk');

    const comments = await client.callTool({
      name: 'comments',
      arguments: { op: { kind: 'list' } },
    });
    expect(comments.isError, text(comments)).not.toBe(true);
    const mentionable = await fetch(`${booted.url}/v1/local/comments/mention-candidates`);
    expect(mentionable.status, await mentionable.clone().text()).toBe(200);
    expect(await mentionable.json()).toMatchObject({ items: expect.any(Array), nextCursor: null });
  } finally {
    await client.close();
  }
});

interface ExecStructured {
  readonly stdout: string;
  readonly advisories: {
    readonly path: string;
    readonly warnings?: { code: string; detail: string }[];
  }[];
}

test('exec describes the page components, and a write that gives one a prop it does not take gets its props back, but code that quotes one does not', {
  timeout: 60_000,
}, async () => {
  const booted = await boot();
  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  const exec = async (command: string) => {
    const result = await client.callTool({ name: 'exec', arguments: { command } });
    expect(result.isError, text(result)).not.toBe(true);
    return result.structuredContent as unknown as ExecStructured;
  };
  try {
    const execTool = (await client.listTools()).tools.find((tool) => tool.name === 'exec');
    expect(JSON.stringify(execTool?.inputSchema)).toContain(
      'Run `components` to list the components that a page can use.',
    );
    expect((await exec('components')).stdout).toContain(
      'Callout: A note, tip or warning that stands out.',
    );
    expect((await exec('components Callout')).stdout).toContain(
      '- title?: string. A heading above the body.',
    );

    const misused = await exec(
      'cat > plan.md <<\'EOF\'\n# Plan\n\n<Callout kind="tip" type="hint">\nShip it.\n</Callout>\n\nSee <Mirror src="api-spec" name="auth" size="large" /> for the flow.\n\n<Callout type="">\nLater.\n</Callout>\nEOF',
    );
    expect(misused.advisories.flatMap((advisory) => advisory.warnings ?? [])).toEqual([
      {
        code: 'component_prop_invalid',
        detail: expect.stringContaining(
          '<Callout> on line 3 has no prop kind.\n<Callout> on line 3 sets type to "hint", a value that Callout does not allow.\n<Callout> on line 9 sets type to "", a value that Callout does not allow.\nCallout props:\n- type?: "note" | "tip"',
        ),
      },
      {
        code: 'component_prop_invalid',
        detail: expect.stringContaining(
          '<Mirror> on line 7 has no prop size.\nMirror props:\n- src: string.',
        ),
      },
    ]);

    const fixed = await exec(
      'cat > shipped.md <<\'EOF\'\n# Plan\n\n<Callout type="tip">\nShip it.\n</Callout>\n\n<Mirror src="api-spec" anchor="auth" />\n\n<img src="./diagram.png" alt="Flow" crossorigin="" />\n\nWrite `<Callout kind="tip">` for a tip.\n\n```mdx\n<Callout kind="tip">Example.</Callout>\n```\nEOF',
    );
    expect(fixed.advisories.flatMap((advisory) => advisory.warnings ?? [])).toEqual([]);
  } finally {
    await client.close();
  }
});

const canLockFiles = process.platform !== 'win32' && process.getuid?.() !== 0;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const LISTED_MTIME = /[A-Z][a-z]{2} [ \d]\d \d\d:\d\d|\d{4}-\d\d-\d\dT[\d:.]+Z/g;

function withoutTimings(structured: unknown): unknown {
  const result = structured as { stdout: string };
  return { ...result, stdout: result.stdout.replace(LISTED_MTIME, '<mtime>') };
}

const quiet = {
  stderr: '',
  exitCode: 0,
  cwd: '/brain',
  enrichedPaths: [],
  wrote: [],
  unchanged: [],
  advisories: [],
};

const page = (path: string, legacyStem: string, title: string) => ({
  path,
  docName: legacyStem,
  version: expect.stringMatching(/^[^.]+\.\d+$/),
  title,
  frontmatter: {},
  backlinkCount: 0,
  backlinks: [],
  commentCount: 0,
});

const LOCAL_ASSET_BATTERY: ReadonlyArray<readonly [command: string, expected: unknown]> = [
  [
    'ls -la',
    {
      ...quiet,
      stdout:
        'total 6\n' +
        'drwxr-xr-x 1 user user     0 <mtime> .\n' +
        'drwxr-xr-x 1 user user     0 <mtime> ..\n' +
        'drwxr-xr-x 1 user user     0 <mtime> docs\n' +
        'drwxr-xr-x 1 user user     0 <mtime> img\n' +
        '-rw-r--r-- 1 user user    70 <mtime> logo.png\n' +
        '-rw-r--r-- 1 user user    30 <mtime> note.md\n',
    },
  ],
  [
    'ls -R',
    {
      ...quiet,
      stdout:
        '.:\ndocs\nimg\nlogo.png\nnote.md\n\n./docs:\na.md\nphoto.png\n\n./img:\nlogo.png\nreadme.md\n',
    },
  ],
  [
    'find . -type f | sort',
    {
      ...quiet,
      stdout:
        './docs/a.md\n./docs/photo.png\n./img/logo.png\n./img/readme.md\n./logo.png\n./note.md\n',
    },
  ],
  [
    'stat logo.png',
    {
      ...quiet,
      stdout:
        '  File: logo.png\n  Size: 70\t\tBlocks: 1\nAccess: (0644/-rw-r--r--)\nModify: <mtime>\n',
    },
  ],
  [
    'du -a',
    {
      ...quiet,
      stdout:
        '1\tdocs/a.md\n1\tdocs/photo.png\n1\tdocs\n1\timg/logo.png\n1\timg/readme.md\n1\timg\n1\tlogo.png\n1\tnote.md\n1\t.\n',
    },
  ],
  [
    'cat note.md logo.png',
    {
      ...quiet,
      stdout: '# Note\n\n![logo](img/logo.png)\n',
      stderr: 'cat: logo.png: binary file, not readable as text (see filesRead)\n',
      exitCode: 1,
      enrichedPaths: [page('/brain/note.md', 'note', 'Note')],
      warnings: [
        {
          code: 'file_binary_not_read',
          detail: expect.stringContaining('File /logo.png is binary'),
        },
      ],
      filesRead: [{ path: '/brain/logo.png', type: 'image/png', size: 70 }],
    },
  ],
  [
    'grep -r logo .',
    {
      ...quiet,
      stdout: 'note.md:![logo](img/logo.png)\n',
      stderr:
        'grep: docs/photo.png: binary file, not readable as text\n' +
        'grep: img/logo.png: binary file, not readable as text\n' +
        'grep: logo.png: binary file, not readable as text\n',
      exitCode: 2,
      enrichedPaths: [page('/brain/note.md', 'note', 'Note')],
      warnings: [
        {
          code: 'file_binary_not_read',
          detail: expect.stringContaining(
            'Files /docs/photo.png, /img/logo.png, /logo.png are binary',
          ),
        },
      ],
    },
  ],
  [
    'rm -f logo.png',
    { ...quiet, stdout: '', wrote: [{ path: '/brain/logo.png', op: 'delete', kind: 'asset' }] },
  ],
  [
    'rm logo.png',
    {
      ...quiet,
      stdout: '',
      stderr: "rm: cannot remove 'logo.png': No such file or directory\n",
      exitCode: 1,
    },
  ],
  [
    'echo x > logo.png',
    {
      ...quiet,
      stdout: '',
      wrote: [{ path: '/brain/logo.png', op: 'create', bytes: 2 }],
      advisories: [{ path: '/brain/logo.png', brokenLinks: [] }],
    },
  ],
  [
    'mkdir notes && echo x > notes.md',
    {
      ...quiet,
      stdout: '',
      wrote: [
        { path: '/brain/notes', op: 'mkdir' },
        { path: '/brain/notes.md', op: 'create', bytes: 2 },
      ],
      advisories: [{ path: '/brain/notes.md', brokenLinks: [] }],
    },
  ],
  [
    'mv docs archive',
    {
      ...quiet,
      stdout: '',
      wrote: [{ path: '/brain/archive', op: 'rename', from: '/brain/docs' }],
    },
  ],
];

async function contentTree(
  dir: string,
  prefix = '',
  readDirectory: (path: string) => Promise<Dirent[]> = (path) =>
    readdir(path, { withFileTypes: true }),
): Promise<string[] | { incomplete: string }> {
  const entries: string[] = [];
  let children: Dirent[];
  try {
    children = await readDirectory(dir);
  } catch (error) {
    if (prefix && error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return { incomplete: dir };
    throw error;
  }
  for (const entry of children) {
    if (!prefix && !isUnhiddenOrPublicationArtifact(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const subtree = await contentTree(join(dir, entry.name), path, readDirectory);
      if (!Array.isArray(subtree)) return subtree;
      entries.push(`${path}/`, ...subtree);
    } else entries.push(path);
  }
  return entries.sort();
}

test('a content-tree observation declines a directory renamed during the walk', async () => {
  await mkdir(join(folder, 'moving'));
  await writeFile(join(folder, 'moving/page.md'), '# Moving\n');
  let moved = false;
  const snapshot = await contentTree(folder, '', async (path) => {
    const entries = await readdir(path, { withFileTypes: true });
    if (path === folder && !moved) {
      moved = true;
      await rename(join(folder, 'moving'), join(folder, 'moved'));
    }
    return entries;
  });
  expect(snapshot).toEqual({ incomplete: join(folder, 'moving') });
  expect(await contentTree(folder)).toEqual(['moved/', 'moved/page.md', 'note.md']);
});

test('a content-tree observation refuses root absence and non-absence read errors', async () => {
  await expect(contentTree(join(folder, 'absent'))).rejects.toMatchObject({ code: 'ENOENT' });
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  await expect(
    contentTree(folder, '', async () => {
      throw denied;
    }),
  ).rejects.toBe(denied);
});

async function liveAssets(booted: LocalFolderHost) {
  return booted.localBrain.storage.docRegistry
    .folderGraph()
    .flatMap((folder) => (folder.assets ?? []).map((asset) => asset.path))
    .sort();
}

test('exec on a folder brain lists, reads and deletes images on disk as brain files, and a folder move carries them with the directory', async () => {
  await writeFile(join(folder, 'note.md'), '# Note\n\n![logo](img/logo.png)\n');
  await mkdir(join(folder, 'img'));
  await writeFile(join(folder, 'img/logo.png'), PNG);
  await writeFile(join(folder, 'img/readme.md'), '# Images\n');
  await mkdir(join(folder, 'docs'));
  await writeFile(join(folder, 'docs/a.md'), '# A\n');
  await writeFile(join(folder, 'docs/photo.png'), PNG);
  await writeFile(join(folder, 'logo.png'), PNG);
  const booted = await opened(await boot());
  expect(await liveAssets(booted)).toEqual(['docs/photo.png', 'img/logo.png', 'logo.png']);
  const persistence = booted.localBrain.storage.collaborationPersistence;
  const mirrored = await eventually(
    () =>
      Promise.all(
        ['note.md', 'img/readme.md', 'docs/a.md'].map(
          async (path) =>
            (await persistence.readMirroredHead?.(storedDocumentPath(path)))?.ok === true,
        ),
      ),
    (heads) => heads.every(Boolean),
  );
  expect(mirrored).toEqual([true, true, true]);

  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    for (const [command, expected] of LOCAL_ASSET_BATTERY) {
      const result = await client.callTool({ name: 'exec', arguments: { command } });
      expect(result.isError, command).toBeUndefined();
      expect(withoutTimings(result.structuredContent), command).toEqual(expected);
    }
  } finally {
    await client.close();
  }

  const expectedDisk = [
    'archive/',
    'archive/a.md',
    'archive/photo.png',
    'img/',
    'img/logo.png',
    'img/readme.md',
    'logo.png.md',
    'note.md',
    'notes.md',
    'notes/',
  ];
  const disk = await eventually(
    () => contentTree(folder),
    (entries) => JSON.stringify(entries) === JSON.stringify(expectedDisk),
  );
  expect(disk).toEqual(expectedDisk);
  expect(await readFile(join(folder, 'logo.png.md'), 'utf8')).toBe('x\n');
  expect(
    (
      await booted.localBrain.project.db.query(
        'SELECT name, deleted_at IS NOT NULL AS deleted FROM folders ORDER BY name',
      )
    ).rows,
  ).toEqual([
    { name: 'archive', deleted: 0 },
    { name: 'img', deleted: 0 },
    { name: 'notes', deleted: 0 },
  ]);
  expect(await readFile(join(folder, 'archive/photo.png'))).toEqual(PNG);
  expect(await liveAssets(booted)).toEqual(['archive/photo.png', 'img/logo.png']);
}, 60_000);

test('an svg written by exec on a folder brain lands as a Markdown file the folder owns, and files still settle', async () => {
  const booted = await boot();
  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: "echo '<svg/>' > icon.svg" },
    });
    expect(result.isError).toBeUndefined();
  } finally {
    await client.close();
  }

  const disk = await eventually(
    async () => ({
      written: await readFile(join(folder, 'icon.svg.md'), 'utf8').catch(() => ''),
      captures: (await readdir(folder)).filter(
        (name) => name.startsWith('icon.svg.md.') || isPublicationArtifactOf(name, 'icon.svg.md'),
      ),
    }),
    ({ written, captures }) => written !== '' && captures.length === 0,
  );
  expect(disk.written).toBe('<svg/>\n');
  await booted.localBrain.files.reconcile();
  await expect(booted.localBrain.files.withFilesSettled(async () => 'settled')).resolves.toBe(
    'settled',
  );
}, 60_000);

test('exec rm -r of a folder removes and reports its images, and exec mv of a folder rewrites outer links to its images on disk', async () => {
  await mkdir(join(folder, 'rr'));
  await writeFile(join(folder, 'rr/page.md'), '# RR\n');
  await writeFile(join(folder, 'rr/pic.png'), PNG);
  await mkdir(join(folder, 'mc'));
  await writeFile(join(folder, 'mc/page.md'), '# MC\n');
  await writeFile(join(folder, 'mc/pic.png'), PNG);
  await writeFile(join(folder, 'outer.md'), '# Outer\n\n![](mc/pic.png)\n');
  const booted = await boot();
  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const removed = await client.callTool({ name: 'exec', arguments: { command: 'rm -r rr' } });
    expect((removed.structuredContent as { wrote: unknown }).wrote).toEqual([
      { path: '/brain/rr/page.md', op: 'delete' },
      { path: '/brain/rr/pic.png', op: 'delete', kind: 'asset' },
      { path: '/brain/rr', op: 'delete' },
    ]);
    const moved = await client.callTool({ name: 'exec', arguments: { command: 'mv mc mc2' } });
    expect((moved.structuredContent as { wrote: unknown }).wrote).toEqual([
      { path: '/brain/mc2', op: 'rename', from: '/brain/mc' },
      { path: '/brain/outer.md', op: 'update', bytes: 26 },
    ]);
  } finally {
    await client.close();
  }

  const expectedDisk = ['mc2/', 'mc2/page.md', 'mc2/pic.png', 'note.md', 'outer.md'];
  const disk = await eventually(
    () => contentTree(folder),
    (entries) => JSON.stringify(entries) === JSON.stringify(expectedDisk),
  );
  expect(disk).toEqual(expectedDisk);
  expect(
    await eventually(
      () => readFile(join(folder, 'outer.md'), 'utf8'),
      (value) => value.includes('mc2/pic.png'),
    ),
  ).toBe('# Outer\n\n![](mc2/pic.png)\n');
  expect(await readFile(join(folder, 'mc2/pic.png'))).toEqual(PNG);
  expect(await liveAssets(booted)).toEqual(['mc2/pic.png']);
  const pass = await booted.localBrain.files.reconcile();
  expect(pass).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
}, 60_000);

test('exec advisories resolve images an exec just moved or copied, before they reach disk', {
  timeout: 60_000,
}, async () => {
  await mkdir(join(folder, 'mc'));
  await writeFile(join(folder, 'mc/page.md'), '# MC\n');
  await writeFile(join(folder, 'mc/pic.png'), PNG);
  await writeFile(join(folder, 'outer.md'), '# Outer\n\n![](mc/pic.png)\n\n[MC](mc/)\n');
  await writeFile(join(folder, 'linker.md'), '# Linker\n\n![](copy.png)\n');
  const booted = await boot();
  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const moved = await client.callTool({ name: 'exec', arguments: { command: 'mv mc mc2' } });
    expect(moved.isError, text(moved)).not.toBe(true);
    expect(moved.structuredContent).toMatchObject({
      wrote: [
        { path: '/brain/mc2', op: 'rename', from: '/brain/mc' },
        { path: '/brain/outer.md', op: 'update' },
      ],
    });
    const { advisories } = moved.structuredContent as {
      advisories: {
        path: string;
        brokenLinks: { href: string }[];
        warnings?: { code: string }[];
      }[];
    };
    expect(advisories.map((advisory) => advisory.path)).toEqual(['/brain/outer.md']);
    expect(advisories.flatMap((advisory) => advisory.warnings ?? [])).toEqual([]);
    expect(advisories.flatMap((advisory) => advisory.brokenLinks.map((link) => link.href))).toEqual(
      [],
    );
    const copied = await client.callTool({
      name: 'exec',
      arguments: { command: 'cp mc2/pic.png copy.png && cat linker.md', advise: true },
    });
    expect(copied.isError, text(copied)).not.toBe(true);
    expect(copied.structuredContent).toMatchObject({
      advisories: [{ path: '/brain/linker.md', brokenLinks: [] }],
    });
  } finally {
    await client.close();
  }
});

test('images added, renamed, edited and deleted on disk follow into the brain, and exec copies and moves of an image land on disk', async () => {
  await mkdir(join(folder, 'img'));
  await writeFile(join(folder, 'img/a.png'), PNG);
  const booted = await opened(await boot());
  const registry = booted.localBrain.storage.docRegistry;
  const original = registry.resolveAssetPath('img/a.png');
  expect(original).toMatchObject({ path: 'img/a.png', byteLength: PNG.byteLength });

  await writeFile(join(folder, 'added.png'), PNG);
  await booted.localBrain.files.reconcile();
  expect(await liveAssets(booted)).toEqual(['added.png', 'img/a.png']);

  await rename(join(folder, 'img/a.png'), join(folder, 'img/renamed.png'));
  await booted.localBrain.files.reconcile();
  expect(registry.resolveAssetPath('img/renamed.png')?.assetId).toBe(original?.assetId);

  const larger = Buffer.concat([PNG, Buffer.from('trailing bytes')]);
  await writeFile(join(folder, 'img/renamed.png'), larger);
  await booted.localBrain.files.reconcile();
  expect(registry.resolveAssetPath('img/renamed.png')).toMatchObject({
    assetId: original?.assetId,
    byteLength: larger.byteLength,
  });

  await rm(join(folder, 'added.png'));
  await booted.localBrain.files.reconcile();
  expect(await liveAssets(booted)).toEqual(['img/renamed.png']);

  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const copied = await client.callTool({
      name: 'exec',
      arguments: { command: 'cp img/renamed.png copy.png && mv img/renamed.png moved.png' },
    });
    expect((copied.structuredContent as { wrote: unknown }).wrote).toEqual([
      { path: '/brain/copy.png', op: 'create', kind: 'asset' },
      { path: '/brain/moved.png', op: 'rename', from: '/brain/img/renamed.png', kind: 'asset' },
    ]);
  } finally {
    await client.close();
  }
  const expectedDisk = ['copy.png', 'img/', 'moved.png', 'note.md'];
  const disk = await eventually(
    () => contentTree(folder),
    (entries) => JSON.stringify(entries) === JSON.stringify(expectedDisk),
  );
  expect(disk).toEqual(expectedDisk);
  expect(await readFile(join(folder, 'copy.png'))).toEqual(larger);
  expect(await readFile(join(folder, 'moved.png'))).toEqual(larger);
  expect(registry.resolveAssetPath('moved.png')?.assetId).toBe(original?.assetId);
}, 60_000);

test('exec on a folder brain refuses to move or copy an image to a name this computer cannot hold, and leaves the disk as it was', async () => {
  await mkdir(join(folder, 'img'));
  await writeFile(join(folder, 'img/logo.png'), PNG);
  const booted = await opened(await boot());
  const registry = booted.localBrain.storage.docRegistry;
  const logo = registry.resolveAssetPath('img/logo.png')?.assetId;
  expect(logo).toBeDefined();

  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const commands = ["mv img/logo.png 'img/a\\b.png'", "cp img/logo.png 'img/c\\d.png'"];
    commands.push(
      'mv img/logo.png img/nul.png',
      'cp img/logo.png img/AUX.png',
      "mv img/logo.png 'img/logo.png '",
    );
    for (const command of commands) {
      const refused = await client.callTool({ name: 'exec', arguments: { command } });
      expect(refused.isError, command).toBe(true);
      expect(text(refused), command).toContain('invalid-name');
    }
  } finally {
    await client.close();
  }
  expect(registry.resolveAssetPath('img/logo.png')?.assetId).toBe(logo);
  expect(await readdir(join(folder, 'img'))).toEqual(['logo.png']);
}, 60_000);

test('exec refuses Windows device names on every host and leaves the image in place', async () => {
  await mkdir(join(folder, 'img'));
  await writeFile(join(folder, 'img/logo.png'), PNG);
  const booted = await opened(await boot());
  const registry = booted.localBrain.storage.docRegistry;
  const logo = registry.resolveAssetPath('img/logo.png')?.assetId;
  expect(logo).toBeDefined();

  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    for (const command of [
      'cp img/logo.png img/COM0.png',
      "cp img/logo.png 'img/LPT\u00b9.png'",
      "mv img/logo.png 'img/con .png'",
    ]) {
      const result = await client.callTool({ name: 'exec', arguments: { command } });
      expect(result.isError, text(result)).toBe(true);
      expect(text(result)).toContain('invalid-name');
    }
  } finally {
    await client.close();
  }
  expect(await readdir(join(folder, 'img'))).toEqual(['logo.png']);
  expect(registry.resolveAssetPath('img/logo.png')?.assetId).toBe(logo);
  expect(await readFile(join(folder, 'img/logo.png'))).toEqual(PNG);
}, 60_000);

test('an exec copy whose source the same command deletes keeps the copied bytes on disk, and an unreadable image does not stall the folder', async () => {
  const second = Buffer.concat([PNG, Buffer.from('second image')]);
  await mkdir(join(folder, 'd1'));
  await writeFile(join(folder, 'a.png'), PNG);
  await writeFile(join(folder, 'd1/b.png'), second);
  await writeFile(join(folder, 'locked.png'), PNG);
  await chmod(join(folder, 'locked.png'), 0o000);
  const booted = await opened(await boot());
  expect(await liveAssets(booted)).toEqual(expect.arrayContaining(['a.png', 'd1/b.png']));

  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({
      name: 'exec',
      arguments: { command: 'cp a.png kept.png && rm a.png && cp -r d1 d2 && rm -r d1' },
    });
    expect(result.isError).not.toBe(true);
  } finally {
    await client.close();
  }
  const expectedDisk = ['d2/', 'd2/b.png', 'kept.png', 'locked.png', 'note.md'];
  const disk = await eventually(
    () => contentTree(folder),
    (entries) => JSON.stringify(entries) === JSON.stringify(expectedDisk),
  );
  expect(disk).toEqual(expectedDisk);
  expect(await readFile(join(folder, 'kept.png'))).toEqual(PNG);
  expect(await readFile(join(folder, 'd2/b.png'))).toEqual(second);
  await expect(booted.localBrain.files.reconcile()).resolves.toBeDefined();
  const unreadable = await readFile(join(folder, 'locked.png')).then(
    () => false,
    () => true,
  );
  if (unreadable) expect(await liveAssets(booted)).not.toContain('locked.png');
  await chmod(join(folder, 'locked.png'), 0o644);
  expect(await readFile(join(folder, 'locked.png'))).toEqual(PNG);
}, 60_000);

async function pausedLane() {
  const booted = await opened(await boot());
  await booted.localBrain.files.close();
  const { storage } = booted.localBrain;
  const catalog = (request: Partial<ExecCatalogRequest>) =>
    storage.docRegistry.runExecCommit(
      async (plan) => {
        if (!plan.ok) throw new Error(`catalog refused: ${plan.reason}`);
        await storage.transactCanonical((tx) => plan.sql(tx as never));
        plan.settle();
      },
      {
        deletedDocs: [],
        deletedFolders: [],
        renamedDocs: [],
        createdFolders: [],
        createdDocs: [],
        createdAssets: [],
        attribution: { actor: 'agent-test', session: 'session-test', summary: undefined },
        ...request,
      },
    );
  return { booted, registry: storage.docRegistry, lane: booted.localBrain.assets, catalog };
}

const EDITED = Buffer.concat([PNG, Buffer.from('edited on disk')]);

test('an image edited on disk when its row is deleted keeps the edit and returns as a new image', async () => {
  await writeFile(join(folder, 'a.png'), PNG);
  const { registry, lane, catalog } = await pausedLane();
  const original = registry.resolveAssetPath('a.png')?.assetId;
  expect(original).toBeDefined();

  await writeFile(join(folder, 'a.png'), EDITED);
  await catalog({ deletedAssets: ['a.png'] });
  await lane.reconcile();

  expect(await readFile(join(folder, 'a.png'))).toEqual(EDITED);
  const returned = registry.resolveAssetPath('a.png');
  expect(returned?.byteLength).toBe(EDITED.byteLength);
  expect(returned?.assetId).not.toBe(original);
}, 60_000);

test('an image the catalog moves after an edit on disk moves with the edit and keeps its identity', async () => {
  await writeFile(join(folder, 'b.png'), PNG);
  const { registry, lane, catalog } = await pausedLane();
  const original = registry.resolveAssetPath('b.png')?.assetId;

  await writeFile(join(folder, 'b.png'), EDITED);
  await catalog({ renamedAssets: [{ from: 'b.png', to: 'b2.png' }] });
  await lane.reconcile();

  expect(await contentTree(folder)).toEqual(['b2.png', 'note.md']);
  expect(await readFile(join(folder, 'b2.png'))).toEqual(EDITED);
  expect(registry.resolveAssetPath('b2.png')).toMatchObject({
    assetId: original,
    byteLength: EDITED.byteLength,
  });
}, 60_000);

test('a catalog move onto an occupied name or through a symlinked folder leaves every file where it is', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-mcp-outside-')));
  try {
    await writeFile(join(outside, 'x.png'), EDITED);
    await writeFile(join(folder, 'c.png'), PNG);
    await writeFile(join(folder, 'd.png'), PNG);
    await symlink(join(outside, 'x.png'), join(folder, 'taken.png'));
    await symlink(outside, join(folder, 'linked'));
    const { registry, lane, catalog } = await pausedLane();

    await catalog({
      createdFolders: ['linked'],
      renamedAssets: [
        { from: 'c.png', to: 'taken.png' },
        { from: 'd.png', to: 'linked/d.png' },
      ],
    });
    await expect(lane.reconcile()).resolves.toBeUndefined();

    expect(await readFile(join(folder, 'c.png'))).toEqual(PNG);
    expect(await readFile(join(folder, 'd.png'))).toEqual(PNG);
    expect(await readlink(join(folder, 'taken.png'))).toBe(join(outside, 'x.png'));
    expect(await readdir(outside)).toEqual(['x.png']);
    expect(await readFile(join(outside, 'x.png'))).toEqual(EDITED);
    expect(registry.resolveAssetPath('taken.png')).toBeDefined();
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
}, 60_000);

test('a copy that cannot land keeps its only source on disk until it can, and a deleted image handed back to a new copy at its own path keeps its bytes', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-mcp-outside-')));
  try {
    await writeFile(join(folder, 'a.png'), PNG);
    await writeFile(join(folder, 'h.png'), EDITED);
    await symlink(outside, join(folder, 'linked'));
    const { booted, registry, lane, catalog } = await pausedLane();

    await catalog({
      createdFolders: ['linked'],
      createdAssets: [{ from: 'a.png', to: 'linked/b.png' }],
      deletedAssets: ['a.png'],
    });
    await catalog({ createdAssets: [{ from: 'h.png', to: 'h2.png' }] });
    await catalog({ deletedAssets: ['h.png'] });
    await catalog({ renamedAssets: [{ from: 'h2.png', to: 'h.png' }] });
    await lane.reconcile();

    expect(await readFile(join(folder, 'a.png'))).toEqual(PNG);
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(folder, 'h.png'))).toEqual(EDITED);
    expect(await liveAssets(booted)).toEqual(['h.png', 'linked/b.png']);

    await rm(join(folder, 'linked'));
    await lane.reconcile();
    expect(await readFile(join(folder, 'a.png'))).toEqual(PNG);
    await mkdir(join(folder, 'linked'));
    await lane.reconcile();
    expect(await readFile(join(folder, 'linked/b.png'))).toEqual(PNG);
    expect(await contentTree(folder)).toEqual(['h.png', 'linked/', 'linked/b.png', 'note.md']);
    expect(registry.resolveAssetPath('h.png')?.byteLength).toBe(EDITED.byteLength);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
}, 60_000);

test('a copy onto the name of a deleted image lands from a source deleted in the same exec', async () => {
  await writeFile(join(folder, 'a.png'), PNG);
  await writeFile(join(folder, 'b.png'), EDITED);
  const { booted, registry, lane, catalog } = await pausedLane();

  await catalog({ deletedAssets: ['b.png'] });
  await catalog({ createdAssets: [{ from: 'a.png', to: 'b.png' }] });
  await catalog({ deletedAssets: ['a.png'] });
  await lane.reconcile();

  expect(await contentTree(folder)).toEqual(['b.png', 'note.md']);
  expect(await readFile(join(folder, 'b.png'))).toEqual(PNG);
  expect(await liveAssets(booted)).toEqual(['b.png']);
  expect(registry.resolveAssetPath('b.png')?.byteLength).toBe(PNG.byteLength);
}, 60_000);

test('a catalog move onto a deleted image lands in one pass, and a move onto an uncataloged file takes that file and brings its source back as a new image', async () => {
  await writeFile(join(folder, 'a.png'), PNG);
  await writeFile(join(folder, 'b.png'), EDITED);
  await writeFile(join(folder, 'c.png'), PNG);
  const { booted, registry, lane, catalog } = await pausedLane();
  const original = registry.resolveAssetPath('a.png')?.assetId;
  const blocked = registry.resolveAssetPath('c.png')?.assetId;

  await catalog({ deletedAssets: ['b.png'] });
  await catalog({
    renamedAssets: [
      { from: 'a.png', to: 'b.png' },
      { from: 'c.png', to: 'd.png' },
    ],
  });
  await writeFile(join(folder, 'd.png'), EDITED);
  await lane.reconcile();

  expect(await contentTree(folder)).toEqual(['b.png', 'c.png', 'd.png', 'note.md']);
  expect(await readFile(join(folder, 'b.png'))).toEqual(PNG);
  expect(await readFile(join(folder, 'c.png'))).toEqual(PNG);
  expect(await liveAssets(booted)).toEqual(['b.png', 'd.png']);
  expect(registry.resolveAssetPath('b.png')?.assetId).toBe(original);

  await lane.reconcile();
  expect(await contentTree(folder)).toEqual(['b.png', 'c.png', 'd.png', 'note.md']);
  expect(await liveAssets(booted)).toEqual(['b.png', 'c.png', 'd.png']);
  expect(registry.resolveAssetPath('b.png')?.assetId).toBe(original);
  expect(registry.resolveAssetPath('d.png')).toMatchObject({
    assetId: blocked,
    byteLength: EDITED.byteLength,
  });
  expect(registry.resolveAssetPath('c.png')?.assetId).not.toBe(blocked);
  expect(await readFile(join(folder, 'c.png'))).toEqual(PNG);
}, 60_000);

test('a catalog move that left the old name linked to the same file drops the old name', async () => {
  await writeFile(join(folder, 'a.png'), PNG);
  const { booted, registry, lane, catalog } = await pausedLane();
  const original = registry.resolveAssetPath('a.png')?.assetId;

  await catalog({ renamedAssets: [{ from: 'a.png', to: 'b.png' }] });
  await link(join(folder, 'a.png'), join(folder, 'b.png'));
  await lane.reconcile();

  expect(await contentTree(folder)).toEqual(['b.png', 'note.md']);
  expect(await liveAssets(booted)).toEqual(['b.png']);
  expect(registry.resolveAssetPath('b.png')?.assetId).toBe(original);
}, 60_000);

test.skipIf(!canLockFiles)(
  'a linked old name that cannot be dropped stays claimed until it can',
  async () => {
    await mkdir(join(folder, 'sealed'));
    await writeFile(join(folder, 'sealed/t.png'), PNG);
    const { booted, registry, lane, catalog } = await pausedLane();
    const original = registry.resolveAssetPath('sealed/t.png')?.assetId;

    await catalog({ renamedAssets: [{ from: 'sealed/t.png', to: 't.png' }] });
    await link(join(folder, 'sealed/t.png'), join(folder, 't.png'));
    await chmod(join(folder, 'sealed'), 0o555);
    try {
      await lane.reconcile();
      await lane.reconcile();
      expect(await contentTree(folder)).toEqual(['note.md', 'sealed/', 'sealed/t.png', 't.png']);
      expect(await liveAssets(booted)).toEqual(['t.png']);
    } finally {
      await chmod(join(folder, 'sealed'), 0o755);
    }
    await lane.reconcile();

    expect(await contentTree(folder)).toEqual(['note.md', 'sealed/', 't.png']);
    expect(await liveAssets(booted)).toEqual(['t.png']);
    expect(registry.resolveAssetPath('t.png')?.assetId).toBe(original);
  },
  60_000,
);

test.skipIf(!canLockFiles)(
  'a catalog move or delete of an image in a folder the walk cannot read waits for the folder and keeps its identity',
  async () => {
    await mkdir(join(folder, 'locked'));
    await writeFile(join(folder, 'locked/m.png'), PNG);
    await writeFile(join(folder, 'locked/n.png'), EDITED);
    const { booted, registry, lane, catalog } = await pausedLane();
    const moved = registry.resolveAssetPath('locked/m.png')?.assetId;
    expect(moved).toBeDefined();

    await catalog({
      renamedAssets: [{ from: 'locked/m.png', to: 'm.png' }],
      deletedAssets: ['locked/n.png'],
    });
    await chmod(join(folder, 'locked'), 0o000);
    try {
      await lane.reconcile();
      expect(registry.resolveAssetPath('m.png')?.assetId).toBe(moved);
    } finally {
      await chmod(join(folder, 'locked'), 0o755);
    }
    await lane.reconcile();
    await lane.reconcile();

    expect(await contentTree(folder)).toEqual(['locked/', 'm.png', 'note.md']);
    expect(await liveAssets(booted)).toEqual(['m.png']);
    expect(registry.resolveAssetPath('m.png')?.assetId).toBe(moved);
  },
  60_000,
);

test.skipIf(!canLockFiles)(
  'a catalog move out of a folder that cannot be written leaves one name on disk and one asset',
  async () => {
    await mkdir(join(folder, 'sealed'));
    await writeFile(join(folder, 'sealed/s.png'), PNG);
    const { booted, registry, lane, catalog } = await pausedLane();
    const original = registry.resolveAssetPath('sealed/s.png')?.assetId;

    await catalog({ renamedAssets: [{ from: 'sealed/s.png', to: 's.png' }] });
    await chmod(join(folder, 'sealed'), 0o555);
    try {
      await lane.reconcile();
      expect(await contentTree(folder)).toEqual(['note.md', 'sealed/', 'sealed/s.png']);
      expect(await liveAssets(booted)).toEqual(['s.png']);
    } finally {
      await chmod(join(folder, 'sealed'), 0o755);
    }
    await lane.reconcile();

    expect(await contentTree(folder)).toEqual(['note.md', 's.png', 'sealed/']);
    expect(await liveAssets(booted)).toEqual(['s.png']);
    expect(registry.resolveAssetPath('s.png')?.assetId).toBe(original);
  },
  60_000,
);

test.skipIf(!canLockFiles)(
  'images in a folder the walk cannot read stay in the brain',
  async () => {
    await mkdir(join(folder, 'locked'));
    await writeFile(join(folder, 'locked/e.png'), PNG);
    const { registry, lane } = await pausedLane();
    const original = registry.resolveAssetPath('locked/e.png')?.assetId;
    expect(original).toBeDefined();

    await chmod(join(folder, 'locked'), 0o000);
    try {
      await lane.reconcile();
      expect(registry.resolveAssetPath('locked/e.png')?.assetId).toBe(original);
    } finally {
      await chmod(join(folder, 'locked'), 0o755);
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'an image whose name no portable file system accepts is cataloged and settles',
  async () => {
    await writeFile(join(folder, 'what?.png'), PNG);
    const { booted, lane } = await pausedLane();
    expect(await liveAssets(booted)).toEqual(['what?.png']);
    const id = booted.localBrain.storage.docRegistry.resolveAssetPath('what?.png')?.assetId;

    await expect(lane.reconcile()).resolves.toBeUndefined();
    expect(booted.localBrain.storage.docRegistry.resolveAssetPath('what?.png')?.assetId).toBe(id);
  },
  60_000,
);

test('exec advisories resolve files on disk, report ignored files as excluded, and do not follow ignored symlinks out of the brain', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'ok-folder-mcp-outside-'));
  try {
    await writeFile(join(outside, 'secret.txt'), 'outside\n');
    await writeFile(join(folder, '.gitignore'), 'ignored.txt\nescape.txt\n');
    await writeFile(join(folder, 'ignored.txt'), 'ignored\n');
    await symlink(join(outside, 'secret.txt'), join(folder, 'escape.txt'));
    await writeFile(
      join(folder, 'linker.md'),
      '# Linker\n\n[fresh](fresh.py)\n\n[ignored](ignored.txt)\n\n[escape](escape.txt)\n\n[gone](gone.py)\n',
    );
    const booted = await boot();
    await booted.localBrain.files.close();
    await writeFile(join(folder, 'fresh.py'), 'print("fresh")\n');
    expect(
      registryWriteAdvisoryTargets(booted.localBrain.storage.docRegistry).fileExists?.('fresh.py'),
    ).toBe(false);
    const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
    try {
      const read = await client.callTool({
        name: 'exec',
        arguments: { command: 'cat linker.md', advise: true },
      });
      expect(read.isError, text(read)).not.toBe(true);
      const { advisories } = read.structuredContent as {
        advisories: { path: string; brokenLinks: { href: string; reason: string }[] }[];
      };
      const linker = advisories.find((advisory) => advisory.path === '/brain/linker.md');
      expect(
        linker?.brokenLinks.map(({ href, reason }) => ({ href, reason })),
        text(read),
      ).toEqual([
        { href: 'ignored.txt', reason: 'excluded' },
        { href: 'escape.txt', reason: 'no_such_asset' },
        { href: 'gone.py', reason: 'no_such_asset' },
      ]);
    } finally {
      await client.close();
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
}, 60_000);

test('a version from an exec read and one from the versions list name the same page version in both tools', async () => {
  const booted = await boot();
  const client = await connectFetchMcpClient(`${booted.url}/brain-mcp`, fetch);
  try {
    const exec = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'exec', arguments: args });
      expect(result.isError, text(result)).not.toBe(true);
      return result.structuredContent as {
        enrichedPaths: { path: string; version?: string }[];
      };
    };
    const versions = async (op: Record<string, unknown>) => {
      const result = await client.callTool({
        name: 'versions',
        arguments: { op },
      });
      expect(result.isError, text(result)).not.toBe(true);
      return result.structuredContent as Record<string, unknown>;
    };

    await exec({
      command: "cat note.md > /dev/null && printf '# First\\n' > note.md",
      summary: 'First',
    });
    const firstRead = await exec({ command: 'cat note.md' });
    const execVersion = firstRead.enrichedPaths[0]?.version;
    expect(execVersion).toEqual(expect.any(String));
    const { id: documentId } = (await versions({
      kind: 'lookup_document',
      path: 'note.md',
    })) as { id: string };

    expect(
      await versions({ kind: 'get_document', documentId, version: execVersion }),
    ).toMatchObject({
      content: '# First\n',
    });

    await exec({
      command: "cat note.md > /dev/null && printf '# Second\\n' > note.md",
      summary: 'Second',
    });
    const restored = await client.callTool({
      name: 'versions',
      arguments: { op: { kind: 'restore_document', documentId, version: execVersion } },
    });
    expect(restored.isError, text(restored)).not.toBe(true);
    expect(text(await exec({ command: 'cat note.md' }))).toContain('# First');

    const listed = (await versions({ kind: 'list_document', documentId })) as {
      items: { version: string }[];
    };
    const listedVersion = listed.items[0]?.version;
    expect(listedVersion).toEqual(expect.any(String));
    await exec({
      command: "printf '# Third\\n' > note.md",
      base: { 'note.md': listedVersion },
      summary: 'Third',
    });
    expect(text(await exec({ command: 'cat note.md' }))).toContain('# Third');
  } finally {
    await client.close();
  }
});
