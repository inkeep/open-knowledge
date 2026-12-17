import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  AssetDeletedSchema,
  AssetMovedSchema,
  DocumentMovedSchema,
  FolderDeletedSchema,
  FolderMovedSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { isUnhiddenOrPublicationArtifact } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  type FileActionSend,
  fileActionsByPath,
  type SentFileAction,
} from '../../server/src/file-actions-by-path.test-helper.ts';
import { fetchBrainListing, listedNameOf } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const MP4 = Buffer.from('fake video bytes');
const KEYNOTE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08, 0x00]);
const PEM = Buffer.from('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n');

type LocalServer = LocalFolderHost;

interface ServedFile {
  readonly status: number;
  readonly sha256: string | null;
}

let root: string;
let folder: string;
let server: LocalServer | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-asset-folder-matrix-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'notes');
  await mkdir(folder);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function seedTree(files: Readonly<Record<string, string | Uint8Array>>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
}

async function boot(content: { readonly attachmentFolderPath?: string } = {}) {
  await mkdir(join(folder, '.openknowledge'));
  await writeFile(
    join(folder, '.openknowledge/config.yml'),
    `${content.attachmentFolderPath ? `content:\n  attachmentFolderPath: ${content.attachmentFolderPath}\n` : ''}`,
  );
  server = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  return localFolderBrain(server);
}

function localFolderBrain(booted: LocalServer) {
  const base = booted.url;

  const send: FileActionSend = async (method, path, body) => {
    const response = await fetch(`${base}/v1/brains/local/${path}`, {
      method,
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
  };
  const actions = fileActionsByPath(send);
  const succeeded = (action: string, answer: SentFileAction): unknown => {
    if (answer.status !== 200)
      throw new Error(`${action} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };

  const settle = async () => {
    await booted.localBrain.storage.collaborationPersistence.drain?.(5000, { stop: false });
    await booted.localBrain.files.reconcile();
  };

  const listed = async (dir: string) => {
    return (await fetchBrainListing(base, { folderPath: dir, recursive: false })).items;
  };

  const onceSynced = <T>(read: () => Promise<T>) =>
    expect.poll(
      async () => {
        await booted.localBrain.files.reconcile();
        return read();
      },
      { timeout: 10_000, interval: 25 },
    );

  return {
    settle,
    listed,
    onceSynced,
    async listedPaths(dir: string) {
      return (await listed(dir)).map((entry) => `${entry.kind}:${listedNameOf(entry)}`).sort();
    },
    catalogued(path: string) {
      return booted.localBrain.storage.docRegistry.resolveAssetPath(path)?.sha256 ?? null;
    },
    async heldNames() {
      return (await booted.localBrain.files.reconcile()).heldNames ?? [];
    },
    connectMcp() {
      return connectFetchMcpClient(`${base}/brain-mcp`, fetch);
    },
    async content(documentPath: string) {
      const response = await fetch(
        `${base}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      const answer: unknown = await response.json();
      return response.status === 200
        ? DocumentContentSchema.parse(answer).content
        : response.status;
    },
    async writePage(documentPath: string, markdown: string) {
      const response = await writeDocumentAt(`${base}/v1/brains/local`, `${documentPath}.md`, {
        content: markdown,
        mode: 'replace',
      });
      expect(response.status, await response.clone().text()).toBe(200);
      await settle();
      expect(await readFile(join(folder, `${documentPath}.md`), 'utf8')).toBe(markdown);
    },
    async seedFile(path: string, bytes: Uint8Array) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), bytes);
      const parent = posix.dirname(path);
      await onceSynced(() => listed(parent === '.' ? '' : parent)).toEqual(
        expect.arrayContaining([expect.objectContaining({ path })]),
      );
    },
    async uploadAnswer(
      parentDocumentPath: string,
      name: string,
      bytes: Uint8Array<ArrayBuffer>,
      placement?: 'parent_dir',
    ) {
      return v1UploadAnswer(
        await uploadOverV1(base, bytes, {
          target: {
            kind: 'new',
            name,
            parentDocumentPath,
            ...(placement === undefined ? {} : { placement }),
          },
        }),
      );
    },
    async upload(
      parentDocumentPath: string,
      name: string,
      bytes: Uint8Array<ArrayBuffer>,
      placement?: 'parent_dir',
    ): Promise<{ readonly path: string; readonly deduped: boolean }> {
      const answer = await this.uploadAnswer(parentDocumentPath, name, bytes, placement);
      if (answer.status !== 200 || answer.path === undefined)
        throw new Error(`upload answered ${answer.status}: ${JSON.stringify(answer.problem)}`);
      return { path: answer.path, deduped: answer.deduped === true };
    },
    async documentId(path: string): Promise<string> {
      const located = await actions.locate('file', path);
      if (located?.segment !== 'documents') throw new Error(`no document is at ${path}`);
      return located.id;
    },
    async moveAsset(fromPath: string, toPath: string) {
      const moved = AssetMovedSchema.parse(
        succeeded('asset move', await actions.move({ kind: 'asset', fromPath, toPath })),
      );
      await settle();
      return moved;
    },
    async moveDocument(fromPath: string, toPath: string) {
      const moved = DocumentMovedSchema.parse(
        succeeded('document move', await actions.move({ kind: 'file', fromPath, toPath })),
      );
      await settle();
      return moved;
    },
    async moveFolder(fromPath: string, toPath: string) {
      const moved = FolderMovedSchema.parse(
        succeeded(
          'folder move',
          await actions.move({ kind: 'folder', fromPath, toPath, includeMoved: true }),
        ),
      );
      await settle();
      return moved;
    },
    async deleteAsset(path: string) {
      const deleted = AssetDeletedSchema.parse(
        succeeded('asset delete', await actions.delete({ kind: 'asset', path })),
      );
      await settle();
      return deleted;
    },
    async deleteFolder(path: string) {
      const deleted = FolderDeletedSchema.parse(
        succeeded(
          'folder delete',
          await actions.delete({ kind: 'folder', path, includeDeleted: true }),
        ),
      );
      await settle();
      return deleted;
    },
    async served(path: string): Promise<ServedFile> {
      const response = await fetch(`${base}/${path.split('/').map(encodeURIComponent).join('/')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, sha256: response.status === 200 ? sha256(bytes) : null };
    },
    async servedHeaders(path: string) {
      const response = await fetch(`${base}/${path.split('/').map(encodeURIComponent).join('/')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        method: 'HEAD',
      });
      return {
        contentType: response.headers.get('content-type'),
        disposition: response.headers.get('content-disposition'),
        nosniff: response.headers.get('x-content-type-options'),
      };
    },
    async page(path: DocumentPath) {
      const onDisk = await readFile(join(folder, path), 'utf8');
      const inEditor = await booted.runtime.application.documentReadService.readDoc(path);
      expect(inEditor).toMatchObject({ ok: true, content: onDisk });
      return onDisk;
    },
  };
}

