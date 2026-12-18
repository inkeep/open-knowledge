import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  brainUploadsUrl,
  CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS,
  CLOUD_UPLOAD_OPEN_PER_MEMBER,
  createUploadClient,
  sha256Hex,
  UPLOAD_PROBLEM_TITLES,
} from '@inkeep/openknowledge-core/uploads';
import { uploadOverV1, type V1Upload } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const OTHER_PNG = Buffer.concat([PNG, Buffer.from([7])]);
const FLIPPED_PNG = Buffer.from(PNG).reverse();

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

const fullDisk = vi.hoisted(() => ({ under: undefined as string | undefined }));
const unreadable = vi.hoisted(() => ({ opensUnder: undefined as string | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const createWriteStream = (...args: Parameters<typeof actual.createWriteStream>) => {
    const stream = actual.createWriteStream(...args);
    const under = fullDisk.under;
    if (under !== undefined && String(args[0]).startsWith(under)) {
      const full = () => Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' });
      stream._write = (_chunk, _encoding, callback) => callback(full());
      stream._writev = (_chunks, callback) => callback(full());
    }
    return stream;
  };
  const openSync = (...args: Parameters<typeof actual.openSync>) => {
    if (unreadable.opensUnder !== undefined && String(args[0]).startsWith(unreadable.opensUnder)) {
      unreadable.opensUnder = undefined;
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
    }
    return actual.openSync(...args);
  };
  return {
    ...actual,
    default: { ...actual, createWriteStream, openSync },
    createWriteStream,
    openSync,
  };
});

function fillDiskUnder(path: string) {
  fullDisk.under = path;
  onTestFinished(() => {
    fullDisk.under = undefined;
  });
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(config = 'content:\n  attachmentFolderPath: media\n') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-uploads-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), config);
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  await mkdir(join(folder, 'skills', 'drawing'), { recursive: true });
  await writeFile(join(folder, 'skills', 'drawing', 'SKILL.md'), '---\nname: drawing\n---\n');
  await mkdir(join(folder, 'loose'));
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return { root, folder, host };
}

function uploadsClient(host: LocalFolderHost) {
  return createUploadClient({
    connection: { connectionType: 'cli' },
    fetch: (url, init) => fetch(url, init),
    uploadsUrl: () => brainUploadsUrl(host.url, 'local'),
  });
}

function stagingDirOf(host: LocalFolderHost) {
  return join(host.localBrain.project.stateDirectory, 'local', 'tmp');
}

async function stagedFiles(host: LocalFolderHost) {
  return (await readdir(stagingDirOf(host)).catch(() => [])).filter((name) =>
    name.startsWith('upload-'),
  );
}

async function startedUpload(host: LocalFolderHost, name: string, bytes: Buffer = PNG) {
  const created = await uploadsClient(host).create({
    target: { kind: 'new', name },
    size: bytes.byteLength,
    contentType: '',
  });
  if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');
  return created.value.id;
}

function refusal(outcome: V1Upload) {
  if (outcome.kind !== 'refused' || outcome.failure.kind !== 'problem')
    throw new Error(`Expected a problem refusal, got ${JSON.stringify(outcome)}`);
  return {
    phase: outcome.phase,
    status: outcome.failure.status,
    type: outcome.failure.problem.type,
    ...('field' in outcome.failure.problem ? { field: outcome.failure.problem.field } : {}),
    ...('nameReason' in outcome.failure.problem
      ? { nameReason: outcome.failure.problem.nameReason }
      : {}),
    ...('clashesWith' in outcome.failure.problem
      ? { clashesWith: outcome.failure.problem.clashesWith }
      : {}),
  };
}

function completedAssetResult(outcome: V1Upload) {
  const result = outcome.kind === 'completed' ? outcome.completed.result : undefined;
  if (result?.kind !== 'asset' || result.asset === null)
    throw new Error(`Expected a stored asset, got ${JSON.stringify(outcome)}`);
  return { ...result, asset: result.asset };
}

test('a new file uploads into the attachment folder, and the same bytes again answer existing_asset', async () => {
  const { folder, host } = await bootFolder();

  const first = await uploadOverV1(host.url, PNG, {
    name: 'pasted.png',
    parentDocumentPath: 'welcome.md',
  });
  const stored = completedAssetResult(first);
  expect(stored).toMatchObject({ asset: { path: 'media/pasted.png' }, deduped: false });
  expect(stored.storedEtag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
  expect(stored.asset.etag).toBe(stored.storedEtag);
  expect(await readFile(join(folder, 'media', 'pasted.png'))).toEqual(PNG);

  const lookedUp = await fetch(
    `${host.url}/v1/brains/local/assets/lookup?path=${encodeURIComponent('media/pasted.png')}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(lookedUp.status).toBe(200);
  expect(await lookedUp.json()).toMatchObject({ id: stored.asset.id, path: 'media/pasted.png' });
  for (const read of [
    `lookup?path=${encodeURIComponent('media/pasted.png')}&includeDownloadLink=true`,
    `${stored.asset.id}?includeDownloadLink=true`,
  ]) {
    const linked = await fetch(`${host.url}/v1/brains/local/assets/${read}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ link: null, expiresAt: null });
  }

  const again = await uploadOverV1(host.url, PNG, {
    name: 'pasted.png',
    parentDocumentPath: 'welcome.md',
  });
  expect(again).toMatchObject({
    kind: 'deduped',
    deduped: { kind: 'existing_asset', asset: { id: stored.asset.id, path: 'media/pasted.png' } },
  });
});

