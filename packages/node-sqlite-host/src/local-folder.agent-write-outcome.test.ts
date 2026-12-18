import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { keepsBothSpellings } from '../../../test-support/capabilities.test-helper.ts';
import { documentIdOf } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const caseSensitive = keepsBothSpellings('a', 'A');

const SAVED = '# Doc\n\nShared paragraph.\n\nTail.\n';
const EDITED_HERE = '# Doc\n\nShared paragraph, edited here.\n\nTail.\n';
const EDITED_OUTSIDE = '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(pages: Readonly<Record<string, string>> = {}): Promise<{
  host: LocalFolderHost;
  file: string;
  heldPublication: Set<string>;
  heldIntake: Set<string>;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-agent-write-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'doc.md'), SAVED);
  for (const [relPath, content] of Object.entries(pages)) {
    await mkdir(dirname(join(folder, relPath)), { recursive: true });
    await writeFile(join(folder, relPath), content);
  }
  const heldPublication = new Set<string>();
  const heldIntake = new Set(['doc.md']);
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    holdPublication: (relPath) => heldPublication.has(relPath),
    holdIntake: (relPath) => heldIntake.has(relPath),
  });
  hosts.push(host);
  return { host, file: join(folder, 'doc.md'), heldPublication, heldIntake };
}

function collaborate(host: LocalFolderHost, name: string, document: Y.Doc): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    providers.push(
      new HocuspocusProvider({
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
      }),
    );
  });
}