const onDisk = (path: string) =>
  readFile(join(folder, path)).then(
    (bytes) => sha256(bytes),
    (error: NodeJS.ErrnoException) => error.code ?? 'unreadable',
  );

const embeddedForms = (image: string, video: string, file: string) =>
  [
    `![](${image})`,
    `[file](${image})`,
    `<img src="${image}" />`,
    `<video src="${video}" controls />`,
    `<WikiEmbedFile src="${file}" target="${file}" />`,
    `![[${image}]]`,
    '',
  ].join('\n\n');

const PAGE_RELATIVE_LINK =
  /!?\[[^\]]*\]\((?:<([^>]*)>|([^)\s]+))\)|<(?:img|video|WikiEmbedFile)\b[^>]*?\ssrc="([^"]*)"/g;

const WIKI_STYLE_TARGET = /!\[\[([^\]]+)\]\]|<WikiEmbedFile\b[^>]*?\starget="([^"]*)"/g;

function resolvedLinkTargets(documentPath: string, markdown: string): string[] {
  const pageFolder = posix.dirname(documentPath);
  return [...markdown.matchAll(PAGE_RELATIVE_LINK)].map((match) => {
    const decoded = decodeURI(match[1] ?? match[2] ?? match[3] ?? '');
    return decoded.startsWith('/')
      ? posix.normalize(decoded.slice(1))
      : posix.normalize(posix.join(pageFolder, decoded));
  });
}

async function filesOnDisk(): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => isUnhiddenOrPublicationArtifact(path) && !/\.mdx?$/.test(path));
}