test('a create answers 201 when it reserves an upload and 200 when the file is already there', async () => {
  const { host } = await bootFolder();
  const create = async (name: string) =>
    fetch(brainUploadsUrl(host.url, 'local'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({
        target: { kind: 'new', name },
        size: PNG.byteLength,
        sha256: await sha256Hex(PNG),
      }),
    });
  completedAssetResult(await uploadOverV1(host.url, PNG, { name: 'stored.png' }));

  const reserved = await create('fresh.png');
  expect(reserved.status).toBe(201);
  expect(await reserved.json()).toMatchObject({ kind: 'upload', status: 'uploading' });
  const reused = await create('stored.png');
  expect(reused.status).toBe(200);
  expect(await reused.json()).toMatchObject({
    kind: 'existing_asset',
    asset: { path: 'media/stored.png' },
  });
});

test('an uploaded file can be moved and deleted by its ID, and its upload answers where it is now', async () => {
  const { folder, host } = await bootFolder();
  const client = uploadsClient(host);
  const outcome = await uploadOverV1(host.url, PNG, { name: 'kept.png' });
  const { asset: kept } = completedAssetResult(outcome);
  const uploadId = outcome.kind === 'completed' ? outcome.completed.id : '';
  const asset = `${host.url}/v1/brains/local/assets/${kept.id}`;

  const moved = await fetch(`${asset}/move`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'media/moved.png' }),
  });
  expect(moved.status).toBe(200);
  expect(await readFile(join(folder, 'media', 'moved.png'))).toEqual(PNG);
  expect(await client.get(uploadId)).toMatchObject({
    ok: true,
    value: { result: { kind: 'asset', asset: { id: kept.id, path: 'media/moved.png' } } },
  });

  const deleted = await fetch(asset, {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(deleted.status).toBe(200);
  expect(await readdir(join(folder, 'media'))).toEqual([]);
  expect(await client.get(uploadId)).toMatchObject({
    ok: true,
    value: { result: { kind: 'asset', asset: null, storedEtag: kept.etag } },
  });
});

test('a different file under a taken name gets the next free name, decided when the upload is created', async () => {
  const { folder, host } = await bootFolder();
  completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'shot.png', parentDocumentPath: 'welcome.md' }),
  );

  const client = createUploadClient({
    connection: { connectionType: 'cli' },
    fetch: (url, init) => fetch(url, init),
    uploadsUrl: () => brainUploadsUrl(host.url, 'local'),
  });
  const create = (name: string) =>
    client.create({
      target: { kind: 'new', name, parentDocumentPath: 'welcome.md' },
      size: OTHER_PNG.byteLength,
      contentType: '',
    });
  const [a, b] = await Promise.all([create('shot.png'), create('shot.png')]);
  if (!a.ok || !b.ok || a.value.kind !== 'upload' || b.value.kind !== 'upload')
    throw new Error('Both creates should start an upload');
  expect(new Set([a.value.path, b.value.path])).toEqual(
    new Set(['media/shot-1.png', 'media/shot-2.png']),
  );

  const sent = await client.putPart(a.value.id, 1, Uint8Array.from(OTHER_PNG), {
    sha256: await sha256Hex(OTHER_PNG),
  });
  expect(sent).toMatchObject({ ok: true, value: { partNumber: 1, size: OTHER_PNG.byteLength } });
  const done = await client.complete(a.value.id);
  expect(done).toMatchObject({
    ok: true,
    value: { status: 'complete', result: { asset: { path: a.value.path } } },
  });
  expect(await readFile(join(folder, a.value.path))).toEqual(OTHER_PNG);
});

test('a pasted file takes a pasted name', async () => {
  const { host } = await bootFolder();
  const pasted = completedAssetResult(
    await uploadOverV1(host.url, PNG, {
      target: { kind: 'new', name: 'image.png', parentDocumentPath: 'welcome.md', naming: 'paste' },
    }),
  );
  expect(pasted.asset.path).toMatch(/^media\/pasted-\d{8}-\d{6}\.png$/);
});

test('a pasted file with a name of its own reuses the stored file when its bytes match', async () => {
  const { host } = await bootFolder();
  const paste = () =>
    uploadOverV1(host.url, PNG, {
      target: { kind: 'new', name: 'chart.png', parentDocumentPath: 'welcome.md', naming: 'paste' },
    });
  expect(completedAssetResult(await paste()).asset.path).toBe('media/chart.png');
  expect(await paste()).toMatchObject({
    kind: 'deduped',
    deduped: { kind: 'existing_asset', asset: { path: 'media/chart.png' } },
  });
});

test('the same bytes under a name that differs only by letter case reuse the stored file', async () => {
  const { folder, host } = await bootFolder();
  completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'Plan.png', parentDocumentPath: 'welcome.md' }),
  );
  expect(
    await uploadOverV1(host.url, PNG, { name: 'plan.png', parentDocumentPath: 'welcome.md' }),
  ).toMatchObject({
    kind: 'deduped',
    deduped: { kind: 'existing_asset', asset: { path: 'media/Plan.png' } },
  });
  expect(await readdir(join(folder, 'media'))).toEqual(['Plan.png']);
});

