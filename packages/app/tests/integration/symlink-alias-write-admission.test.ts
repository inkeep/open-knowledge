import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { connectFetchMcpClient, uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentPatchRequest,
  agentWriteMd,
  agentWriteMdRequest,
  brainApiUrl,
  createPageRequest,
  createTestServer,
  deletePageRequest,
  expectAuthRejection,
  fetchDocumentContent,
  fileActionResponse,
  fileActionsAt,
  pollUntil,
  recheckLocalFiles,
  type TestServer,
} from './test-harness';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9f50000000049454e44ae426082',
  'hex',
);

let contentDir: string;
let server: TestServer;

beforeEach(async () => {
  contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-symlink-write-')));
  writeFileSync(join(contentDir, 'target.md'), '# Target\n', 'utf-8');
  symlinkSync('target.md', join(contentDir, 'alias.md'));
  writeFileSync(join(contentDir, 'other.md'), '# Other\n', 'utf-8');
  mkdirSync(join(contentDir, 'real'));
  writeFileSync(join(contentDir, 'real', 'inner.md'), '# Inner\n', 'utf-8');
  symlinkSync('real', join(contentDir, 'linked'));
  writeFileSync(join(contentDir, 'pic.png'), PNG);
  server = await createTestServer({ contentDir });
}, HARNESS_BOOT_TIMEOUT_MS);

afterEach(async () => {
  await server.cleanup();
  rmSync(contentDir, { recursive: true, force: true });
});

const EDIT_THE_TARGET_FILE = 'Edit the file it links to instead.';
const CHOOSE_ANOTHER_PATH = "Choose a path that isn't a link or inside one.";

function linkRefusal(link: string, advice = EDIT_THE_TARGET_FILE): string {
  return `'${link}' is a link, so it isn't synced. ${advice}`;
}

async function storedContent(path: string): Promise<string | undefined> {
  const response = await fetchDocumentContent(server.port, path);
  if (response.status === 404) return undefined;
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function targetFileReaches(targetPath: string, text: string, what: string): Promise<void> {
  await pollUntil(() => readFileSync(targetPath, 'utf-8').includes(text), 10_000, 100, what);
}

async function expectV1Refusal(response: Response, message: string): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(400);
  expect(JSON.parse(body)).toMatchObject({
    code: 'BAD_REQUEST',
    message,
  });
}

async function expectApiNameCollision(response: Response): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(409);
  expect(JSON.parse(body)).toMatchObject({ type: 'urn:openknowledge:error:name-collision' });
}

async function expectV1NameCollision(response: Response): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(409);
  expect(JSON.parse(body)).toMatchObject({ code: 'NAME_COLLISION' });
}

async function expectAlreadyExists(response: Response): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(409);
  expect(body).toContain('urn:openknowledge:error:doc-already-exists');
}

async function expectTheLinksKept(): Promise<void> {
  expect(lstatSync(join(contentDir, 'alias.md')).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(contentDir, 'linked')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(contentDir, 'target.md'), 'utf-8')).toBe('# Target\n');
  expect(await storedContent('alias.md')).toBeUndefined();
}

async function expectApiRefusal(response: Response, message: string): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(400);
  expect(JSON.parse(body)).toMatchObject({
    type: 'urn:openknowledge:error:symlink-refused',
    title: message,
  });
}

async function expectNothingCreated(): Promise<void> {
  expect(lstatSync(join(contentDir, 'alias.md')).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(contentDir, 'linked')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(contentDir, 'target.md'), 'utf-8')).toBe('# Target\n');
  expect(readdirSync(join(contentDir, 'real'))).toEqual(['inner.md']);
  const names = (await readBrainListing(server.port, {})).items.flatMap((item) =>
    item.kind === 'document' && !item.isSymlink ? [item.path] : [],
  );
  expect(names).toEqual(expect.arrayContaining(['target.md', 'other.md', 'real/inner.md']));
  expect(names).not.toContain('alias.md');
  expect(names.filter((name) => name?.startsWith('linked'))).toEqual([]);
  expect(await storedContent('alias.md')).toBeUndefined();
}