async function wikiStyleTargets(markdown: string): Promise<(string | null)[]> {
  const files = await filesOnDisk();
  return [...markdown.matchAll(WIKI_STYLE_TARGET)].map((match) => {
    const target = match[1] ?? match[2] ?? '';
    if (target.includes('/')) {
      const path = target.replace(/^\//, '');
      return files.includes(path) ? path : null;
    }
    const named = files.filter((file) => posix.basename(file) === target);
    if (named.length > 1) throw new Error(`${target} names ${named.length} files: ${named}`);
    return named[0] ?? null;
  });
}

test('a file uploaded from a page lands beside it on disk, is served at its path and is listed as an asset', async () => {
  const brain = await boot();
  await brain.writePage('add/page', '# Add\n');

  const landed = await brain.upload('add/page.md', 'pic.png', PNG, 'parent_dir');

  expect(landed).toMatchObject({ path: 'add/pic.png', deduped: false });
  expect(await onDisk('add/pic.png')).toBe(sha256(PNG));
  expect(await brain.served('add/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  expect(await brain.served('add/never-uploaded.png')).toEqual({ status: 404, sha256: null });
  expect(await brain.listed('add')).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'asset', path: 'add/pic.png' })]),
  );
  expect(await brain.upload('add/page.md', 'pic.png', PNG, 'parent_dir')).toMatchObject({
    path: 'add/pic.png',
    deduped: true,
  });
  const changed = Buffer.concat([PNG, Buffer.from([0])]);
  expect(await brain.upload('add/page.md', 'pic.png', changed, 'parent_dir')).toMatchObject({
    path: 'add/pic-1.png',
    deduped: false,
  });
  expect(await onDisk('add/pic.png')).toBe(sha256(PNG));
  expect(await onDisk('add/pic-1.png')).toBe(sha256(changed));
});

test('with an attachments folder configured, an upload from a page lands in that folder and a parent that names no document is refused', async () => {
  const brain = await boot({ attachmentFolderPath: 'attachments' });
  await brain.writePage('docs/page', '# Docs\n');

  expect(await brain.upload('docs/page.md', 'ui.png', PNG)).toMatchObject({
    path: 'attachments/ui.png',
  });
  const agentPng = Buffer.concat([PNG, Buffer.from([1])]);
  expect(await brain.uploadAnswer('docs/missing.md', 'agent.png', agentPng)).toMatchObject({
    status: 404,
    type: 'urn:openknowledge:error:document-not-found',
    problem: {
      title: 'No document exists at `docs/missing.md`. Name the parent document by its full path.',
    },
  });

  expect(await onDisk('attachments/ui.png')).toBe(sha256(PNG));
  expect(await onDisk('attachments/agent.png')).toBe('ENOENT');
  expect(await onDisk('docs/ui.png')).toBe('ENOENT');
  expect(await onDisk('docs/agent.png')).toBe('ENOENT');
  expect(await brain.served('attachments/agent.png')).toEqual({ status: 404, sha256: null });
  expect(await brain.upload('docs/page.md', 'agent.png', agentPng, 'parent_dir')).toMatchObject({
    path: 'docs/agent.png',
  });
});