test('the same page uploaded twice answers the page already stored', async () => {
  const { folder, host } = await bootFolder();
  const page = Buffer.from('# Notes\n');
  const stored = await uploadOverV1(host.url, page, {
    target: { kind: 'new', name: 'notes.md', folder: '' },
  });
  if (stored.kind !== 'completed' || stored.completed.result.kind !== 'document')
    throw new Error(`Expected a stored page, got ${JSON.stringify(stored)}`);
  const { document } = stored.completed.result;
  expect(document).toMatchObject({ kind: 'document', path: 'notes.md' });
  expect(
    await uploadOverV1(host.url, page, { target: { kind: 'new', name: 'notes.md', folder: '' } }),
  ).toMatchObject({
    kind: 'existing-document',
    existing: { document: { id: document?.id, path: 'notes.md' } },
  });
  expect((await readdir(folder)).filter((name) => name.startsWith('notes'))).toEqual(['notes.md']);
});

test('a Markdown file that is not UTF-8 is stored as a file, not a page', async () => {
  const { host } = await bootFolder();
  const latin1 = Buffer.from('# Caf\xe9\n', 'latin1');
  const stored = completedAssetResult(
    await uploadOverV1(host.url, latin1, {
      target: { kind: 'new', name: 'latin1.md', folder: '' },
    }),
  );
  expect(stored.asset.path).toBe('latin1.md');
});

test('a destination inside a reserved folder is refused at create', async () => {
  const { host } = await bootFolder();
  expect(
    refusal(
      await uploadOverV1(host.url, PNG, {
        target: { kind: 'new', name: 'config', folder: '.git' },
      }),
    ),
  ).toEqual({
    phase: 'create',
    status: 409,
    type: 'urn:openknowledge:error:asset-name-refused',
    nameReason: 'reserved_path',
  });
});

test('a name ending in a space is refused at create as trailing_space', async () => {
  const { folder, host } = await bootFolder();

  expect(
    refusal(await uploadOverV1(host.url, PNG, { target: { kind: 'new', name: 'logo.png ' } })),
  ).toEqual({
    phase: 'create',
    status: 409,
    type: 'urn:openknowledge:error:asset-name-refused',
    nameReason: 'trailing_space',
  });
  expect(await readdir(folder)).not.toContain('media');
});

test('a name an open upload holds is refused for exact naming and for a skill file', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const create = (target: Parameters<typeof client.create>[0]['target']) =>
    client.create({ target, size: PNG.byteLength, contentType: '' });
  const exact = { kind: 'new', name: 'logo.png', folder: 'media', naming: 'exact' } as const;
  const companion = { kind: 'skill_file', name: 'icon.svg', folder: 'skills/drawing' } as const;

  const exactPair = await Promise.all([create(exact), create(exact)]);
  expect(exactPair.filter((answer) => answer.ok)).toHaveLength(1);
  expect(exactPair.find((answer) => !answer.ok)).toMatchObject({
    status: 409,
    problem: { type: 'urn:openknowledge:error:asset-name-refused', nameReason: 'name_taken' },
  });
  expect(await create({ ...exact, name: 'LOGO.png' })).toMatchObject({
    ok: false,
    status: 409,
    problem: {
      type: 'urn:openknowledge:error:asset-name-refused',
      nameReason: 'case_clash',
      clashesWith: 'media/logo.png',
    },
  });

  expect(await create(companion)).toMatchObject({ ok: true });
  expect(await create(companion)).toMatchObject({
    ok: false,
    status: 409,
    problem: { type: 'urn:openknowledge:error:name-collision' },
  });
});

test('a file over the local upload limit is refused at create and nothing is written', async () => {
  const { folder, host } = await bootFolder();
  const large = Buffer.alloc(CLOUD_INTAKE_MAX_ASSET_BYTES + 1, 7);

  const refused = await uploadOverV1(host.url, large, { name: 'big.zip' });
  expect(refusal(refused)).toEqual({
    phase: 'create',
    status: 400,
    type: 'urn:openknowledge:error:file-too-large',
  });
  expect(await readdir(folder)).not.toContain('media');
});

test('exact naming refuses a taken name instead of picking another', async () => {
  const { host } = await bootFolder();
  completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'logo.png', parentDocumentPath: 'welcome.md' }),
  );

  const taken = await uploadOverV1(host.url, OTHER_PNG, {
    target: { kind: 'new', name: 'logo.png', parentDocumentPath: 'welcome.md', naming: 'exact' },
  });
  expect(refusal(taken)).toEqual({
    phase: 'create',
    status: 409,
    type: 'urn:openknowledge:error:asset-name-refused',
    nameReason: 'name_taken',
  });

  const variant = await uploadOverV1(host.url, OTHER_PNG, {
    target: { kind: 'new', name: 'LOGO.png', parentDocumentPath: 'welcome.md', naming: 'exact' },
  });
  expect(refusal(variant)).toEqual({
    phase: 'create',
    status: 409,
    type: 'urn:openknowledge:error:asset-name-refused',
    nameReason: 'case_clash',
    clashesWith: 'media/logo.png',
  });
});

test('a skill file saves at its exact path in a skill folder, and another file under that name is a collision', async () => {
  const { folder, host } = await bootFolder();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');

  const stored = completedAssetResult(
    await uploadOverV1(host.url, svg, {
      target: { kind: 'skill_file', name: 'icon.svg', folder: 'skills/drawing' },
    }),
  );
  expect(stored.asset.path).toBe('skills/drawing/icon.svg');
  expect(await readFile(join(folder, 'skills', 'drawing', 'icon.svg'))).toEqual(svg);
  expect(await readdir(join(folder, 'skills', 'drawing'))).not.toContain('icon.svg.md');

  const clash = await uploadOverV1(host.url, Buffer.from('<svg/>'), {
    target: { kind: 'skill_file', name: 'icon.svg', folder: 'skills/drawing' },
  });
  expect(refusal(clash)).toEqual({
    phase: 'create',
    status: 409,
    type: 'urn:openknowledge:error:name-collision',
  });

  const outside = await uploadOverV1(host.url, svg, {
    target: { kind: 'skill_file', name: 'icon.svg', folder: 'loose' },
  });
  expect(refusal(outside)).toEqual({
    phase: 'create',
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    field: 'target.folder',
  });
});