async function linkRowAt(path: string): Promise<void> {
  await pollUntil(
    async () =>
      (await readBrainListing(server.port, {})).items.some(
        (item) => item.kind === 'symlink' && item.path === path,
      ),
    10_000,
    100,
    `the link at ${path} to become a link row`,
  );
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: 'POST',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function withMcp<T>(
  path: '/brain-mcp',
  run: (client: Awaited<ReturnType<typeof connectFetchMcpClient>>) => Promise<T>,
): Promise<T> {
  const client = await connectFetchMcpClient(
    `http://127.0.0.1:${server.port}${path}`,
    (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set(SESSION_ID_HEADER, 'symlink-agent');
      return fetch(input, { ...init, headers });
    },
  );
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function toolText(result: unknown): string {
  const [first] = (result as { content: { text: string }[] }).content;
  return first?.text ?? '';
}

async function execRefusal(command: string): Promise<unknown> {
  return withMcp('/brain-mcp', async (client) => {
    const result = await client.callTool({ name: 'exec', arguments: { command } });
    return (JSON.parse(toolText(result)) as { error?: unknown }).error;
  });
}

async function assertAliasWriteLeavesTheTargetIntact(): Promise<void> {
  const aliasPath = join(server.contentDir, 'alias.md');
  const targetPath = join(server.contentDir, 'target.md');
  await agentWriteMd(server, '# First target edit\n', {
    docName: 'target.md',
    position: 'replace',
  });
  await targetFileReaches(targetPath, 'First target edit', 'the first edit to reach target.md');
  const aliasWrite = await agentWriteMdRequest(server, {
    markdown: '# Via alias\n',
    docName: 'alias.md',
    position: 'replace',
  });
  await expectV1NameCollision(aliasWrite);
  expect(lstatSync(aliasPath).isSymbolicLink()).toBe(true);
  expect(readlinkSync(aliasPath)).toBe('target.md');
  const [target, alias] = await Promise.all([
    storedContent('target.md'),
    storedContent('alias.md'),
  ]);
  expect(target).toBe('# First target edit\n');
  expect(alias).toBeUndefined();
  await agentWriteMd(server, '# Later target edit\n', {
    docName: 'target.md',
    position: 'replace',
  });
  await targetFileReaches(targetPath, 'Later target edit', 'the later edit to reach target.md');
  expect(await storedContent('target.md')).toContain('Later target edit');
}

test('a write to a page name whose file is a link leaves no document of its own and later target edits still reach the file', async () => {
  await assertAliasWriteLeavesTheTargetIntact();
});

describe('every write surface of the folder host reaches the real item through a link in the folder', () => {
  test('a /v1 patch to a page name whose file is a link finds no page, a create refuses the occupied name, and a patch or write under a symlinked folder lands in the real folder', async () => {
    const missing = await agentPatchRequest(server, {
      docName: 'alias.md',
      find: 'Target',
      replace: 'Changed',
    });
    expect(missing.status, await missing.clone().text()).toBe(404);
    const patched = await agentPatchRequest(server, {
      docName: 'linked/inner.md',
      find: 'Inner',
      replace: 'Patched',
    });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect(await patched.json()).toMatchObject({
      outcome: 'applied',
      document: { path: 'real/inner.md' },
    });
    await targetFileReaches(join(contentDir, 'real', 'inner.md'), '# Patched', 'the patch to land');
    await expectV1NameCollision(
      await createPageRequest(server, { path: 'alias.md', content: '# Created\n' }),
    );
    const written = await agentWriteMdRequest(server, {
      markdown: '# New\n',
      docName: 'linked/new.md',
      position: 'replace',
    });
    expect(written.status, await written.clone().text()).toBe(200);
    expect(await written.json()).toMatchObject({
      outcome: 'applied',
      document: { path: 'real/new.md' },
    });
    await targetFileReaches(join(contentDir, 'real', 'new.md'), '# New', 'real/new.md to land');
    await expectTheLinksKept();
  });

  test('the retiring /api create route finds the page a symlinked name links to, the rename route refuses a destination a link holds, and a rename into or out of a symlinked folder moves the real page', async () => {
    await expectAlreadyExists(await post('/api/create-page', { path: 'alias.md' }));
    await expectApiNameCollision(
      await post('/api/rename-path', { kind: 'file', fromPath: 'other.md', toPath: 'alias.md' }),
    );
    await expectApiNameCollision(
      await post('/api/rename-path', { kind: 'folder', fromPath: 'real', toPath: 'linked' }),
    );
    const linkItself = await post('/api/rename-path', {
      kind: 'folder',
      fromPath: 'linked',
      toPath: 'renamed',
    });
    expect(linkItself.status, await linkItself.clone().text()).toBe(404);
    expect(readdirSync(join(contentDir, 'real'))).toEqual(['inner.md']);
    await expectNothingCreated();
    const into = await post('/api/rename-path', {
      kind: 'file',
      fromPath: 'other.md',
      toPath: 'linked/other.md',
    });
    expect(into.status, await into.clone().text()).toBe(200);
    expect(await into.json()).toMatchObject({
      renamed: [{ fromPath: 'other.md', toPath: 'real/other.md' }],
    });
    const outOf = await post('/api/rename-path', {
      kind: 'file',
      fromPath: 'linked/inner.md',
      toPath: 'moved.md',
    });
    expect(outOf.status, await outOf.clone().text()).toBe(200);
    expect(await outOf.json()).toMatchObject({
      renamed: [{ fromPath: 'real/inner.md', toPath: 'moved.md' }],
    });
    await targetFileReaches(join(contentDir, 'real', 'other.md'), '# Other', 'real/other.md');
    await targetFileReaches(join(contentDir, 'moved.md'), '# Inner', 'moved.md');
    await expectTheLinksKept();
    expect(await storedContent('linked/other.md')).toBe('# Other\n');
    expect(await storedContent('other.md')).toBeUndefined();
  });

  test('a duplicate passes over a copy name that is a link on disk, and a duplicate through a symlinked folder copies the real page', async () => {
    symlinkSync('target.md', join(contentDir, 'other copy.md'));
    const duplicated = await fileActionsAt(server).duplicate({ kind: 'file', path: 'other.md' });
    expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(201);
    expect(await storedContent('other copy 2.md')).toBe('# Other\n');
    expect(lstatSync(join(contentDir, 'other copy.md')).isSymbolicLink()).toBe(true);
    expect(await storedContent('other copy.md')).toBeUndefined();
    await expectNothingCreated();
    const throughLink = await fileActionsAt(server).duplicate({
      kind: 'file',
      path: 'linked/inner.md',
    });
    expect(throughLink).toMatchObject({
      status: 201,
      body: { path: 'real/inner copy.md' },
    });
    expect(await storedContent('real/inner copy.md')).toBe('# Inner\n');
    await expectTheLinksKept();
  });

  test('a folder create onto a symlinked folder is refused and one under it lands in the real folder', async () => {
    await expectV1NameCollision(
      fileActionResponse(await fileActionsAt(server).createFolder({ path: 'linked' })),
    );
    await expectNothingCreated();
    const created = await post(new URL(brainApiUrl(server.port, 'folders')).pathname, {
      path: 'linked/sub',
    });
    expect(created.status, await created.clone().text()).toBe(201);
    expect(await created.json()).toMatchObject({ kind: 'folder', path: 'real/sub' });
    await pollUntil(
      () =>
        lstatSync(join(contentDir, 'real', 'sub'), { throwIfNoEntry: false })?.isDirectory() ===
        true,
      10_000,
      100,
      'real/sub to be made on disk',
    );
    await expectTheLinksKept();
  });

  test('a trash restore of a page onto a path that is now a link row lands under the first free name and leaves the link as it was', async () => {
    const deleted = await deletePageRequest(server, 'other.md');
    const deletedBody = await deleted.text();
    expect(deleted.status, deletedBody).toBe(200);
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    const otherPath = join(contentDir, 'other.md');
    await pollUntil(
      () => lstatSync(otherPath, { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move other.md into the trash',
    );
    symlinkSync('target.md', otherPath);
    await linkRowAt('other.md');

    const restore = await post(
      new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
        .pathname,
      {},
    );
    const restoreBody = await restore.text();

    expect(restore.status, restoreBody).toBe(200);
    expect(JSON.parse(restoreBody)).toMatchObject({
      restoredPath: 'other-1.md',
      filesMissing: false,
    });
    await pollUntil(
      () => lstatSync(join(contentDir, 'other-1.md'), { throwIfNoEntry: false })?.isFile() === true,
      10_000,
      100,
      'other-1.md to be written',
    );
    expect(readFileSync(join(contentDir, 'other-1.md'), 'utf-8')).toBe('# Other\n');
    expect(await storedContent('other-1.md')).toBe('# Other\n');
    expect(readlinkSync(otherPath)).toBe('target.md');
    expect(readFileSync(join(contentDir, 'target.md'), 'utf-8')).toBe('# Target\n');
    const trash = await fetch(brainApiUrl(server.port, 'trash'), {
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
    });
    const trashBody = await trash.text();
    expect(trash.status, trashBody).toBe(200);
    expect(trashBody).not.toContain(trashEntryId);
  });

  test('a trash restore of an attachment onto a path that is now a link keeps its bytes in the trash, reports them missing and places them once the link is gone', async () => {
    const deleted = fileActionResponse(
      await fileActionsAt(server).delete({ kind: 'asset', path: 'pic.png' }),
    );
    const deletedBody = await deleted.text();
    expect(deleted.status, deletedBody).toBe(200);
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    const picPath = join(contentDir, 'pic.png');
    await pollUntil(
      () => lstatSync(picPath, { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move pic.png into the trash',
    );
    symlinkSync('target.md', picPath);
    const restorePath = new URL(
      brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`),
    ).pathname;

    const blocked = await post(restorePath, {});
    const blockedBody = await blocked.text();

    expect(blocked.status, blockedBody).toBe(200);
    expect(JSON.parse(blockedBody)).toMatchObject({ restoredPath: 'pic.png', filesMissing: true });
    expect(readlinkSync(picPath)).toBe('target.md');
    expect(readFileSync(join(contentDir, 'target.md'), 'utf-8')).toBe('# Target\n');

    rmSync(picPath);
    const retried = await post(restorePath, {});
    const retriedBody = await retried.text();

    expect(retried.status, retriedBody).toBe(200);
    expect(JSON.parse(retriedBody)).toMatchObject({ restoredPath: 'pic.png', filesMissing: false });
    expect(readFileSync(picPath)).toEqual(PNG);
  });

  test('a trash restore with no link on its path succeeds while another page is a link', async () => {
    const deleted = await deletePageRequest(server, 'other.md');
    const deletedBody = await deleted.text();
    expect(deleted.status, deletedBody).toBe(200);
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    const otherPath = join(contentDir, 'other.md');
    await pollUntil(
      () => lstatSync(otherPath, { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move other.md into the trash',
    );
    expect(lstatSync(join(contentDir, 'alias.md')).isSymbolicLink()).toBe(true);

    const restored = await post(
      new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
        .pathname,
      {},
    );
    const restoredBody = await restored.text();
    expect(restored.status, restoredBody).toBe(200);
    expect(JSON.parse(restoredBody)).toMatchObject({ restoredPath: 'other.md' });
    expect(readFileSync(otherPath, 'utf-8')).toBe('# Other\n');
    expect(await storedContent('other.md')).toBe('# Other\n');
  });

  test('a trash restore of a page whose folder is now a link row lands in the folder the link points to and leaves the link as it was', async () => {
    writeFileSync(join(contentDir, 'real', 'kept.md'), '# Kept\n', 'utf-8');
    await pollUntil(
      async () => (await storedContent('real/kept.md')) !== undefined,
      10_000,
      100,
      'real/kept.md to be stored',
    );
    const deleted = await deletePageRequest(server, 'real/inner.md');
    const deletedBody = await deleted.text();
    expect(deleted.status, deletedBody).toBe(200);
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    const innerPath = join(contentDir, 'real', 'inner.md');
    await pollUntil(
      () => lstatSync(innerPath, { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move real/inner.md into the trash',
    );
    rmSync(join(contentDir, 'linked'));
    rmSync(join(contentDir, 'real'), { recursive: true });
    mkdirSync(join(contentDir, 'elsewhere'));
    symlinkSync('elsewhere', join(contentDir, 'real'));
    await linkRowAt('real');

    const restored = await post(
      new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
        .pathname,
      {},
    );
    const restoredBody = await restored.text();

    expect(restored.status, restoredBody).toBe(200);
    expect(JSON.parse(restoredBody)).toMatchObject({
      restoredPath: 'elsewhere/inner.md',
      filesMissing: false,
    });
    await pollUntil(
      () =>
        lstatSync(join(contentDir, 'elsewhere', 'inner.md'), {
          throwIfNoEntry: false,
        })?.isFile() === true,
      10_000,
      100,
      'elsewhere/inner.md to be written',
    );
    expect(readFileSync(join(contentDir, 'elsewhere', 'inner.md'), 'utf-8')).toBe('# Inner\n');
    expect(await storedContent('elsewhere/inner.md')).toBe('# Inner\n');
    expect(lstatSync(join(contentDir, 'real')).isSymbolicLink()).toBe(true);
    const trash = await fetch(brainApiUrl(server.port, 'trash'), {
      headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
    });
    const trashBody = await trash.text();
    expect(trash.status, trashBody).toBe(200);
    expect(trashBody).not.toContain(trashEntryId);
  });

  test('a trash restore of a page whose folder is now a link out of the brain is refused before the restore, writes nothing through the link and keeps the trash entry', async () => {
    const deleted = await deletePageRequest(server, 'real/inner.md');
    const deletedBody = await deleted.text();
    expect(deleted.status, deletedBody).toBe(200);
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    await pollUntil(
      () =>
        lstatSync(join(contentDir, 'real', 'inner.md'), { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move real/inner.md into the trash',
    );
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-symlink-outside-')));
    try {
      rmSync(join(contentDir, 'linked'));
      rmSync(join(contentDir, 'real'), { recursive: true });
      symlinkSync(outside, join(contentDir, 'real'));

      const restored = await post(
        new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
          .pathname,
        {},
      );
      const restoredBody = await restored.text();

      expect(restored.status, restoredBody).toBe(400);
      expect(restoredBody).toContain(
        linkRefusal('real', 'Move or remove the link to restore it here.'),
      );
      expect(readdirSync(outside)).toEqual([]);
      expect(await storedContent('real/inner.md')).toBeUndefined();
      const trash = await fetch(brainApiUrl(server.port, 'trash'), {
        headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
      });
      const trashBody = await trash.text();
      expect(trash.status, trashBody).toBe(200);
      expect(trashBody).toContain(trashEntryId);
    } finally {
      rmSync(join(contentDir, 'real'), { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a trash restore of an attachment whose folder above its own is now a link row lands in the folder the link points to', async () => {
    writeFileSync(join(contentDir, 'real', 'kept.md'), '# Kept\n', 'utf-8');
    mkdirSync(join(contentDir, 'real', 'deep'));
    writeFileSync(join(contentDir, 'real', 'deep', 'note.md'), '# Note\n', 'utf-8');
    writeFileSync(join(contentDir, 'real', 'deep', 'pic.png'), PNG);
    await pollUntil(
      async () =>
        (await storedContent('real/kept.md')) !== undefined &&
        (await storedContent('real/deep/note.md')) !== undefined,
      10_000,
      100,
      'real/kept.md and real/deep/note.md to be stored',
    );
    let deletedBody = '';
    await pollUntil(
      async () => {
        const deleted = fileActionResponse(
          await fileActionsAt(server).delete({ kind: 'asset', path: 'real/deep/pic.png' }),
        );
        deletedBody = await deleted.text();
        if (deleted.status === 404) return false;
        expect(deleted.status, deletedBody).toBe(200);
        return true;
      },
      10_000,
      100,
      'real/deep/pic.png to be catalogued and deleted',
    );
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    const picPath = join(contentDir, 'real', 'deep', 'pic.png');
    await pollUntil(
      () => lstatSync(picPath, { throwIfNoEntry: false }) === undefined,
      10_000,
      100,
      'the delete to move real/deep/pic.png into the trash',
    );
    rmSync(join(contentDir, 'linked'));
    rmSync(join(contentDir, 'real'), { recursive: true });
    mkdirSync(join(contentDir, 'elsewhere', 'deep'), { recursive: true });
    symlinkSync('elsewhere', join(contentDir, 'real'));
    await linkRowAt('real');

    const restored = await post(
      new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
        .pathname,
      {},
    );
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(readFileSync(join(contentDir, 'elsewhere', 'deep', 'pic.png'))).toEqual(PNG);
    await pollUntil(
      async () =>
        (await readBrainListing(server.port, {})).items.some(
          (item) => item.path === 'elsewhere/deep/pic.png',
        ),
      10_000,
      100,
      'the restored attachment to be catalogued in the folder the link points to',
    );
    const paths = (await readBrainListing(server.port, {})).items.map(
      (item) => item.path ?? item.docName,
    );
    expect(paths.filter((path) => path?.startsWith('real/'))).toEqual([]);
    expect(lstatSync(join(contentDir, 'real')).isSymbolicLink()).toBe(true);
  });

  test('a trash restore of an attachment whose folder above its own is now a link out of the brain is refused before the restore and keeps the trash entry', async () => {
    mkdirSync(join(contentDir, 'real', 'deep'));
    writeFileSync(join(contentDir, 'real', 'deep', 'note.md'), '# Note\n', 'utf-8');
    writeFileSync(join(contentDir, 'real', 'deep', 'pic.png'), PNG);
    await pollUntil(
      async () => (await storedContent('real/deep/note.md')) !== undefined,
      10_000,
      100,
      'real/deep/note.md to be stored',
    );
    let deletedBody = '';
    await pollUntil(
      async () => {
        const deleted = fileActionResponse(
          await fileActionsAt(server).delete({ kind: 'asset', path: 'real/deep/pic.png' }),
        );
        deletedBody = await deleted.text();
        if (deleted.status === 404) return false;
        expect(deleted.status, deletedBody).toBe(200);
        return true;
      },
      10_000,
      100,
      'real/deep/pic.png to be catalogued and deleted',
    );
    const trashEntryId = (JSON.parse(deletedBody) as { trashEntry: { id: string } }).trashEntry.id;
    await pollUntil(
      () =>
        lstatSync(join(contentDir, 'real', 'deep', 'pic.png'), { throwIfNoEntry: false }) ===
        undefined,
      10_000,
      100,
      'the delete to move real/deep/pic.png into the trash',
    );
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-symlink-outside-')));
    try {
      mkdirSync(join(outside, 'deep'));
      rmSync(join(contentDir, 'linked'));
      rmSync(join(contentDir, 'real'), { recursive: true });
      symlinkSync(outside, join(contentDir, 'real'));

      const restored = await post(
        new URL(brainApiUrl(server.port, `trash/${encodeURIComponent(trashEntryId)}/restore`))
          .pathname,
        {},
      );
      const restoredBody = await restored.text();

      expect(restored.status, restoredBody).toBe(400);
      expect(restoredBody).toContain(
        linkRefusal('real', 'Move or remove the link to restore it here.'),
      );
      expect(readdirSync(join(outside, 'deep'))).toEqual([]);
      const trash = await fetch(brainApiUrl(server.port, 'trash'), {
        headers: { [CONNECTION_TYPE_HEADER]: 'cli' },
      });
      const trashBody = await trash.text();
      expect(trash.status, trashBody).toBe(200);
      expect(trashBody).toContain(trashEntryId);
    } finally {
      rmSync(join(contentDir, 'real'), { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a create of a name with no extension makes a page beside a link of that name, and under a symlinked folder lands in the real folder', async () => {
    symlinkSync('target.md', join(contentDir, 'shot'));
    const created = await createPageRequest(server, { path: 'shot', content: '' });
    expect(created.status, await created.clone().text()).toBe(201);
    expect(lstatSync(join(contentDir, 'shot')).isSymbolicLink()).toBe(true);
    expect(await storedContent('shot.md')).toBe('');
    const underLink = await createPageRequest(server, { path: 'linked/shot', content: '' });
    expect(underLink.status, await underLink.clone().text()).toBe(201);
    expect(await underLink.json()).toMatchObject({ document: { path: 'real/shot.md' } });
    await expectTheLinksKept();
  });

  test('an upload into a symlinked folder lands in the real folder on the /v1 upload family and the MCP upload tool', async () => {
    const uploaded = await uploadOverV1(`http://127.0.0.1:${server.port}`, PNG, {
      name: 'upload.png',
      parentDocumentPath: 'linked/inner.md',
    });
    expect(uploaded.kind).toBe('completed');
    await withMcp('/brain-mcp', async (client) => {
      const sent = await client.callTool({
        name: 'upload',
        arguments: {
          name: 'sent.png',
          content: PNG.toString('base64'),
          size: PNG.byteLength,
          sha256: createHash('sha256').update(PNG).digest('hex'),
          folder: 'linked',
        },
      });
      expect(sent.isError, toolText(sent)).not.toBe(true);
    });
    expect(readFileSync(join(contentDir, 'real', 'inner.assets', 'upload.png'))).toEqual(PNG);
    expect(readFileSync(join(contentDir, 'real', 'sent.png'))).toEqual(PNG);
    await pollUntil(
      async () => {
        const paths = (await readBrainListing(server.port, {})).items.map(
          (item) => item.path ?? item.docName,
        );
        return paths.includes('real/inner.assets/upload.png') && paths.includes('real/sent.png');
      },
      10_000,
      100,
      'both uploads to be catalogued at their real paths',
    );
    await expectTheLinksKept();
  });

  test('an attachment duplicate passes over a copy name that is a link, and an attachment move into a symlinked folder lands in the real folder', async () => {
    symlinkSync('target.md', join(contentDir, 'pic copy.png'));
    const duplicated = await fileActionsAt(server).duplicate({ kind: 'asset', path: 'pic.png' });
    expect(duplicated).toMatchObject({ status: 201, body: { path: 'pic copy 2.png' } });
    expect(lstatSync(join(contentDir, 'pic copy.png')).isSymbolicLink()).toBe(true);
    await expectNothingCreated();
    const moved = await post('/api/rename-path', {
      kind: 'asset',
      fromPath: 'pic.png',
      toPath: 'linked/pic.png',
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await moved.json()).toMatchObject({
      renamedAssets: [{ fromPath: 'pic.png', toPath: 'real/pic.png' }],
    });
    await pollUntil(
      () => lstatSync(join(contentDir, 'real', 'pic.png'), { throwIfNoEntry: false }) !== undefined,
      10_000,
      100,
      'real/pic.png to land',
    );
    await expectTheLinksKept();
  });

  test('a project MCP exec write or copy under a symlinked folder lands in the real folder, and a write or move onto a symlinked file meets the rules of the file it links to', async () => {
    expect(
      (await execRefusal("printf '# Via exec\\n' > alias.md")) as { code?: string },
    ).toMatchObject({ code: 'overwrite-unread' });
    expect((await execRefusal('mv other.md alias.md')) as { code?: string }).toMatchObject({
      code: 'name-collision',
    });
    expect(await execRefusal("printf '# Via exec\\n' > linked/new.md")).toBeUndefined();
    expect(await execRefusal('cp pic.png linked/')).toBeUndefined();
    expect(await execRefusal("printf 'a,b\\n' > linked/data.csv")).toBeUndefined();
    expect(readdirSync(join(contentDir, 'real')).sort()).toEqual([
      'data.csv',
      'inner.md',
      'new.md',
      'pic.png',
    ]);
    expect(readFileSync(join(contentDir, 'real', 'pic.png'))).toEqual(PNG);
    await expectTheLinksKept();
    expect(await storedContent('other.md')).toBe('# Other\n');
  });

  test('a first edit over the collaboration socket to a symlinked name is sent to the page it links to, one under a symlinked folder is sent to the real folder, and later target edits still reach the file', async () => {
    expect(await expectAuthRejection(server.port, 'alias.md')).toEqual({
      kind: 'rename-redirect',
      payload: 'target.md',
    });
    expect(await expectAuthRejection(server.port, 'linked/new.md')).toEqual({
      kind: 'rename-redirect',
      payload: 'real/new.md',
    });
    expect(await storedContent('alias.md')).toBeUndefined();
    await agentWriteMd(server, '# After the socket refusal\n', {
      docName: 'target.md',
      position: 'replace',
    });
    await targetFileReaches(
      join(contentDir, 'target.md'),
      'After the socket refusal',
      'the target edit to reach target.md',
    );
    expect(lstatSync(join(contentDir, 'alias.md')).isSymbolicLink()).toBe(true);
    expect(await storedContent('alias.md')).toBeUndefined();
  });
});

describe('a link in the folder that points outside it', () => {
  let outside: string;

  beforeEach(() => {
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-symlink-outside-')));
    symlinkSync(outside, join(contentDir, 'escape'));
  });

  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  test('is never a link row, and a write, rename or folder create through it is refused as a link and writes nothing outside the folder', async () => {
    await recheckLocalFiles(server);
    expect(
      (await readBrainListing(server.port, {})).items.filter((item) => item.kind === 'symlink'),
    ).toEqual(expect.not.arrayContaining([expect.objectContaining({ path: 'escape' })]));
    await expectV1Refusal(
      await agentWriteMdRequest(server, {
        markdown: '# Out\n',
        docName: 'escape/new.md',
        position: 'replace',
      }),
      linkRefusal('escape', CHOOSE_ANOTHER_PATH),
    );
    await expectApiRefusal(
      await post('/api/rename-path', {
        kind: 'file',
        fromPath: 'other.md',
        toPath: 'escape/other.md',
      }),
      linkRefusal('escape', CHOOSE_ANOTHER_PATH),
    );
    await expectV1Refusal(
      fileActionResponse(await fileActionsAt(server).createFolder({ path: 'escape/sub' })),
      linkRefusal('escape', CHOOSE_ANOTHER_PATH),
    );
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(contentDir, 'escape')).isSymbolicLink()).toBe(true);
    expect(await storedContent('other.md')).toBe('# Other\n');
  });
});

describe('a stored folder whose path becomes a link on the folder host', () => {
  async function createFolder(path: string): Promise<void> {
    const created = await fileActionsAt(server).createFolder({ path });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(lstatSync(join(contentDir, path)).isDirectory()).toBe(true);
  }

  async function otherPageEditReachesDisk(): Promise<void> {
    await agentWriteMd(server, '# Other edited\n', { docName: 'other.md', position: 'replace' });
    await targetFileReaches(
      join(contentDir, 'other.md'),
      'Other edited',
      'the edit to other.md to reach disk',
    );
  }

  test('an empty folder replaced by a link is left alone and later file sync passes still finish', async () => {
    await createFolder('empty');
    rmSync(join(contentDir, 'empty'), { recursive: true });
    mkdirSync(join(contentDir, 'elsewhere'));
    symlinkSync('elsewhere', join(contentDir, 'empty'));

    await recheckLocalFiles(server);
    await recheckLocalFiles(server);
    await otherPageEditReachesDisk();
    expect(lstatSync(join(contentDir, 'empty')).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(contentDir, 'elsewhere'))).toEqual([]);
  });

  test('an empty folder whose parent folder is replaced by a link is left alone and later file sync passes still finish', async () => {
    await createFolder('real/sub');
    rmSync(join(contentDir, 'linked'));
    rmSync(join(contentDir, 'real'), { recursive: true });
    mkdirSync(join(contentDir, 'elsewhere', 'sub'), { recursive: true });
    writeFileSync(join(contentDir, 'elsewhere', 'inner.md'), '# Inner\n', 'utf-8');
    symlinkSync('elsewhere', join(contentDir, 'real'));

    await recheckLocalFiles(server);
    await recheckLocalFiles(server);
    await otherPageEditReachesDisk();
    expect(lstatSync(join(contentDir, 'real')).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(contentDir, 'elsewhere')).sort()).toEqual(['inner.md', 'sub']);
    expect(readdirSync(join(contentDir, 'elsewhere', 'sub'))).toEqual([]);
  });
});