test('renaming assets rewrites every link to them in their own page and in an outer page, and serves the new path', async () => {
  const brain = await boot();
  await brain.seedFile('ar/pic.png', PNG);
  await brain.seedFile('ar/clip.mp4', MP4);
  await brain.seedFile('ar/doc.pdf', PDF);
  await brain.writePage('ar/page', embeddedForms('pic.png', 'clip.mp4', 'doc.pdf'));
  await brain.writePage('ar-outer', embeddedForms('ar/pic.png', 'ar/clip.mp4', 'ar/doc.pdf'));

  await brain.moveAsset('ar/pic.png', 'ar/pic2.png');
  await brain.moveAsset('ar/doc.pdf', 'ar/doc2.pdf');
  await brain.moveAsset('ar/clip.mp4', 'ar/clip2.mp4');

  const renamed = ['ar/pic2.png', 'ar/pic2.png', 'ar/pic2.png', 'ar/clip2.mp4', 'ar/doc2.pdf'];
  for (const documentPath of ['ar/page.md', 'ar-outer.md']) {
    const markdown = await brain.page(storedDocumentPath(documentPath));
    expect(resolvedLinkTargets(documentPath, markdown), documentPath).toEqual(renamed);
    expect(await wikiStyleTargets(markdown), documentPath).toEqual(['ar/doc2.pdf', 'ar/pic2.png']);
  }
  expect(await onDisk('ar/pic2.png')).toBe(sha256(PNG));
  expect(await onDisk('ar/pic.png')).toBe('ENOENT');
  expect(await brain.served('ar/pic2.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  expect(await brain.served('ar/doc2.pdf')).toEqual({ status: 200, sha256: sha256(PDF) });
  expect(await brain.served('ar/pic.png')).toEqual({ status: 404, sha256: null });
});

test('renaming an uploaded asset with spaces in its name twice rewrites every link shape to the final name', async () => {
  const brain = await boot();
  await brain.writePage('sp/page', '# Spaces\n');
  const landed = await brain.upload('sp/page.md', 'my pic.png', PNG, 'parent_dir');
  expect(landed.path).toBe('sp/my pic.png');
  await brain.writePage(
    'sp/page',
    [
      '![](my%20pic.png)',
      '![angle](<my pic.png>)',
      '[file](my%20pic.png)',
      '<img src="my%20pic.png" />',
      '<img src="my pic.png" />',
      '![[my pic.png]]',
      '',
    ].join('\n\n'),
  );
  await brain.writePage(
    'sp-outer',
    ['![](sp/my%20pic.png)', '![angle](<sp/my pic.png>)', '[file](sp/my%20pic.png)', ''].join(
      '\n\n',
    ),
  );

  let current = 'sp/my pic.png';
  for (const next of ['sp/my pic 2.png', 'sp/my pic 3.png']) {
    await brain.moveAsset(current, next);
    current = next;
    const markdown = await brain.page(storedDocumentPath('sp/page.md'));
    expect(resolvedLinkTargets('sp/page', markdown)).toEqual(Array(5).fill(current));
    expect(await wikiStyleTargets(markdown)).toEqual([current]);
    expect(
      resolvedLinkTargets('sp-outer', await brain.page(storedDocumentPath('sp-outer.md'))),
    ).toEqual(Array(3).fill(current));
  }
  expect(await brain.served('sp/my pic 3.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  expect(await onDisk('sp/my pic.png')).toBe('ENOENT');
});

test('moving assets into another folder rewrites the links in their page and in an outer page, and serves the new path', async () => {
  const brain = await boot();
  await brain.seedFile('am/pic.png', PNG);
  await brain.seedFile('am/clip.mp4', MP4);
  await brain.seedFile('am/doc.pdf', PDF);
  await brain.writePage('am/page', embeddedForms('pic.png', 'clip.mp4', 'doc.pdf'));
  await brain.writePage('am-outer', embeddedForms('am/pic.png', 'am/clip.mp4', 'am/doc.pdf'));

  for (const name of ['pic.png', 'clip.mp4', 'doc.pdf']) {
    const moved = await brain.moveAsset(`am/${name}`, `am2/${name}`);
    expect(moved.asset.path).toBe(`am2/${name}`);
  }

  for (const documentPath of ['am/page.md', 'am-outer.md']) {
    expect(
      resolvedLinkTargets(documentPath, await brain.page(storedDocumentPath(documentPath))),
      documentPath,
    ).toEqual(['am2/pic.png', 'am2/pic.png', 'am2/pic.png', 'am2/clip.mp4', 'am2/doc.pdf']);
  }
  expect(await wikiStyleTargets(await brain.page(storedDocumentPath('am-outer.md')))).toEqual([
    'am2/doc.pdf',
    'am2/pic.png',
  ]);
  expect(await onDisk('am2/pic.png')).toBe(sha256(PNG));
  expect(await onDisk('am/pic.png')).toBe('ENOENT');
  expect(await brain.served('am2/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  expect(await brain.served('am/pic.png')).toEqual({ status: 404, sha256: null });
});

test('deleting an asset removes it from disk, answers 404 for its path and leaves every link to it as it was', async () => {
  const brain = await boot();
  await brain.seedFile('ad/pic.png', PNG);
  const markdown = [
    '![](pic.png)',
    '[file](pic.png)',
    '<img src="pic.png" />',
    '![[pic.png]]',
    '',
  ].join('\n\n');
  await brain.writePage('ad/page', markdown);
  expect(await brain.served('ad/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });

  await brain.deleteAsset('ad/pic.png');

  expect(await onDisk('ad/pic.png')).toBe('ENOENT');
  expect(await brain.served('ad/pic.png')).toEqual({ status: 404, sha256: null });
  expect(await brain.page(storedDocumentPath('ad/page.md'))).toBe(markdown);
});

test('renaming a folder of assets moves them on disk, serves the new paths, rewrites an outer page and keeps the moved page resolving', async () => {
  await seedTree({
    'fr/x.png': PNG,
    'fr/my pic.png': PNG,
    'fr/clip.mp4': MP4,
    'fr/doc.pdf': PDF,
    'fr/inner.md': `![dot](./x.png)\n\n![enc](my%20pic.png)\n\n${embeddedForms('x.png', 'clip.mp4', 'doc.pdf')}`,
    'fr-outer.md': `![enc](fr/my%20pic.png)\n\n${embeddedForms('fr/x.png', 'fr/clip.mp4', 'fr/doc.pdf')}`,
  });
  const brain = await boot();

  const renamed = await brain.moveFolder('fr', 'fr-renamed');
  const movedOf = (kind: 'document' | 'asset') =>
    (renamed.moved ?? []).flatMap(({ fromPath, file }) =>
      file.kind === kind ? [{ fromPath, toPath: file.path }] : [],
    );

  expect(movedOf('document')).toEqual([{ fromPath: 'fr/inner.md', toPath: 'fr-renamed/inner.md' }]);
  expect(
    movedOf('asset')
      .map((asset) => asset.toPath)
      .sort(),
  ).toEqual([
    'fr-renamed/clip.mp4',
    'fr-renamed/doc.pdf',
    'fr-renamed/my pic.png',
    'fr-renamed/x.png',
  ]);
  const followed = [
    'fr-renamed/x.png',
    'fr-renamed/x.png',
    'fr-renamed/x.png',
    'fr-renamed/clip.mp4',
    'fr-renamed/doc.pdf',
  ];
  const inner = await brain.page(storedDocumentPath('fr-renamed/inner.md'));
  expect(resolvedLinkTargets('fr-renamed/inner', inner)).toEqual([
    'fr-renamed/x.png',
    'fr-renamed/my pic.png',
    ...followed,
  ]);
  const outer = await brain.page(storedDocumentPath('fr-outer.md'));
  expect(resolvedLinkTargets('fr-outer', outer)).toEqual(['fr-renamed/my pic.png', ...followed]);
  for (const markdown of [inner, outer])
    expect(await wikiStyleTargets(markdown)).toEqual(['fr-renamed/doc.pdf', 'fr-renamed/x.png']);
  expect(await onDisk('fr-renamed/x.png')).toBe(sha256(PNG));
  expect(await onDisk('fr')).toBe('ENOENT');
  expect(await brain.served('fr-renamed/my pic.png')).toEqual({
    status: 200,
    sha256: sha256(PNG),
  });
  expect(await brain.served('fr/x.png')).toEqual({ status: 404, sha256: null });
});

test('deleting a folder holding an asset removes it from disk and leaves the outer page links as they were', async () => {
  const brain = await boot();
  await brain.seedFile('fd/x.png', PNG);
  await brain.writePage('fd/inner', '![](x.png)\n');
  const outer = ['![](fd/x.png)', '[file](fd/x.png)', '<img src="fd/x.png" />', ''].join('\n\n');
  await brain.writePage('fd-outer', outer);

  const inner = await brain.documentId('fd/inner.md');
  const deleted = await brain.deleteFolder('fd');

  expect(deleted.deleted?.filter(({ kind }) => kind === 'document')).toEqual([
    { kind: 'document', documentId: inner },
  ]);
  expect(await onDisk('fd/x.png')).toBe('ENOENT');
  expect(await onDisk('fd')).toBe('ENOENT');
  expect(await brain.served('fd/x.png')).toEqual({ status: 404, sha256: null });
  expect(await brain.page(storedDocumentPath('fd-outer.md'))).toBe(outer);
});

test('moving a page to another folder keeps every link and embed in it showing the asset beside its old folder', async () => {
  const brain = await boot();
  await brain.seedFile('pm/pic.png', PNG);
  await brain.seedFile('pm/clip.mp4', MP4);
  await brain.seedFile('pm/doc.pdf', PDF);
  await brain.writePage('pm/page', embeddedForms('pic.png', 'clip.mp4', 'doc.pdf'));
  const page = await brain.documentId('pm/page.md');

  const moved = await brain.moveDocument('pm/page.md', 'pm-dest/page.md');

  expect(moved.document).toMatchObject({ id: page, path: 'pm-dest/page.md' });
  expect(await onDisk('pm/page.md')).toBe('ENOENT');
  const markdown = await brain.page(storedDocumentPath('pm-dest/page.md'));
  expect(resolvedLinkTargets('pm-dest/page', markdown)).toEqual([
    'pm/pic.png',
    'pm/pic.png',
    'pm/pic.png',
    'pm/clip.mp4',
    'pm/doc.pdf',
  ]);
  expect(await wikiStyleTargets(markdown)).toEqual(['pm/doc.pdf', 'pm/pic.png']);
  expect(await brain.served('pm/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
});

test('a file added to the folder in Finder is listed as an asset and served at its path', async () => {
  await seedTree({ 'fa/page.md': '# Finder add\n' });
  const brain = await boot();

  await writeFile(join(folder, 'fa/dropped.png'), PNG);
  await writeFile(join(folder, 'fa/deck.key'), KEYNOTE);
  await writeFile(join(folder, 'fa/server.key'), PEM);

  await brain
    .onceSynced(async () => ({
      listed: await brain.listedPaths('fa'),
      served: await brain.served('fa/dropped.png'),
      deck: await brain.served('fa/deck.key'),
      catalogued: [brain.catalogued('fa/dropped.png'), brain.catalogued('fa/deck.key')],
    }))
    .toEqual({
      listed: expect.arrayContaining(['asset:fa/dropped.png', 'asset:fa/deck.key']),
      served: { status: 200, sha256: sha256(PNG) },
      deck: { status: 200, sha256: sha256(KEYNOTE) },
      catalogued: [sha256(PNG), sha256(KEYNOTE)],
    });
  expect(await brain.listedPaths('fa')).not.toContainEqual(expect.stringContaining('server.key'));
  expect(brain.catalogued('fa/server.key')).toBeNull();
});

test('files added in Finder with Windows device names are held on a Windows host and catalogued on any other, a name with a space before its extension is catalogued on every host, and all download under their own names', async () => {
  await seedTree({ 'fw/page.md': '# Windows names\n' });
  const brain = await boot();

  const deviceNames = ['fw/aux.bin', 'fw/nul.png', 'fw/prn.png'];
  const names = [...deviceNames, 'fw/trail .png'];
  const windowsHost = process.platform === 'win32';
  for (const name of names) await writeFile(join(folder, name), PNG);
  const downloaded = async (path: string): Promise<ServedFile> => {
    const response = await fetch(
      `${server?.url}/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, sha256: response.status === 200 ? sha256(bytes) : null };
  };

  await brain
    .onceSynced(async () => ({
      catalogued: names.map((name) => brain.catalogued(name)),
      held: await brain.heldNames(),
      downloaded: await Promise.all(names.map(downloaded)),
    }))
    .toEqual({
      catalogued: names.map((name) =>
        windowsHost && deviceNames.includes(name) ? null : sha256(PNG),
      ),
      held: windowsHost
        ? deviceNames.map((relPath) => ({ relPath, hazard: 'device-name', kind: 'file' }))
        : [],
      downloaded: names.map(() => ({ status: 200, sha256: sha256(PNG) })),
    });
});

test('a script in a skill folder is a document that keeps and serves its original bytes', async () => {
  const skill = '.agents/skills/example';
  const script = Buffer.from('#!/bin/sh\necho hello\n');
  const binaryMarkdown = Buffer.from([0xff, 0x00, 0xfe]);
  await seedTree({
    [`${skill}/SKILL.md`]: '---\nname: example\ndescription: Example\n---\n',
    [`${skill}/scripts/run.sh`]: script,
    [`${skill}/data/binary.md`]: binaryMarkdown,
  });
  const brain = await boot();

  await brain
    .onceSynced(async () => brain.served(`${skill}/scripts/run.sh`))
    .toEqual({ status: 200, sha256: sha256(script) });
  await brain.settle();
  expect(await brain.listedPaths(`${skill}/scripts`)).toEqual(
    expect.arrayContaining([`document:${skill}/scripts/run.sh`]),
  );
  expect(await brain.servedHeaders(`${skill}/scripts/run.sh`)).toEqual({
    contentType: 'application/octet-stream',
    disposition: 'attachment',
    nosniff: 'nosniff',
  });
  await brain
    .onceSynced(async () => brain.served(`${skill}/data/binary.md`))
    .toEqual({
      status: 200,
      sha256: sha256(binaryMarkdown),
    });
});

test('renaming an image and moving a file to another folder in Finder serves each at its new path and no longer at the old one', async () => {
  await seedTree({
    'fs/pic.png': PNG,
    'fs/doc.pdf': PDF,
    'fs/page.md': embeddedForms('pic.png', 'clip.mp4', 'doc.pdf'),
  });
  const brain = await boot();

  await rename(join(folder, 'fs/pic.png'), join(folder, 'fs/pic-finder.png'));
  await mkdir(join(folder, 'fs-moved'));
  await rename(join(folder, 'fs/doc.pdf'), join(folder, 'fs-moved/doc.pdf'));

  await brain
    .onceSynced(async () => ({
      renamed: await brain.served('fs/pic-finder.png'),
      moved: await brain.served('fs-moved/doc.pdf'),
      renamedFrom: await brain.served('fs/pic.png'),
      movedFrom: await brain.served('fs/doc.pdf'),
    }))
    .toEqual({
      renamed: { status: 200, sha256: sha256(PNG) },
      moved: { status: 200, sha256: sha256(PDF) },
      renamedFrom: { status: 404, sha256: null },
      movedFrom: { status: 404, sha256: null },
    });
  expect(await brain.listedPaths('fs')).toEqual(
    expect.arrayContaining(['asset:fs/pic-finder.png']),
  );
  expect(await brain.listedPaths('fs')).not.toEqual(expect.arrayContaining(['asset:fs/pic.png']));
  expect(await brain.listedPaths('fs-moved')).toEqual(['asset:fs-moved/doc.pdf']);
});

test('deleting an image in Finder answers 404 for its path and leaves every link to it as it was', async () => {
  const markdown = embeddedForms('pic.png', 'clip.mp4', 'doc.pdf');
  const outer = embeddedForms('fdel/pic.png', 'fdel/clip.mp4', 'fdel/doc.pdf');
  await seedTree({
    'fdel/pic.png': PNG,
    'fdel/clip.mp4': MP4,
    'fdel/doc.pdf': PDF,
    'fdel/page.md': markdown,
    'fdel-outer.md': outer,
  });
  const brain = await boot();
  expect(await brain.served('fdel/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  await brain
    .onceSynced(() => brain.listedPaths('fdel'))
    .toEqual(expect.arrayContaining(['asset:fdel/pic.png']));

  await rm(join(folder, 'fdel/pic.png'));

  await brain
    .onceSynced(async () => ({
      served: await brain.served('fdel/pic.png'),
      listed: await brain.listedPaths('fdel'),
    }))
    .toEqual({
      served: { status: 404, sha256: null },
      listed: expect.not.arrayContaining(['asset:fdel/pic.png']),
    });
  await brain.settle();
  expect(await brain.page(storedDocumentPath('fdel/page.md'))).toBe(markdown);
  expect(await brain.page(storedDocumentPath('fdel-outer.md'))).toBe(outer);
});

test('moving a page to another folder in Finder serves its content under the new document name and no longer under the old one', async () => {
  const markdown = `# Moved in Finder\n\n${embeddedForms('pic.png', 'clip.mp4', 'doc.pdf')}`;
  await seedTree({ 'fpm/pic.png': PNG, 'fpm/page.md': markdown });
  const brain = await boot();
  expect(await brain.content('fpm/page')).toBe(markdown);

  await mkdir(join(folder, 'fpm-dest'));
  await rename(join(folder, 'fpm/page.md'), join(folder, 'fpm-dest/page.md'));

  await brain
    .onceSynced(async () => ({
      moved: await brain.content('fpm-dest/page'),
      movedFrom: await brain.content('fpm/page'),
    }))
    .toEqual({ moved: expect.stringContaining('# Moved in Finder'), movedFrom: 404 });
  await brain.settle();
  expect(await brain.content('fpm-dest/page')).toBe(
    await brain.page(storedDocumentPath('fpm-dest/page.md')),
  );
  expect(await brain.served('fpm/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
});

test('renaming a folder in Finder serves its page under the new document name and its image at the new path, and the page still resolves the image', async () => {
  await seedTree({
    'ffr/pic.png': PNG,
    'ffr/page.md': '# Folder renamed in Finder\n\n![](pic.png)\n\n<img src="./pic.png" />\n',
  });
  const brain = await boot();

  await rename(join(folder, 'ffr'), join(folder, 'ffr-renamed'));

  await brain
    .onceSynced(async () => ({
      page: await brain.content('ffr-renamed/page'),
      pageFrom: await brain.content('ffr/page'),
      image: await brain.served('ffr-renamed/pic.png'),
      imageFrom: await brain.served('ffr/pic.png'),
    }))
    .toEqual({
      page: expect.stringContaining('# Folder renamed in Finder'),
      pageFrom: 404,
      image: { status: 200, sha256: sha256(PNG) },
      imageFrom: { status: 404, sha256: null },
    });
  await brain.settle();
  const page = await brain.page(storedDocumentPath('ffr-renamed/page.md'));
  expect(await brain.content('ffr-renamed/page')).toBe(page);
  const targets = resolvedLinkTargets('ffr-renamed/page', page);
  expect(targets).toEqual(['ffr-renamed/pic.png', 'ffr-renamed/pic.png']);
  for (const target of targets)
    expect(await brain.served(target)).toEqual({ status: 200, sha256: sha256(PNG) });
});

test('an agent on the local brain MCP reads a page embedding a folder image and writes another page embedding it, and both embeds show the served image', async () => {
  const read = '# Read by an agent\n\n![chart](pic.png)\n';
  const written = '# Written by an agent\n\n![chart](pic.png)\n';
  await seedTree({ 'mcpv/pic.png': PNG, 'mcpv/page.md': read });
  const brain = await boot();
  const client = await brain.connectMcp();
  try {
    expect(
      await client.callTool({ name: 'exec', arguments: { command: 'cat mcpv/page.md' } }),
    ).toMatchObject({ structuredContent: { exitCode: 0, stdout: read } });

    const write = await client.callTool({
      name: 'exec',
      arguments: {
        command: "printf '# Written by an agent\\n\\n![chart](pic.png)\\n' > mcpv/agent.md",
      },
    });
    expect(write.isError, JSON.stringify(write)).not.toBe(true);
    expect(write).toMatchObject({ structuredContent: { exitCode: 0 } });
  } finally {
    await client.close();
  }

  await brain.onceSynced(() => brain.content('mcpv/agent')).toBe(written);
  await brain.settle();
  for (const [documentPath, markdown] of [
    ['mcpv/page.md', read],
    ['mcpv/agent.md', written],
  ] as const) {
    expect(await brain.page(storedDocumentPath(documentPath))).toBe(markdown);
    expect(resolvedLinkTargets(documentPath, markdown)).toEqual(['mcpv/pic.png']);
  }
  expect(await brain.served('mcpv/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
});

test('deleting a page through the local brain MCP leaves the images it embedded on disk, listed and served', async () => {
  await seedTree({
    'mcpd/pic.png': PNG,
    'mcpd/doc.pdf': PDF,
    'mcpd/page.md': embeddedForms('pic.png', 'clip.mp4', 'doc.pdf'),
  });
  const brain = await boot();
  const client = await brain.connectMcp();
  try {
    const removed = await client.callTool({
      name: 'exec',
      arguments: { command: 'rm mcpd/page.md' },
    });
    expect(removed.isError, JSON.stringify(removed)).not.toBe(true);
    expect(removed).toMatchObject({ structuredContent: { exitCode: 0 } });
  } finally {
    await client.close();
  }

  await brain
    .onceSynced(async () => ({
      page: await brain.content('mcpd/page'),
      onDisk: await onDisk('mcpd/page.md'),
    }))
    .toEqual({ page: 404, onDisk: 'ENOENT' });
  await brain.settle();
  expect(await onDisk('mcpd/pic.png')).toBe(sha256(PNG));
  expect(await onDisk('mcpd/doc.pdf')).toBe(sha256(PDF));
  expect(await brain.listedPaths('mcpd')).toEqual(['asset:mcpd/doc.pdf', 'asset:mcpd/pic.png']);
  expect(await brain.served('mcpd/pic.png')).toEqual({ status: 200, sha256: sha256(PNG) });
  expect(await brain.served('mcpd/doc.pdf')).toEqual({ status: 200, sha256: sha256(PDF) });
});

test('a local folder brain keeps no file versions for files it imports, uploads, copies or duplicates', async () => {
  await seedTree({ 'kept/seed.png': PNG });
  const brain = await boot();
  await brain.writePage('kept/page', '# Kept\n');
  expect(await brain.upload('kept/page.md', 'uploaded.pdf', PDF, 'parent_dir')).toMatchObject({
    path: 'kept/uploaded.pdf',
  });
  const client = await brain.connectMcp();
  try {
    const copied = await client.callTool({
      name: 'exec',
      arguments: { command: 'cp kept/seed.png kept/copied.png' },
    });
    expect(copied).toMatchObject({ structuredContent: { exitCode: 0 } });
  } finally {
    await client.close();
  }
  const booted = server;
  if (booted === undefined) throw new Error('the local project is not running');
  await brain.settle();
  const duplicated = await booted.localBrain.storage.docRegistry.duplicateAssetRecord?.({
    path: 'kept/uploaded.pdf',
    attribution: { actor: 'local-tester', session: 'local-session', summary: undefined },
  });
  expect(duplicated).toMatchObject({ ok: true, path: 'kept/uploaded copy.pdf' });
  await brain.settle();

  expect((await brain.listedPaths('kept')).filter((path) => path.startsWith('asset:'))).toEqual([
    'asset:kept/copied.png',
    'asset:kept/seed.png',
    'asset:kept/uploaded copy.pdf',
    'asset:kept/uploaded.pdf',
  ]);
  const counted = await booted.localBrain.project.db.query<{ versions: number }>(
    'SELECT count(*) AS versions FROM asset_versions',
  );
  expect(counted.rows).toEqual([{ versions: 0 }]);
});