async function writeDocument(
  host: LocalFolderHost,
  content: string,
  position: 'append' | 'replace',
  path = 'doc.md',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, path, {
    content,
    mode: position,
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function undoLast(
  host: LocalFolderHost,
  sessionId: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const lookup = await fetch(
    `${host.url}/v1/brains/local/documents/lookup?${new URLSearchParams({ path: 'doc.md' })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(lookup.status).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  const response = await fetch(`${host.url}/v1/brains/local/documents/${id}/undo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ sessionId }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function documentText(host: LocalFolderHost, path = 'doc.md'): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

function watchUnconfirmedSaves(): () => Record<string, unknown>[] {
  const warn = vi.spyOn(console, 'warn');
  onTestFinished(() => warn.mockRestore());
  return () =>
    warn.mock.calls
      .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : {}))
      .filter((entry: { event?: string }) => entry.event === 'agent-write-save-unconfirmed');
}

const HARD_LINK_HOLD =
  'doc.md has more than one hard link; removing the extra links releases the page.';

test('a /v1 edit to a page whose file has a second hard link answers refused with nothing to send and names the link until a person removes it', async () => {
  const { host, file } = await bootFolder();
  await host.opening;
  await link(file, join(dirname(file), 'twin.md'));
  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toContainEqual({
    relPath: 'doc.md',
    hazard: 'hard-link',
    kind: 'document',
  });

  const { status, body } = await sendEdit(host, 'patch', {
    path: 'doc.md',
    find: 'Tail.',
    replace: 'Tail, by the agent.',
    summary: 'Edit the tail',
  });

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
  expect(String(body.detail)).toContain(HARD_LINK_HOLD);
  expect(String(body.detail)).not.toContain('saves it on its own');
  expect(await documentText(host)).toContain('Tail, by the agent.');
  expect(await readFile(file, 'utf8')).toBe(SAVED);
});

test('a /v1 write to a page whose file has a second hard link answers refused with nothing to send and names the link in its answer and its log, and the save runs once the link is removed', async () => {
  const { host, file } = await bootFolder();
  const twin = join(dirname(file), 'twin.md');
  await link(file, twin);
  const unconfirmedSaves = watchUnconfirmedSaves();

  const { status, body } = await writeDocument(host, 'Agent line.\n', 'append');

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
  expect(body.detail).toEqual(expect.stringContaining(HARD_LINK_HOLD));
  expect(unconfirmedSaves()).toEqual([
    {
      event: 'agent-write-save-unconfirmed',
      'doc.name': 'doc.md',
      reason: 'path-held',
      hazard: 'hard-link',
      heldPath: 'doc.md',
    },
  ]);
  expect(await documentText(host)).toContain('Agent line.');
  expect(await readFile(file, 'utf8')).toBe(SAVED);

  await rm(twin);
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  expect(await readFile(file, 'utf8')).toContain('Agent line.');
});

test.skipIf(process.platform === 'win32')(
  'a /v1 write to a page with pending edits whose file was replaced by a symbolic link names the link as what holds its save',
  async () => {
    const { host, file, heldPublication } = await bootFolder({ 'target.md': '# Target\n' });
    await host.opening;
    heldPublication.add('doc.md');
    const pending = await writeDocument(host, EDITED_HERE, 'replace');
    expect(pending.body).toMatchObject({ outcome: 'projection_held', saved: false });
    const replacement = join(dirname(dirname(file)), 'replacement');
    await symlink('target.md', replacement);
    await rename(replacement, file);
    heldPublication.clear();
    const pass = await host.localBrain.files.reconcile();
    expect(pass.heldNames).toContainEqual({
      relPath: 'doc.md',
      hazard: 'symlink',
      kind: 'document',
    });
    const unconfirmedSaves = watchUnconfirmedSaves();

    const { status, body } = await writeDocument(host, 'Agent line.\n', 'append');

    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
    expect(body.detail).toEqual(
      expect.stringContaining(
        'doc.md is a symbolic link; replacing it with the file itself releases the page.',
      ),
    );
    expect(unconfirmedSaves()).toEqual([
      expect.objectContaining({ reason: 'path-held', hazard: 'symlink', heldPath: 'doc.md' }),
    ]);
    expect(await readFile(join(dirname(file), 'target.md'), 'utf8')).toBe('# Target\n');
  },
);

test.skipIf(process.platform === 'win32')(
  'a /v1 write to a page whose folder was replaced by a symbolic link leaving the folder is refused as a link and writes nothing through it',
  async () => {
    const { host, file } = await bootFolder({ 'docs/a.md': '# A\n' });
    await host.opening;
    await host.localBrain.files.reconcile();
    const docs = join(dirname(file), 'docs');
    const realDocs = join(dirname(dirname(file)), 'real-docs');
    await rename(docs, realDocs);
    await symlink(realDocs, docs);
    expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();

    const { status, body } = await writeDocument(host, 'Agent line.\n', 'append', 'docs/a.md');

    expect(status, JSON.stringify(body)).toBe(400);
    expect(body).toMatchObject({
      code: 'BAD_REQUEST',
      data: { type: 'urn:openknowledge:error:symlink-refused' },
    });
    expect(String(body.message)).toContain('is a link');
    expect(await readFile(join(realDocs, 'a.md'), 'utf8')).toBe('# A\n');
  },
);

test('a /v1 undo whose save a second hard link holds answers refused with nothing to send and names the link', async () => {
  const { host, file } = await bootFolder();
  const written = await writeDocument(host, 'Agent line.\n', 'append');
  expect(written.body).toMatchObject({ outcome: 'applied', saved: true });
  expect(await readFile(file, 'utf8')).toContain('Agent line.');
  await link(file, join(dirname(file), 'twin.md'));

  const { status, body } = await undoLast(host, written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ undone: true, outcome: 'refused', saved: false, nextStep: 'none' });
  expect(body.detail).toEqual(
    expect.stringContaining(`${HARD_LINK_HOLD} The undo is kept in the document.`),
  );
  expect(String(body.detail)).toContain('Do not repeat this undo.');
  expect(await documentText(host)).not.toContain('Agent line.');
  expect(await readFile(file, 'utf8')).toContain('Agent line.');
});

test('a /v1 undo whose save waits on a file that is not UTF-8 answers refused with nothing to send and says so, and saves once the file is text again', async () => {
  const { host, file, heldIntake } = await bootFolder();
  const written = await writeDocument(host, 'Agent line.\n', 'append');
  expect(written.body).toMatchObject({ outcome: 'applied', saved: true });
  const notText = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
  await writeFile(file, notText);

  const { status, body } = await undoLast(host, written.body.sessionId);

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ undone: true, outcome: 'refused', saved: false, nextStep: 'none' });
  expect(body.detail).toBe(
    'The file on disk is not valid UTF-8 text. The undo is kept in the document. OpenKnowledge does not write over it, and no save runs until someone saves the file as text again. Tell the user which file it is. Do not repeat this undo.',
  );
  expect(await readFile(file)).toEqual(notText);

  heldIntake.clear();
  await writeFile(file, SAVED.replace('Tail.', 'Tail, saved as text.'));
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  const saved = await readFile(file, 'utf8');
  expect(saved).toContain('Tail, saved as text.');
  expect(saved).not.toContain('Agent line.');
});