test('a replace target overwrites the file in place, and a stale ifMatch is refused', async () => {
  const { folder, host } = await bootFolder();
  const original = completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'chart.png', parentDocumentPath: 'welcome.md' }),
  );

  const replaced = completedAssetResult(
    await uploadOverV1(host.url, OTHER_PNG, {
      target: { kind: 'replace', assetId: original.asset.id, ifMatch: original.storedEtag },
    }),
  );
  expect(replaced).toMatchObject({ asset: { id: original.asset.id, path: 'media/chart.png' } });
  expect(replaced.storedEtag).not.toBe(original.storedEtag);
  expect(replaced.asset.etag).toBe(replaced.storedEtag);
  expect(await readFile(join(folder, 'media', 'chart.png'))).toEqual(OTHER_PNG);
  expect(await readdir(join(folder, 'media'))).toEqual(['chart.png']);

  const stale = await uploadOverV1(host.url, PNG, {
    target: { kind: 'replace', assetId: original.asset.id, ifMatch: original.storedEtag },
  });
  expect(refusal(stale)).toEqual({
    phase: 'create',
    status: 412,
    type: 'urn:openknowledge:error:asset-precondition-failed',
  });
  expect(await readFile(join(folder, 'media', 'chart.png'))).toEqual(OTHER_PNG);
});

test('a replace follows a file renamed between create and complete', async () => {
  const { folder, host } = await bootFolder();
  const client = uploadsClient(host);
  const original = completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'chart.png', parentDocumentPath: 'welcome.md' }),
  );
  const created = await client.create({
    target: { kind: 'replace', assetId: original.asset.id, ifMatch: original.storedEtag },
    size: OTHER_PNG.byteLength,
    contentType: '',
  });
  if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');
  expect(
    await client.putPart(created.value.id, 1, Uint8Array.from(OTHER_PNG), {
      sha256: await sha256Hex(OTHER_PNG),
    }),
  ).toMatchObject({ ok: true });
  const moved = await createPublicApiClient({
    validation: 'full',
    origin: host.url,
    connection: { connectionType: 'cli' },
  }).brains.assets.move({
    params: { brainId: 'local', assetId: original.asset.id },
    body: { path: 'media/renamed.png' },
  });
  expect(moved.asset).toMatchObject({ id: original.asset.id, path: 'media/renamed.png' });

  expect(await client.complete(created.value.id)).toMatchObject({
    ok: true,
    value: {
      path: 'media/renamed.png',
      name: 'renamed.png',
      result: { kind: 'asset', asset: { id: original.asset.id, path: 'media/renamed.png' } },
    },
  });
  expect(await readdir(join(folder, 'media'))).toEqual(['renamed.png']);
  expect(await readFile(join(folder, 'media', 'renamed.png'))).toEqual(OTHER_PNG);
});

test('a replace whose file is deleted before complete is discarded with its part', async () => {
  const { folder, host } = await bootFolder();
  const client = uploadsClient(host);
  const original = completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'chart.png', parentDocumentPath: 'welcome.md' }),
  );
  const created = await client.create({
    target: { kind: 'replace', assetId: original.asset.id, ifMatch: original.storedEtag },
    size: OTHER_PNG.byteLength,
    contentType: '',
  });
  if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');
  expect(
    await client.putPart(created.value.id, 1, Uint8Array.from(OTHER_PNG), {
      sha256: await sha256Hex(OTHER_PNG),
    }),
  ).toMatchObject({ ok: true });
  await rm(join(folder, 'media', 'chart.png'));

  expect(await client.complete(created.value.id)).toMatchObject({
    ok: false,
    status: 404,
    problem: { type: 'urn:openknowledge:error:asset-not-found' },
  });
  expect(await client.get(created.value.id)).toMatchObject({
    ok: false,
    status: 404,
    problem: { type: 'urn:openknowledge:error:upload-not-found' },
  });
  expect(await stagedFiles(host)).toEqual([]);
});

test('a create over the open upload cap answers 429 with Retry-After, or the agent uploads holding it', async () => {
  const { host } = await bootFolder();
  const create = (name: string, extra: { agentHold?: true } = {}) =>
    fetch(brainUploadsUrl(host.url, 'local'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({
        target: { kind: 'new', name },
        size: PNG.byteLength,
        contentType: '',
        ...extra,
      }),
    });
  const first = await startedUpload(host, 'open-0.png');
  for (let index = 1; index < CLOUD_UPLOAD_OPEN_PER_MEMBER; index += 1)
    await startedUpload(host, `open-${index}.png`);

  const refused = await create('one-more.png');
  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe(
    String(CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS),
  );
  expect(await refused.json()).toMatchObject({
    data: { type: 'urn:openknowledge:error:rate-limited', capScope: 'member' },
  });

  expect(await uploadsClient(host).delete(first)).toMatchObject({ ok: true });
  expect((await create('held.png', { agentHold: true })).ok).toBe(true);
  const held = await create('one-more.png');
  expect(held.status).toBe(429);
  expect(held.headers.get('retry-after')).toBeNull();
  expect(await held.json()).toMatchObject({
    data: { type: 'urn:openknowledge:error:rate-limited', capScope: 'member', agentHolds: 1 },
  });
});

test('targets and fields only Cloud takes are refused naming the field', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const invalid = (field: string) => ({
    ok: false,
    status: 400,
    problem: { type: 'urn:openknowledge:error:invalid-request', field },
  });

  const folderSync = await client.create({
    target: {
      kind: 'folder_sync',
      name: 'a.png',
      operation: {
        bindingId: generateResourceId('folderSyncBinding'),
        incarnationId: '00000000-0000-4000-8000-000000000001',
        batchId: generateResourceId('folderSyncBatch'),
        operationId: 'op-1',
      },
    },
    size: PNG.byteLength,
    contentType: '',
    sha256: await sha256Hex(PNG),
  });
  expect(folderSync).toMatchObject(invalid('target'));

  const asked = {
    target: { kind: 'new', name: 'asked.png' },
    size: PNG.byteLength,
    contentType: '',
  } as const;
  expect(
    await client.create(asked, { requestId: '00000000-0000-4000-8000-0000000000aa' }),
  ).toMatchObject(invalid('requestId'));
  expect(await client.create(asked, { partSha256: [await sha256Hex(PNG)] })).toMatchObject(
    invalid('descriptors'),
  );
  expect(await stagedFiles(host)).toEqual([]);

  const longKey = await fetch(brainUploadsUrl(host.url, 'local'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ ...asked, idempotencyKey: 'k'.repeat(201) }),
  });
  expect(longKey.status).toBe(400);
  expect(await longKey.json()).toMatchObject({
    data: { type: 'urn:openknowledge:error:invalid-request', field: 'idempotencyKey' },
  });

  const oversized = await fetch(brainUploadsUrl(host.url, 'local'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ ...asked, contentType: 'x'.repeat(16 * 1024) }),
  });
  expect(oversized.status).toBe(413);

  const elsewhere = await fetch(brainUploadsUrl(host.url, generateResourceId('brain')), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(asked),
  });
  expect(elsewhere.status).toBe(404);
  expect(await elsewhere.json()).toMatchObject({ data: { resource: 'brain' } });

  const missing = await client.get('00000000-0000-4000-8000-0000000000ff');
  expect(missing).toMatchObject({
    ok: false,
    status: 404,
    problem: { type: 'urn:openknowledge:error:upload-not-found' },
  });
});

test('ending or deleting an upload removes its parts, and a part for an ended upload is refused', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const sha256 = await sha256Hex(PNG);
  const ending = await startedUpload(host, 'later.png');
  const discarding = await startedUpload(host, 'dropped.png');
  for (const uploadId of [ending, discarding])
    expect(await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256 })).toMatchObject({
      ok: true,
    });
  expect(await stagedFiles(host)).toHaveLength(2);

  const ended = await client.end(ending);
  expect(ended).toMatchObject({ ok: true, value: { status: 'incomplete', reason: 'abandoned' } });
  expect(await stagedFiles(host)).toHaveLength(1);
  const late = await client.putPart(ending, 1, Uint8Array.from(PNG), { sha256 });
  expect(late).toMatchObject({
    ok: false,
    status: 404,
    problem: { type: 'urn:openknowledge:error:upload-not-found', reason: 'abandoned' },
  });

  const discarded = await client.delete(discarding);
  expect(discarded.ok).toBe(true);
  expect(await client.get(discarding)).toMatchObject({ ok: false, status: 404 });
  expect(await stagedFiles(host)).toEqual([]);
});

test('a part the disk has no room for answers 503 storage-error and a complete answers 507 storage-full', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const sha256 = await sha256Hex(PNG);
  const full = {
    ok: false,
    status: 507,
    problem: { type: 'urn:openknowledge:error:storage-full' },
  };

  const stored = await startedUpload(host, 'stored.png');
  expect(await client.putPart(stored, 1, Uint8Array.from(PNG), { sha256 })).toMatchObject({
    ok: true,
  });
  const large = Buffer.alloc(8 * 1024 * 1024, 7);
  const largeSha256 = await sha256Hex(large);
  const refusedParts = [
    { id: await startedUpload(host, 'refused.png'), bytes: PNG, sha256 },
    { id: await startedUpload(host, 'large.bin', large), bytes: large, sha256: largeSha256 },
  ];
  fillDiskUnder(stagingDirOf(host));

  for (const part of refusedParts)
    expect(
      await client.putPart(part.id, 1, Uint8Array.from(part.bytes), { sha256: part.sha256 }),
    ).toMatchObject({
      ok: false,
      status: 503,
      problem: { type: 'urn:openknowledge:error:storage-error' },
    });
  expect(await client.complete(stored)).toMatchObject(full);
});

test('a part answers 503 storage-error when the staging folder cannot be prepared', async () => {
  const { host } = await bootFolder();
  const uploadId = await startedUpload(host, 'blocked.png');
  await rm(stagingDirOf(host), { recursive: true, force: true });
  await writeFile(stagingDirOf(host), 'not a folder');

  expect(
    await uploadsClient(host).putPart(uploadId, 1, Uint8Array.from(PNG), {
      sha256: await sha256Hex(PNG),
    }),
  ).toMatchObject({
    ok: false,
    status: 503,
    problem: { type: 'urn:openknowledge:error:storage-error' },
  });
});