test('a /v1 write that creates a page whose name differs from a page on disk only by letter case is refused as a name collision naming both, and nothing is created or written', async () => {
  const { host, file } = await bootFolder({ 'STRASSE.md': '# Strasse\n' });
  await host.opening;
  await host.localBrain.files.reconcile();
  const unconfirmedSaves = watchUnconfirmedSaves();

  const { status, body } = await writeDocument(host, 'Agent line.\n', 'append', 'straße.md');

  expect(status, JSON.stringify(body)).toBe(409);
  expect(body).toMatchObject({
    code: 'NAME_COLLISION',
    message: expect.stringContaining("'straße.md' differs from 'STRASSE.md' only in letter case"),
    data: { clashesWith: 'STRASSE.md' },
  });
  expect(unconfirmedSaves()).toEqual([]);
  const missing = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: 'straße.md' })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(missing.status).toBe(404);
  await host.localBrain.files.reconcile();
  expect(await readdir(dirname(file))).not.toContain('straße.md');
});

test.skipIf(!caseSensitive)(
  'a /v1 write to a page whose file was renamed on disk to a name that differs from another page only by letter case answers refused with nothing to send, names both, and saves once one is renamed',
  async () => {
    const { host, file } = await bootFolder({ 'Notes.md': '# Notes\n', 'other.md': '# Other\n' });
    await host.opening;
    await host.localBrain.files.reconcile();
    await rename(join(dirname(file), 'other.md'), join(dirname(file), 'notes.md'));
    await host.localBrain.files.reconcile();
    const unconfirmedSaves = watchUnconfirmedSaves();

    const { status, body } = await writeDocument(host, 'Agent line.\n', 'append', 'other.md');

    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
    expect(body.detail).toEqual(
      expect.stringContaining(
        'the name notes.md differs from Notes.md only by letter case or Unicode form; renaming one of them releases the page.',
      ),
    );
    expect(String(body.detail)).not.toContain('on its own');
    expect(unconfirmedSaves()).toEqual([
      expect.objectContaining({
        'doc.name': 'other.md',
        reason: 'path-held',
        hazard: 'name-clash',
        heldPath: 'notes.md',
      }),
    ]);
    expect(await documentText(host, 'other.md')).toContain('Agent line.');

    await rename(join(dirname(file), 'notes.md'), join(dirname(file), 'renamed.md'));
    await host.localBrain.files.reconcile();
    await host.localBrain.files.reconcile();
    expect(await readFile(join(dirname(file), 'renamed.md'), 'utf8')).toContain('Agent line.');
  },
);

test('a /v1 write to a page whose folder was replaced by a file answers refused with nothing to send, names the file, and saves once it is removed', async () => {
  const { host, file } = await bootFolder({ 'sub/inside.md': '# Inside\n' });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const sub = join(dirname(file), 'sub');
  const settle = files.settleAfterAgentWrite.bind(files);
  vi.spyOn(files, 'settleAfterAgentWrite').mockImplementationOnce(async (name, options) => {
    await rm(sub, { recursive: true });
    await writeFile(sub, 'Not a folder.\n');
    return settle(name, options);
  });
  const unconfirmedSaves = watchUnconfirmedSaves();

  const { status, body } = await writeDocument(host, 'Agent line.\n', 'append', 'sub/inside.md');

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
  expect(body.detail).toEqual(
    expect.stringContaining(
      'sub is not a folder; renaming or removing what is there releases the page.',
    ),
  );
  expect(unconfirmedSaves()).toEqual([
    expect.objectContaining({
      'doc.name': 'sub/inside.md',
      reason: 'path-held',
      hazard: 'file-type',
      heldPath: 'sub',
    }),
  ]);
  expect(await documentText(host, 'sub/inside.md')).toContain('Agent line.');

  await rm(sub);
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();
  expect(await readFile(join(sub, 'inside.md'), 'utf8')).toBe('# Inside\n\nAgent line.\n');
});

test('a /v1 write over an outside edit takes it in first, answers merged-first and saves both', async () => {
  const { host, file } = await bootFolder();
  await writeFile(file, SAVED.replace('Tail.', 'Tail, edited outside.'));

  const { status, body } = await writeDocument(host, 'Agent line.\n', 'append');

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'merged_first', saved: true, nextStep: 're_read' });
  expect(body.warnings).toEqual([
    {
      code: 'disk_edit_reconciled',
      detail: expect.stringContaining('the document now reflects that edit plus yours'),
    },
  ]);
  const saved = await readFile(file, 'utf8');
  expect(saved).toContain('Tail, edited outside.');
  expect(saved).toContain('Agent line.');
});