test('a complete that fails while storing keeps the part and leaves no other staged copy', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const uploadId = await startedUpload(host, 'retry.png');
  expect(
    await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256: await sha256Hex(PNG) }),
  ).toMatchObject({ ok: true });
  const staged = await stagedFiles(host);
  onTestFinished(() => {
    unreadable.opensUnder = undefined;
  });
  unreadable.opensUnder = stagingDirOf(host);

  expect(await client.complete(uploadId)).toMatchObject({ ok: false });
  expect(unreadable.opensUnder).toBeUndefined();
  expect(await stagedFiles(host)).toEqual(staged);
  expect(await client.complete(uploadId)).toMatchObject({ ok: true });
});

test('closing the host removes the parts of uploads still open', async () => {
  const { host } = await bootFolder();
  const uploadId = await startedUpload(host, 'open.png');
  expect(
    await uploadsClient(host).putPart(uploadId, 1, Uint8Array.from(PNG), {
      sha256: await sha256Hex(PNG),
    }),
  ).toMatchObject({ ok: true });
  expect(await stagedFiles(host)).toHaveLength(1);

  await host.close();
  expect(await stagedFiles(host)).toEqual([]);
});

test('a parent page outside the brain folder is refused before anything is reserved', async () => {
  const { root, host } = await bootFolder();
  const escaped = await uploadOverV1(host.url, PNG, {
    name: 'escape.png',
    parentDocumentPath: '../outside.md',
  });
  expect(refusal(escaped)).toEqual({
    phase: 'create',
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    field: 'target.parentDocumentPath',
  });
  expect(await readdir(root)).not.toContain('escape.png');
});

test('a page whose name would place its upload folder above it is refused before anything is reserved', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: "./{{filename}}"\n');
  const dotted = await uploadOverV1(host.url, PNG, {
    name: 'dotted.png',
    parentDocumentPath: 'notes/...md',
  });
  expect(refusal(dotted)).toEqual({
    phase: 'create',
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    field: 'target.parentDocumentPath',
  });
  expect(await readdir(folder)).not.toContain('dotted.png');
});

test('a page whose name ends in a dot takes an upload named by its full path', async () => {
  const { folder, host } = await bootFolder();
  await writeFile(join(folder, 'trail..md'), '# Trail\n');

  const stored = completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'trail.png', parentDocumentPath: 'trail..md' }),
  );
  expect(stored).toMatchObject({ asset: { path: 'media/trail.png' }, deduped: false });
  expect(await readFile(join(folder, 'media', 'trail.png'))).toEqual(PNG);
});

test('a parent named without its .md or .mdx extension is refused before anything is reserved', async () => {
  const { root, host } = await bootFolder();
  const named = await uploadOverV1(host.url, PNG, {
    name: 'named.png',
    parentDocumentPath: 'welcome',
  });
  expect(refusal(named)).toEqual({
    phase: 'create',
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    field: 'target.parentDocumentPath',
  });
  expect(await readdir(root)).not.toContain('named.png');
});

test('complete names the parts still missing, and bytes that differ from the declared digest end the upload', async () => {
  const { folder, host } = await bootFolder();
  const client = uploadsClient(host);
  const created = await client.create({
    target: { kind: 'new', name: 'swapped.png' },
    size: PNG.byteLength,
    contentType: '',
    sha256: await sha256Hex(FLIPPED_PNG),
  });
  if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');

  expect(await client.complete(created.value.id)).toMatchObject({
    ok: false,
    status: 409,
    problem: { type: 'urn:openknowledge:error:upload-state-conflict', missingParts: [1] },
  });
  expect(
    await client.putPart(created.value.id, 1, Uint8Array.from(PNG), {
      sha256: await sha256Hex(PNG),
    }),
  ).toMatchObject({ ok: true });
  expect(await client.complete(created.value.id)).toMatchObject({
    ok: false,
    status: 400,
    problem: { type: 'urn:openknowledge:error:content-mismatch' },
  });
  expect(await client.get(created.value.id)).toMatchObject({ ok: false, status: 404 });
  expect(await readdir(folder)).not.toContain('media');
});

test('a complete sent again answers the same stored file and stores one copy', async () => {
  const { folder, host } = await bootFolder();
  const client = uploadsClient(host);
  const uploadId = await startedUpload(host, 'again.png');
  expect(
    await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256: await sha256Hex(PNG) }),
  ).toMatchObject({ ok: true });

  const first = await client.complete(uploadId);
  const again = await client.complete(uploadId);

  expect(first).toMatchObject({
    ok: true,
    value: { status: 'complete', result: { kind: 'asset' } },
  });
  expect(again).toEqual(first);
  expect(
    (await readdir(folder, { recursive: true })).filter((path) => path.includes('again')),
  ).toHaveLength(1);
});

test('a part, end or delete for a completed upload is refused as complete', async () => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const sha256 = await sha256Hex(PNG);
  const uploadId = await startedUpload(host, 'landed.png');
  expect(await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256 })).toMatchObject({
    ok: true,
  });
  expect(await client.complete(uploadId)).toMatchObject({ ok: true });

  const landed = {
    ok: false,
    status: 409,
    problem: { type: 'urn:openknowledge:error:upload-state-conflict', state: 'complete' },
  };
  expect(await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256 })).toMatchObject(landed);
  expect(await client.end(uploadId)).toMatchObject(landed);
  expect(await client.delete(uploadId)).toMatchObject(landed);
});