test('a /v1 edit over an outside edit to a block changed here keeps both versions and answers both-kept', async () => {
  const { host, file, heldPublication } = await bootFolder();
  heldPublication.add('doc.md');
  const first = await writeDocument(host, EDITED_HERE, 'replace');
  expect(first.body).toMatchObject({ outcome: 'projection_held', saved: false });
  expect(await readFile(file, 'utf8')).toBe(SAVED);
  await writeFile(file, EDITED_OUTSIDE);
  heldPublication.clear();

  const { status, body } = await sendEdit(host, 'patch', {
    path: 'doc.md',
    find: 'Tail.',
    replace: 'Tail, by the agent.',
    summary: 'Edit the tail',
  });

  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ outcome: 'both_kept', saved: true, nextStep: 're_read' });
  const saved = await readFile(file, 'utf8');
  expect(saved).toContain('Shared paragraph, edited here.');
  expect(saved).toContain('Shared paragraph, edited outside.');
  expect(saved).toContain('Tail, by the agent.');
});

test('a /v1 write over a file that is not UTF-8 is refused before it is written, and says why', async () => {
  const { host, file } = await bootFolder();
  await writeFile(file, Buffer.from([0xff, 0x61]));

  const { status, body } = await writeDocument(host, 'Agent line.\n', 'append');

  expect(status, JSON.stringify(body)).toBe(409);
  expect(body).toMatchObject({
    code: 'DOCUMENT_IN_CONFLICT',
  });
  expect(String(body.message)).toContain('is not valid UTF-8 text');
  expect(JSON.stringify(body)).not.toContain('resolve it in the OpenKnowledge app');
  expect(await readFile(file)).toEqual(Buffer.from([0xff, 0x61]));
});