test('a create repeated with the same idempotency key while the first is running answers the same upload', async () => {
  const { host } = await bootFolder();
  await host.opening;
  const client = uploadsClient(host);
  const body = {
    target: { kind: 'new', name: 'keyed.png' },
    size: PNG.byteLength,
    contentType: '',
  } as const;
  const key = { idempotencyKey: '00000000-0000-4000-8000-0000000000bb' };

  const [first, second] = await Promise.all([client.create(body, key), client.create(body, key)]);
  if (!first.ok || !second.ok || first.value.kind !== 'upload')
    throw new Error('Both creates should answer the upload');
  expect(second.value).toMatchObject({ id: first.value.id, path: 'media/keyed.png' });

  expect(await client.create({ ...body, size: PNG.byteLength + 1 }, key)).toMatchObject({
    ok: false,
    status: 409,
    problem: { type: 'urn:openknowledge:error:idempotency-key-reused' },
  });
});

test('two replaces made from the same etag and completed together: one lands, the other is refused with its etag', async () => {
  const { folder, host } = await bootFolder();
  await host.opening;
  const client = uploadsClient(host);
  const original = completedAssetResult(
    await uploadOverV1(host.url, PNG, { name: 'chart.png', parentDocumentPath: 'welcome.md' }),
  );
  const replaceWith = async (bytes: Buffer<ArrayBuffer>) => {
    const created = await client.create({
      target: { kind: 'replace', assetId: original.asset.id, ifMatch: original.storedEtag },
      size: bytes.byteLength,
      contentType: '',
    });
    if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');
    expect(
      await client.putPart(created.value.id, 1, Uint8Array.from(bytes), {
        sha256: await sha256Hex(bytes),
      }),
    ).toMatchObject({ ok: true });
    return { uploadId: created.value.id, bytes };
  };
  const replaces = [await replaceWith(OTHER_PNG), await replaceWith(FLIPPED_PNG)];

  const answers = await Promise.all(replaces.map(({ uploadId }) => client.complete(uploadId)));
  const landed = answers.flatMap((answer, index) =>
    answer.ok && answer.value.result.kind === 'asset'
      ? [{ etag: answer.value.result.storedEtag, bytes: replaces[index]?.bytes }]
      : [],
  );
  expect(landed).toHaveLength(1);
  expect(answers.find((answer) => !answer.ok)).toMatchObject({
    status: 412,
    problem: { type: 'urn:openknowledge:error:asset-precondition-failed', etag: landed[0]?.etag },
  });
  expect(await readFile(join(folder, 'media', 'chart.png'))).toEqual(landed[0]?.bytes);
});

test('If-Match checks the local upload before completion, ending or deletion', async () => {
  const { host, folder } = await bootFolder();
  const client = uploadsClient(host);
  const id = await startedUpload(host, 'conditional-complete.png');
  const write = (uploadId: string, suffix: string, ifMatch: string) =>
    fetch(`${host.url}/v1/brains/local/uploads/${uploadId}${suffix}`, {
      method: suffix ? 'POST' : 'DELETE',
      headers: { 'if-match': ifMatch, 'openknowledge-connection-type': 'cli' },
    });
  expect((await write(id, '/complete', '"stale"')).status).toBe(409);
  expect(
    await client.putPart(id, 1, Uint8Array.from(PNG), { sha256: await sha256Hex(PNG) }),
  ).toMatchObject({ ok: true });
  const missing = generateResourceId('upload');
  for (const suffix of ['/complete', '/end', '']) {
    expect((await write(missing, suffix, '"stale"')).status).toBe(404);
    expect((await write(id, suffix, '"stale"')).status).toBe(412);
  }
  expect(await stagedFiles(host)).toHaveLength(1);
  expect((await write(id, '/complete', '*')).status).toBe(200);
  expect(await readFile(join(folder, 'media', 'conditional-complete.png'))).toEqual(PNG);
});

test('If-Match checks the received part and preserves it on failure', async () => {
  const { host, folder } = await bootFolder();
  const uploadId = await startedUpload(host, 'conditional.png');
  const put = async (bytes: Buffer<ArrayBuffer>, ifMatch: string) =>
    fetch(`${host.url}/v1/brains/local/uploads/${uploadId}/parts/1`, {
      method: 'PUT',
      headers: { 'openknowledge-sha256': await sha256Hex(bytes), 'if-match': ifMatch },
      body: Uint8Array.from(bytes),
    });
  expect((await put(OTHER_PNG, '*')).status).toBe(400);
  expect((await put(PNG, '*')).status).toBe(412);
  expect(await stagedFiles(host)).toEqual([]);
  const client = uploadsClient(host);
  expect(
    await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256: await sha256Hex(PNG) }),
  ).toMatchObject({ ok: true });
  expect((await put(PNG, '*')).status).toBe(200);
  const refused = await put(FLIPPED_PNG, `"sha256-${await sha256Hex(PNG)}"`);
  expect(refused.status).toBe(412);
  expect(await refused.json()).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { type: 'urn:openknowledge:error:asset-precondition-failed' },
  });
  expect(await client.complete(uploadId)).toMatchObject({ ok: true });
  expect(await readFile(join(folder, 'media', 'conditional.png'))).toEqual(PNG);
});