async function editDocument(
  host: LocalFolderHost,
  route: string,
  request: Readonly<Record<string, unknown>>,
): Promise<{ status: number; code: unknown; data: unknown }> {
  const response = await fetch(`${host.url}/v1/brains/local/documents/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(request),
  });
  const { code, data } = (await response.json()) as { code?: unknown; data?: unknown };
  return { status: response.status, code, data };
}

async function sendEdit(
  host: LocalFolderHost,
  route: 'patch' | 'write' | 'frontmatter/patch',
  { path, position, patch, ...request }: Readonly<Record<string, unknown>>,
): Promise<{ status: number; body: Record<string, unknown>; retryAfter: string | null }> {
  const located = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: String(path) })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  const found = (await located.json()) as Record<string, unknown> & { document?: { id: string } };
  if (!located.ok || found.document === undefined)
    return { status: located.status, body: found, retryAfter: located.headers.get('retry-after') };
  const body =
    route === 'write'
      ? { ...request, mode: position }
      : route === 'frontmatter/patch'
        ? { ...request, set: patch }
        : request;
  const operation = route === 'patch' ? 'find-replace' : route;
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/${found.document.id}/content/${operation}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify(body),
    },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    retryAfter: response.headers.get('retry-after'),
  };
}

async function typeAsAPerson(host: LocalFolderHost, line: string): Promise<void> {
  const person = new Y.Doc();
  await collaborate(host, 'doc.md', person);
  const source = person.getText('source');
  source.insert(source.length, `\n${line}\n`);
  await expect.poll(() => documentText(host), { timeout: 5_000 }).toContain(line);
}

function freezeClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

test('a /v1 edit names the cause of a 404 in its code, so a missing document and missing text differ', async () => {
  const { host } = await bootFolder();

  const missingDocument = await editDocument(
    host,
    'doc_01jcx3r7m8e9fq2v5w6yz0zzzz/content/find-replace',
    { find: 'Tail.', replace: 'Tail, by the agent.' },
  );
  const missingText = await editDocument(
    host,
    `${await documentIdOf(host, 'doc.md')}/content/find-replace`,
    {
      find: 'Absent text.',
      replace: 'Present text.',
    },
  );

  expect({ missingDocument, missingText }).toEqual({
    missingDocument: {
      status: 404,
      code: 'NOT_FOUND',
      data: expect.objectContaining({ resource: 'document' }),
    },
    missingText: { status: 404, code: 'TARGET_NOT_FOUND', data: undefined },
  });
});

test('a /v1 write over what a person just typed names the concurrent overwrite in its code', async () => {
  const { host } = await bootFolder();
  await host.opening;
  freezeClock();
  await typeAsAPerson(host, 'Typed by a person.');

  const overwrite = await editDocument(
    host,
    `${await documentIdOf(host, 'doc.md')}/content/write`,
    { content: '# Replaced\n', mode: 'replace' },
  );

  expect(overwrite).toMatchObject({
    status: 409,
    code: 'CONCURRENT_OVERWRITE_REFUSED',
  });
});

const NOT_UTF8 = Buffer.from([0xff, 0x61]);
const NOT_UTF8_DETAIL = 'is not valid UTF-8 text';

interface FolderRefusal {
  readonly type: string;
  readonly code: string;
  readonly route: 'patch' | 'write' | 'frontmatter/patch';
  readonly request: Readonly<Record<string, unknown>>;
  readonly status: number;
  readonly pages?: Readonly<Record<string, string>>;
  readonly onDisk?: string | Buffer;
  readonly detail?: string;
}

test.each<FolderRefusal>([
  {
    type: 'document-in-conflict',
    code: 'DOCUMENT_IN_CONFLICT',
    route: 'patch',
    request: { path: 'doc.md', find: 'Tail.', replace: 'Tail, by the agent.' },
    onDisk: NOT_UTF8,
    status: 409,
    detail: NOT_UTF8_DETAIL,
  },
  {
    type: 'reserved-document-name',
    code: 'RESERVED_DOCUMENT_NAME',
    route: 'patch',
    request: { path: '__template__/note.md', find: 'Tail.', replace: 'Tail, by the agent.' },
    status: 400,
    detail: 'addresses no document',
  },
  {
    type: 'frontmatter-malformed',
    code: 'FRONTMATTER_MALFORMED',
    route: 'write',
    request: {
      path: 'doc.md',
      content: '---\ntitle: [unclosed\n---\n\nBody.\n',
      position: 'replace',
    },
    status: 400,
    detail: 'Quote string values containing YAML-significant characters',
  },
  {
    type: 'frontmatter-edit-not-supported',
    code: 'FRONTMATTER_EDIT_NOT_SUPPORTED',
    route: 'patch',
    pages: { 'doc.md': 'Body.\n' },
    request: { path: 'doc.md', find: 'Body.', replace: '---\ntitle: New\n---\n\nBody.' },
    status: 400,
  },
  {
    type: 'invalid-frontmatter-patch',
    code: 'BAD_REQUEST',
    route: 'frontmatter/patch',
    request: { path: 'doc.md', patch: { frontmatter: 'reserved' } },
    status: 400,
  },
])('a /v1 $route the folder refuses with $type answers $status', async (refusal) => {
  const { host, file } = await bootFolder(refusal.pages);
  if (refusal.onDisk !== undefined) await writeFile(file, refusal.onDisk);

  const { status, body } = await sendEdit(host, refusal.route, {
    ...refusal.request,
    summary: 'Agent change',
  });

  expect({ status, body }, JSON.stringify(body)).toMatchObject({
    status: refusal.status,
    body: { code: refusal.code },
  });
  if (refusal.detail !== undefined)
    expect(String(body.message).split(refusal.detail), String(body.message)).toHaveLength(2);
});

test('a /v1 write to a page whose deletion is still closing answers with the wait stated once', async () => {
  const { host } = await bootFolder();
  await host.opening;
  const { application, hocuspocus } = host.runtime;
  const resident = await hocuspocus.openDirectConnection('doc.md');
  const unloading = Promise.withResolvers<void>();
  const releaseUnloading = Promise.withResolvers<void>();
  hocuspocus.configuration.extensions.push({
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== 'doc.md') return;
      unloading.resolve();
      await releaseUnloading.promise;
    },
  });
  try {
    const deleting = application.deleteDocuments?.({
      scope: 'doc',
      path: storedDocumentPath('doc.md'),
      attribution: { actor: 'agent-deleter', session: 'deleter', summary: undefined },
    });
    await unloading.promise;

    const { status, body, retryAfter } = await sendEdit(host, 'write', {
      path: 'doc.md',
      content: '# Replaced\n',
      position: 'replace',
      summary: 'Replace the page',
    });

    const message = String(body.message);
    expect({ status, retryAfter, code: body.code }, message).toEqual({
      status: 429,
      retryAfter: '1',
      code: 'BRAIN_BUSY',
    });
    expect(message, message).toMatch(/^This document is being renamed or deleted\./);
    expect(message.split(/retry after/i), message).toHaveLength(2);
    releaseUnloading.resolve();
    expect(await deleting).toMatchObject({ ok: true });
  } finally {
    releaseUnloading.resolve();
    await resident.disconnect();
  }
});

test('a /v1 create of a credentials file name is refused as a reserved name', async () => {
  const { host } = await bootFolder();

  const response = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: '.env', content: 'Secret.\n', summary: 'Write a hidden page' }),
  });
  const status = response.status;
  const body = (await response.json()) as Record<string, unknown>;

  expect(status, JSON.stringify(body)).toBe(400);
  expect(body).toMatchObject({ code: 'RESERVED_DOCUMENT_NAME' });
  expect(String(body.message)).toContain('names a credentials file');
});

test('a page a collaboration client marks in conflict still takes agent edits and writes through /v1', async () => {
  const { host, file } = await bootFolder();
  await host.opening;
  const client = new Y.Doc();
  await collaborate(host, 'doc.md', client);
  client.getMap('lifecycle').set('status', 'conflict');
  const status = () =>
    host.runtime.hocuspocus.documents.get('doc.md')?.getMap('lifecycle').get('status');
  await expect.poll(status, { timeout: 5_000 }).toBe('conflict');

  const edited = await sendEdit(host, 'patch', {
    path: 'doc.md',
    find: 'Tail.',
    replace: 'Tail, by the agent.',
    summary: 'Edit the tail',
  });
  const written = await writeDocument(host, 'Agent line.\n', 'append');

  expect({ edited, written }).toMatchObject({
    edited: { status: 200, body: { outcome: 'applied', saved: true } },
    written: { status: 200, body: { outcome: 'applied', saved: true } },
  });
  expect(status()).toBe('conflict');
  const saved = await readFile(file, 'utf8');
  expect(saved).toContain('Tail, by the agent.');
  expect(saved).toContain('Agent line.');
});

test('a /v1 lookup of a page whose file was renamed on disk answers document-not-found and names the new name', async () => {
  const { host, file } = await bootFolder({ 'journal/today.md': '# Today\n' });
  const journal = join(dirname(file), 'journal');
  await rename(join(journal, 'today.md'), join(journal, 'yesterday.md'));
  expect(await host.settleProjection(15_000)).toBe(true);

  const located = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: 'journal/today.md' })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  const body = (await located.json()) as Record<string, unknown>;

  expect(located.status, JSON.stringify(body)).toBe(404);
  expect(body).toMatchObject({ data: { type: 'urn:openknowledge:error:document-not-found' } });
  expect(String(body.message)).toContain('journal/today.md was renamed to journal/yesterday.md');
});

function takeEveryAgentSessionSlot(host: LocalFolderHost): void {
  const { sessionManager } = host.runtime.application;
  const releases = Array.from({ length: sessionManager.sessionLimit }, (_, index) =>
    sessionManager.reserveSlot(`filler-${index}`, 'filler'),
  );
  onTestFinished(() => {
    for (const release of releases) release?.();
  });
}

test('a /v1 edit to a page that is not open while every agent session slot is taken answers 503 TOO_MANY_AGENT_SESSIONS and a Retry-After', async () => {
  const { host } = await bootFolder({ 'cold.md': '# Cold\n' });
  expect(host.runtime.hocuspocus.documents.has('cold.md')).toBe(false);
  takeEveryAgentSessionSlot(host);

  const { status, body, retryAfter } = await sendEdit(host, 'patch', {
    path: 'cold.md',
    find: '# Cold',
    replace: '# Warm',
  });

  expect({ status, retryAfter, code: body.code }).toMatchObject({
    status: 503,
    retryAfter: '10',
    code: 'TOO_MANY_AGENT_SESSIONS',
  });
  expect(await documentText(host, 'cold.md')).toBe('# Cold\n');
});

test('a /v1 write to a page that is not open while every agent session slot is taken answers 503 TOO_MANY_AGENT_SESSIONS and a Retry-After', async () => {
  const { host } = await bootFolder({ 'cold.md': '# Cold\n' });
  expect(host.runtime.hocuspocus.documents.has('cold.md')).toBe(false);
  takeEveryAgentSessionSlot(host);

  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    'cold.md',
    { content: 'Agent line.\n', mode: 'append' },
    { create: false },
  );

  expect({
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    code: ((await response.json()) as { code?: unknown }).code,
  }).toMatchObject({
    status: 503,
    retryAfter: '10',
    code: 'TOO_MANY_AGENT_SESSIONS',
  });
});