test('a part needs its length, a lowercase digest and a known connection type before its body is read', async () => {
  const { host } = await bootFolder();
  const uploadId = await startedUpload(host, 'headers.png');
  const sha256 = await sha256Hex(PNG);
  const put = (init: RequestInit) =>
    fetch(`${host.url}/v1/brains/local/uploads/${uploadId}/parts/1`, { method: 'PUT', ...init });
  const neverEnding = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(PNG.byteLength + 1));
    },
  });

  const unsized = await put({
    body: neverEnding,
    headers: { 'openknowledge-sha256': sha256 },
    duplex: 'half',
  } as RequestInit);
  expect(unsized.status).toBe(400);
  expect(unsized.headers.get('content-type')).toBe('application/json');
  expect(await unsized.json()).toMatchObject({
    code: 'BAD_REQUEST',
    data: { type: 'urn:openknowledge:error:invalid-request', field: 'content-length' },
  });
  for (const headers of [undefined, { 'openknowledge-sha256': sha256.toUpperCase() }]) {
    const undigested = await put({
      body: Uint8Array.from(PNG),
      ...(headers === undefined ? {} : { headers }),
    });
    expect(undigested.status).toBe(400);
    expect(await undigested.json()).toMatchObject({
      code: 'BAD_REQUEST',
      data: { type: 'urn:openknowledge:error:invalid-request', field: 'openknowledge-sha256' },
    });
  }
  const mistyped = await put({
    body: Uint8Array.from(PNG),
    headers: { 'openknowledge-sha256': sha256, 'openknowledge-connection-type': 'made_up' },
  });
  expect(mistyped.status).toBe(400);
  expect(await mistyped.json()).toMatchObject({
    code: 'BAD_REQUEST',
    data: {
      type: 'urn:openknowledge:error:invalid-request',
      field: 'openknowledge-connection-type',
    },
  });
  expect(await stagedFiles(host)).toEqual([]);

  const client = uploadsClient(host);
  expect(await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256 })).toMatchObject({
    ok: true,
  });
  expect(await client.complete(uploadId)).toMatchObject({ ok: true });
});

test('parts that cannot be joined on disk answer a storage refusal and the host keeps serving', async (context) => {
  const { host } = await bootFolder();
  const client = uploadsClient(host);
  const uploadId = await startedUpload(host, 'stuck.png');
  expect(
    await client.putPart(uploadId, 1, Uint8Array.from(PNG), { sha256: await sha256Hex(PNG) }),
  ).toMatchObject({ ok: true });

  const stagingDir = stagingDirOf(host);
  await chmod(stagingDir, 0o500);
  try {
    const probe = join(stagingDir, 'write-probe');
    const writable = await writeFile(probe, '').then(
      () => true,
      () => false,
    );
    if (writable) {
      await rm(probe);
      context.skip('this user can write to a read-only folder');
    }
    expect(await client.complete(uploadId)).toMatchObject({
      ok: false,
      status: 503,
      problem: { type: 'urn:openknowledge:error:storage-error' },
    });
  } finally {
    await chmod(stagingDir, 0o700);
  }
  expect(
    completedAssetResult(await uploadOverV1(host.url, PNG, { name: 'after.png' })).asset.path,
  ).toBe('media/after.png');
});

test('a part address that does not decode is answered and the host keeps serving', async () => {
  const { host } = await bootFolder();

  const unknownBrain = await fetch(`${host.url}/v1/brains/%ZZ/uploads/x/parts/1`, {
    method: 'PUT',
    body: Uint8Array.from(PNG),
  });
  expect(unknownBrain.status).toBe(404);
  const unknownUpload = await fetch(`${host.url}/v1/brains/local/uploads/%ZZ/parts/1`, {
    method: 'PUT',
    headers: { 'openknowledge-sha256': await sha256Hex(PNG) },
    body: Uint8Array.from(PNG),
  });
  expect(unknownUpload.status).toBe(404);
  expect(unknownUpload.headers.get('cache-control')).toBe('no-store');
  expect(unknownUpload.headers.get('retry-after')).toBeNull();
  expect(await unknownUpload.json()).toEqual({
    code: 'UPLOAD_NOT_FOUND',
    message: UPLOAD_PROBLEM_TITLES['urn:openknowledge:error:upload-not-found'],
  });
  expect(
    completedAssetResult(await uploadOverV1(host.url, PNG, { name: 'after.png' })).asset.path,
  ).toBe('media/after.png');
});

test('a part for a brain this server does not hold answers NOT_FOUND for the brain, not a missing upload', async () => {
  const { host } = await bootFolder();
  const uploadId = await startedUpload(host, 'elsewhere.png');
  const elsewhere = await fetch(
    `${host.url}/v1/brains/${generateResourceId('brain')}/uploads/${uploadId}/parts/1`,
    {
      method: 'PUT',
      headers: {
        'openknowledge-sha256': await sha256Hex(PNG),
        'openknowledge-connection-type': 'cli',
      },
      body: Uint8Array.from(PNG),
    },
  );
  expect(elsewhere.status).toBe(404);
  expect(await elsewhere.json()).toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'brain' },
  });
  expect(
    completedAssetResult(await uploadOverV1(host.url, PNG, { name: 'after.png' })).asset.path,
  ).toBe('media/after.png');
});

test('a part sent from a foreign origin is refused before it is read', async () => {
  const { folder, host } = await bootFolder();
  const client = createUploadClient({
    connection: { connectionType: 'cli' },
    fetch: (url, init) => fetch(url, init),
    uploadsUrl: () => brainUploadsUrl(host.url, 'local'),
  });
  const created = await client.create({
    target: { kind: 'new', name: 'foreign.png' },
    size: PNG.byteLength,
    contentType: '',
  });
  if (!created.ok || created.value.kind !== 'upload') throw new Error('The create should start');

  const response = await fetch(`${host.url}/v1/brains/local/uploads/${created.value.id}/parts/1`, {
    method: 'PUT',
    headers: { origin: 'https://evil.example' },
    body: Uint8Array.from(PNG),
  });
  expect(response.status).toBe(403);
  expect(await readdir(folder)).not.toContain('media');
});
