import { existsSync, readdirSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import {
  brainLocatorFileName,
  LINEAGE_DOC_ID_KEY,
  LOCAL_IMPORT_PROGRESS_FILE,
  parseLocalImportProgress,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  INSTANCE_SECRET_HEADER,
  LOCAL_SERVER_RETIRE_PATH,
} from '@inkeep/openknowledge-core/local-api';
import {
  type BrainOpenPhase,
  CC1_CHANNEL_BRAIN_OPEN,
  CC1_CHANNEL_SERVER_INFO,
  CC1BrainOpenPayloadSchema,
  CC1ServerInfoPayloadSchema,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { CLOUD_UPLOAD_LIMITS, sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { inventoryLocalBrainForCloud } from '@inkeep/openknowledge-local-brain';
import {
  BrainOpenRefusal,
  readRetireSecret,
  withServerAuthorityBrainDirs,
} from '@inkeep/openknowledge-server';
import {
  lockServesV1BrainFamilies,
  readServerLock,
} from '@inkeep/openknowledge-server/server-discovery';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import * as decoding from 'lib0/decoding';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { CloseStepObserver } from './close-steps.ts';
import {
  holdFirstOpenCheck,
  holdImportProgressRemoval,
  nextAdmission,
  replaceReadWait,
} from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { moveItemThroughV1 } from './versioned-file-actions.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const SKILL = '---\nname: notes-skill\ndescription: Notes.\n---\n# Notes\n';
const OPEN_FAILED = 'urn:openknowledge:error:brain-open-failed';
const API_UNAVAILABLE = 'urn:openknowledge:error:api-unavailable';
const DAMAGED_WELCOME =
  "OpenKnowledge's copy of a file doesn't match the file, so the brain did not open: welcome.md (stored copy). Your files on disk are unchanged.";

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const providers: HocuspocusProvider[] = [];
const heldChecks: { release(): void }[] = [];

afterEach(async () => {
  for (const check of heldChecks.splice(0)) check.release();
  for (const provider of providers.splice(0)) provider.destroy();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function hostInWindow({
  pages = [],
  files = {},
  diagnosticsRecord = DEFAULT_DIAGNOSTICS_RECORD,
  ...options
}: {
  readonly diagnosticsRecord?: boolean;
  readonly onCloseStep?: CloseStepObserver;
  readonly onRetireRequested?: () => void;
  readonly pages?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
} = {}) {
  const check = holdFirstOpenCheck();
  heldChecks.push(check);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-open-window-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(
    join(folder, '.openknowledge', 'config.yml'),
    'content:\n  attachmentFolderPath: media\n',
  );
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const page of pages) await writeFile(join(folder, `${page}.md`), `# ${page}\n`);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    ...options,
  });
  hosts.push(host);
  host.opening?.catch(() => undefined);
  await check.checking;
  return {
    folder,
    host,
    check,
    reached: () => nextAdmission(host.runtime.writeAdmission),
    async settledOpen() {
      await host.opening;
      expect(await host.settleProjection(10_000)).toBe(true);
    },
  };
}

async function onDisk(folder: string, path: string): Promise<string | undefined> {
  return readFile(join(folder, path), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

function v1Write(
  host: LocalFolderHost,
  path: string,
  content: string,
  options: { readonly signal?: AbortSignal; readonly position?: 'replace' | 'append' } = {},
) {
  return writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    { content, mode: options.position ?? 'replace' },
    {
      headers: { origin: host.url },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
}

function renamePath(host: LocalFolderHost, fromPath: string, toPath: string) {
  return moveItemThroughV1(host.url, { kind: 'file', fromPath, toPath });
}

async function uploadImage(host: LocalFolderHost, name: string) {
  return v1UploadAnswer(
    await uploadOverV1(host.url, PNG, { name, parentDocumentPath: 'welcome.md' }),
  );
}

function uploadSkill(host: LocalFolderHost) {
  return fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({
      source: 'upload:notes-skill',
      skill: 'notes-skill',
      files: [
        { path: 'SKILL.md', text: SKILL },
        { path: 'references/guide.md', text: '# Guide\n' },
      ],
    }),
  });
}

async function mcpCall(host: LocalFolderHost, name: string, args: Record<string, unknown>) {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    return (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: { type: string; text: string }[];
    };
  } finally {
    await client.close();
  }
}

async function mcpImage(host: LocalFolderHost, name: string) {
  return mcpCall(host, 'upload', {
    name,
    parentDocumentPath: 'welcome.md',
    content: PNG.toString('base64'),
    size: PNG.byteLength,
    sha256: await sha256Hex(Uint8Array.from(PNG)),
  });
}

async function expectOpenFailed(response: Response): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(503);
  expect(response.headers.get('retry-after'), body).toBeNull();
  expect(body).toContain(OPEN_FAILED);
}

async function damagedOpen(options: { readonly onRetireRequested?: () => void } = {}) {
  const window = await hostInWindow(options);
  await window.host.localBrain.project.db.query(
    "UPDATE base_content SET base_bytes = CAST('damaged' AS BLOB) WHERE doc_id = (SELECT doc_id FROM local_import_files WHERE rel_path = 'welcome.md')",
  );
  window.check.release();
  await expect(window.host.opening).rejects.toThrow(DAMAGED_WELCOME);
  expect(existsSync(join(window.host.lockDir, LOCAL_IMPORT_PROGRESS_FILE))).toBe(false);
  return window;
}

function reopen(folder: string) {
  const root = dirname(folder);
  return startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  }).then((host) => {
    hosts.push(host);
    host.opening?.catch(() => undefined);
    return host;
  });
}

async function failedOpen() {
  const window = await hostInWindow();
  window.check.fail('welcome.md');
  await expect(window.host.opening).rejects.toThrow();
  expect(existsSync(join(window.host.lockDir, LOCAL_IMPORT_PROGRESS_FILE))).toBe(false);
  return window;
}

test('a /v1 write sent while a first open checks its import waits, then lands once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const write = v1Write(host, 'held-page.md', '# Held\n');
  await held;
  expect(await onDisk(folder, 'held-page.md')).toBeUndefined();

  check.release();
  const response = await write;
  expect(response.status, await response.clone().text()).toBe(200);
  await settledOpen();
  expect(await onDisk(folder, 'held-page.md')).toBe('# Held\n');
});

test('a /v1 delete into the trash sent while a first open checks its import waits, then lands in the trash once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow({ pages: ['doomed'] });
  const v1 = (route: string) => `${host.url}/v1/brains/local/${route}`;
  const trashListing = async () => {
    const response = await fetch(v1('trash'), {
      headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body as { items: unknown[] };
  };
  const found = await fetch(v1('documents/lookup?path=doomed.md'), {
    headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
  });
  const { id } = (await found.json()) as { id: string };
  expect(found.status).toBe(200);
  const held = reached();
  const deletion = fetch(v1(`documents/${encodeURIComponent(id)}`), {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
  });
  await held;
  expect(await onDisk(folder, 'doomed.md')).toBe('# doomed\n');
  expect((await trashListing()).items).toEqual([]);

  check.release();
  const response = await deletion;
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({
    document: { id, path: 'doomed.md' },
    trashEntry: { id: expect.any(String), kind: 'document', path: 'doomed.md' },
  });
  await settledOpen();
  expect(await onDisk(folder, 'doomed.md')).toBeUndefined();
  expect((await trashListing()).items).toMatchObject([
    { id: body.trashEntry.id, kind: 'document', fileCount: 1 },
  ]);
});

test('a /v1 write held by a first open whose check fails is refused for good, and nothing is written', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  const held = reached();
  const write = v1Write(host, 'held-page.md', '# Held\n');
  await held;

  check.fail('welcome.md');
  const response = await write;
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBeNull();
  await expect(host.opening).rejects.toThrow();
  const later = await v1Write(host, 'later-page.md', '# Later\n');
  expect(later.status).toBe(503);
  expect(await onDisk(folder, 'held-page.md')).toBeUndefined();
  expect(await onDisk(folder, 'later-page.md')).toBeUndefined();
});

test('a legacy /api write sent during the window waits, then lands once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const rename = renamePath(host, 'welcome.md', 'hello.md');
  await held;
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\n');

  check.release();
  const response = await rename;
  expect(response.status, await response.clone().text()).toBe(200);
  await settledOpen();
  expect(await onDisk(folder, 'hello.md')).toBe('# Welcome\n');
  expect(await onDisk(folder, 'welcome.md')).toBeUndefined();
});

test('a legacy /api write after a failed check is refused for good, and nothing moves', async () => {
  const { folder, host } = await failedOpen();
  await expectOpenFailed(await renamePath(host, 'welcome.md', 'hello.md'));
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\n');
  expect(await onDisk(folder, 'hello.md')).toBeUndefined();
});

test('a versioned write held when the brain closes during the window is refused as shutting down, and nothing moves', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  const held = reached();
  const rename = renamePath(host, 'welcome.md', 'hello.md');
  await held;

  const closing = host.close();
  const response = await rename;
  const body = await response.text();
  expect(response.status, body).toBe(503);
  expect(JSON.parse(body)).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The server is shutting down.',
  });
  check.release();
  await closing;
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\n');
  expect(await onDisk(folder, 'hello.md')).toBeUndefined();
});

function apiPost(host: LocalFolderHost, path: string) {
  return fetch(`${host.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: '{}',
  });
}

async function expectAnsweredAsAfterTheOpen(host: LocalFolderHost) {
  const unknown = await apiPost(host, '/api/no-such-route');
  expect(unknown.status, await unknown.text()).toBe(404);
  const wrongMethod = await fetch(`${host.url}/api/create-page`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(wrongMethod.status, await wrongMethod.text()).toBe(404);
}

test('an unknown or retired /api request during the window answers at once, as it does after the open', async () => {
  const { host } = await hostInWindow();
  await expectAnsweredAsAfterTheOpen(host);
});

test('an unknown or wrong-method /api request after a failed check gets that same answer, not the failed-open refusal', async () => {
  const { host } = await failedOpen();
  await expectAnsweredAsAfterTheOpen(host);
});

test('an MCP exec that writes during the window runs its command, waits to save, then lands once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const exec = mcpCall(host, 'exec', { command: "printf '# Exec\\n' > exec.md" });
  await held;
  expect(await onDisk(folder, 'exec.md')).toBeUndefined();

  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  await settledOpen();
  expect(await onDisk(folder, 'exec.md')).toBe('# Exec\n');
});

test('an MCP exec that writes, held by a first open whose check fails, is refused for good, and nothing is written', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  const held = reached();
  const exec = mcpCall(host, 'exec', { command: "printf '# Exec\\n' > exec.md" });
  await held;

  check.fail('welcome.md');
  const result = await exec;
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-open-failed', retryable: false },
  });
  expect(await onDisk(folder, 'exec.md')).toBeUndefined();
});

test('an MCP exec that writes after a failed check is refused for good, and nothing is written', async () => {
  const { folder, host } = await failedOpen();
  const result = await mcpCall(host, 'exec', { command: "printf '# Exec\\n' > exec.md" });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain('brain-open-failed');
  expect(await onDisk(folder, 'exec.md')).toBeUndefined();
});

test('an MCP exec that only reads runs during the window without waiting', async () => {
  const { host } = await hostInWindow();
  const result = await mcpCall(host, 'exec', { command: 'cat welcome.md' });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(JSON.stringify(result)).toContain('# Welcome');
});

test('an image upload sent during the window waits, then is stored once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const upload = uploadImage(host, 'pasted.png');
  await held;
  expect(await readdir(folder)).not.toContain('media');

  check.release();
  expect(await upload).toMatchObject({ status: 200, path: 'media/pasted.png' });
  await settledOpen();
  expect(await readFile(join(folder, 'media', 'pasted.png'))).toEqual(PNG);
});

test('an image upload after a failed check is refused for good, and nothing is stored', async () => {
  const { folder, host } = await failedOpen();
  expect(await uploadImage(host, 'pasted.png')).toMatchObject({
    status: 503,
    problem: { title: 'The brain did not finish opening.' },
  });
  expect(await readdir(folder)).not.toContain('media');
});

test('an MCP image upload sent during the window waits, then is stored once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const upload = mcpImage(host, 'diagram.png');
  await held;
  expect(await readdir(folder)).not.toContain('media');

  check.release();
  const result = await upload;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ asset: { path: 'media/diagram.png' } });
  await settledOpen();
  expect(await readFile(join(folder, 'media', 'diagram.png'))).toEqual(PNG);
});

test('an MCP image upload after a failed check is refused for good, and nothing is stored', async () => {
  const { folder, host } = await failedOpen();
  const result = await mcpImage(host, 'diagram.png');
  expect(result.isError).toBe(true);
  expect(JSON.parse(result.content?.[0]?.text ?? '{}')).toMatchObject({
    error: { code: 'brain-open-failed', retryable: false },
  });
  expect(await readdir(folder)).not.toContain('media');
});

test('a skill upload sent during the window waits, then writes every file of the skill once the check passes', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const held = reached();
  const upload = uploadSkill(host);
  await held;

  check.release();
  const response = await upload;
  expect(response.status, await response.clone().text()).toBe(201);
  await settledOpen();
  const files = (await readdir(folder, { recursive: true }))
    .map((entry) => entry.split(sep).join('/'))
    .filter((entry) => entry.includes('notes-skill'));
  const skillMd = files.find((entry) => entry.endsWith('notes-skill/SKILL.md'));
  expect(await readFile(join(folder, skillMd ?? 'missing'), 'utf8')).toBe(SKILL);
  expect(files.some((entry) => entry.endsWith('notes-skill/references/guide.md'))).toBe(true);
});

test('a skill upload held by a first open whose check fails is refused for good, and writes no file of the skill', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  const held = reached();
  const upload = uploadSkill(host);
  await held;

  check.fail('welcome.md');
  await expectOpenFailed(await upload);
  const files = await readdir(folder, { recursive: true });
  expect(files.filter((entry) => entry.includes('notes-skill'))).toEqual([]);
});

test('a skill upload after a failed check is refused for good', async () => {
  const { folder, host } = await failedOpen();
  await expectOpenFailed(await uploadSkill(host));
  const files = await readdir(folder, { recursive: true });
  expect(files.filter((entry) => entry.includes('notes-skill'))).toEqual([]);
});

test('a client connected during the window reads the check with the page count as its total and done rising to it, then the open', async () => {
  const { host, check } = await hostInWindow({ pages: ['alpha', 'beta', 'gamma'] });
  const heard: BrainOpenPhase[] = [];
  providers.push(
    new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: SYSTEM_DOC_NAME,
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload) as { readonly ch?: unknown };
        if (message.ch === CC1_CHANNEL_SERVER_INFO) {
          const { projectOpen: brainOpen } = CC1ServerInfoPayloadSchema.parse(message);
          if (brainOpen !== undefined) heard.push(brainOpen);
        }
        if (message.ch === CC1_CHANNEL_BRAIN_OPEN)
          heard.push(CC1BrainOpenPayloadSchema.parse(message));
      },
    }),
  );
  await expect.poll(() => heard).toEqual([{ phase: 'checking', done: 0, total: 0 }]);

  check.release();
  await host.opening;
  await expect.poll(() => heard.at(-1)?.phase).toBe('open');
  const checks = heard.slice(1, -1);
  const done = checks.flatMap((phase) => (phase.phase === 'checking' ? [phase.done] : []));
  expect(checks.length).toBeGreaterThan(0);
  expect(done).toHaveLength(checks.length);
  for (const phase of checks) expect(phase).toMatchObject({ phase: 'checking', total: 4 });
  expect(done).toEqual(done.toSorted((a, b) => a - b));
  expect(done.at(-1)).toBe(4);
});

function connect(host: LocalFolderHost, name: string) {
  const document = new Y.Doc();
  const statuses: boolean[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name,
    document,
  });
  provider.on('message', ({ event }: { event: MessageEvent }) => {
    const decoder = decoding.createDecoder(new Uint8Array(event.data));
    decoding.readVarString(decoder);
    if (decoding.readVarUint(decoder) === MessageType.SyncStatus)
      statuses.push(decoding.readVarInt(decoder) === 1);
  });
  providers.push(provider);
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return {
    document,
    provider,
    synced,
    async expectRefused(edit: () => void) {
      const seen = statuses.length;
      edit();
      await expect.poll(() => statuses.slice(seen)).toContain(false);
    },
  };
}

async function postComment(host: LocalFolderHost) {
  const editor = connect(host, 'welcome.md');
  await editor.synced;
  const docId = editor.document.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY);
  expect(docId).toEqual(expect.any(String));
  return () =>
    fetch(`${host.url}/v1/brains/local/comments`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        origin: host.url,
      },
      body: JSON.stringify({
        documentId: docId,
        target: { kind: 'document' },
        visibility: 'shared',
        body: 'Remember this',
        idempotencyKey: crypto.randomUUID(),
      }),
    });
}

test('a comment posted during the window waits, then is saved once the check passes', async () => {
  const { host, reached, check } = await hostInWindow();
  const post = await postComment(host);
  const held = reached();
  const posted = post();
  await held;

  check.release();
  const response = await posted;
  expect(response.status, await response.clone().text()).toBe(201);
  expect(await response.json()).toMatchObject({ messages: [{ body: 'Remember this' }] });
});

test('a comment held by a first open whose check fails is refused for good', async () => {
  const { host, reached, check } = await hostInWindow();
  const post = await postComment(host);
  const held = reached();
  const posted = post();
  await held;

  check.fail('welcome.md');
  await expectOpenFailed(await posted);
});

test('a comment posted after a failed check is refused for good', async () => {
  const { host } = await failedOpen();
  const post = await postComment(host);
  await expectOpenFailed(await post());
});

function appendTyped(document: Y.Doc, text: string) {
  const source = document.getText('source');
  source.insert(source.length, text);
}

test('an editor edit sent during the window is refused and kept by the client, then saved when the client syncs again after the check', async () => {
  const { folder, host, check, settledOpen } = await hostInWindow();
  const editor = connect(host, 'welcome.md');
  await editor.synced;

  await editor.expectRefused(() => appendTyped(editor.document, '\nTyped in the window.\n'));
  expect(editor.provider.hasUnsyncedChanges).toBe(true);
  expect(editor.document.getText('source').toString()).toContain('Typed in the window.');

  check.release();
  await host.opening;
  editor.provider.forceSync();
  await expect.poll(() => editor.provider.hasUnsyncedChanges).toBe(false);
  await settledOpen();
  expect(await onDisk(folder, 'welcome.md')).toContain('Typed in the window.');
});

test('a brain settings read during the window answers at once, and a change sent then waits and lands once the check passes', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  const configPath = join('.openknowledge', 'config.yml');
  const before = await onDisk(folder, configPath);
  const read = await fetch(`${host.url}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    settings: { 'content.attachmentFolderPath': { value: 'media', source: 'chosen' } },
  });

  const held = reached();
  const change = fetch(`${host.url}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ set: { 'validation.links': 'off' } }),
  });
  await held;
  expect(await onDisk(folder, configPath)).toBe(before);

  check.release();
  const answer = await change;
  expect(answer.status, await answer.clone().text()).toBe(200);
  expect(await onDisk(folder, configPath)).toBe(`${before}validation:\n  links: off\n`);
});

test('an editor edit after a failed check is refused, and nothing reaches the page or the disk', async () => {
  const { folder, host } = await failedOpen();
  const editor = connect(host, 'welcome.md');
  await editor.synced;

  await editor.expectRefused(() => appendTyped(editor.document, '\nTyped after the failure.\n'));
  await editor.expectRefused(() => editor.provider.forceSync());
  expect(editor.provider.hasUnsyncedChanges).toBe(true);
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\n');
});

test('retrying the open answers during the window and after a failed check without waiting', async () => {
  const { host, check } = await hostInWindow();
  const retry = () =>
    fetch(`${host.url}/v1/local/brain-open/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    });
  const during = await retry();
  expect([during.status, await during.json()]).toEqual([200, { started: false }]);

  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();
  const after = await retry();
  expect(after.status).toBe(200);
});

test('writes held during the window from one MCP session and the /v1 API are saved in the order they were sent, and an exec never overwrites a change sent before it', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const firstHeld = reached();
    const execFirst = client.callTool({
      name: 'exec',
      arguments: { command: "printf '# One\\n' > order.md" },
    });
    await firstHeld;
    const secondHeld = reached();
    const v1Second = v1Write(host, 'order.md', '# Two\n');
    await secondHeld;
    const thirdHeld = reached();
    const v1Third = v1Write(host, 'reverse.md', '# Three\n');
    await thirdHeld;
    const fourthHeld = reached();
    const execFourth = client.callTool({
      name: 'exec',
      arguments: { command: "printf '# Four\\n' > reverse.md" },
    });
    await fourthHeld;

    check.release();
    const [first, second, third, fourth] = await Promise.all([
      execFirst,
      v1Second,
      v1Third,
      execFourth,
    ]);
    expect(first.isError, JSON.stringify(first)).not.toBe(true);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    expect(fourth.isError).toBe(true);
    expect(fourth.structuredContent).toMatchObject({
      wrote: [],
      error: { code: 'name-collision' },
    });
    await settledOpen();
    expect(await onDisk(folder, 'order.md')).toBe('# Two\n');
    expect(await onDisk(folder, 'reverse.md')).toBe('# Three\n');
  } finally {
    await client.close();
  }
});

test('a held write whose caller hangs up leaves the queue and is never applied', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const controller = new AbortController();
  const held = reached();
  const abandoned = v1Write(host, 'abandoned.md', '# Abandoned\n', { signal: controller.signal });
  await held;
  controller.abort();
  await expect(abandoned).rejects.toThrow();

  const keptHeld = reached();
  const kept = v1Write(host, 'kept.md', '# Kept\n');
  await keptHeld;
  check.release();
  expect((await kept).status).toBe(200);
  await settledOpen();
  expect(await onDisk(folder, 'kept.md')).toBe('# Kept\n');
  expect(await onDisk(folder, 'abandoned.md')).toBeUndefined();
});

test('a retire request during the window is accepted, and the close it leads to refuses held writes so none of them lands', async () => {
  let retired = Promise.withResolvers<void>();
  const window = await hostInWindow({ onRetireRequested: () => retired.resolve() });
  const { folder, host, reached, check } = window;
  const held = reached();
  const write = v1Write(host, 'held-page.md', '# Held\n');
  await held;

  const secret = await readRetireSecret(host.lockDir);
  const accepted = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', [INSTANCE_SECRET_HEADER]: secret ?? '' },
  });
  expect(accepted.status).toBe(200);
  await retired.promise;
  retired = Promise.withResolvers<void>();

  const closing = host.close();
  const refused = await write;
  expect(refused.status).toBe(503);
  check.release();
  await closing;
  expect(await onDisk(folder, 'held-page.md')).toBeUndefined();
});

test('after a check that found a damaged stored copy, stopping the server and opening the folder again copies every file again under the same brain id, drops the failed copy, and the brain opens', async () => {
  const retired = Promise.withResolvers<void>();
  const { folder, host } = await damagedOpen({ onRetireRequested: () => retired.resolve() });
  const failedBrain = host.localBrain.project.projectId;
  const failedGeneration = host.localBrain.project.generation;
  const brains = join(dirname(folder), 'state', 'brains');
  expect(await readdir(brains)).toContain(failedBrain);
  const aliasOf = async (brainId: string) =>
    JSON.parse(await readFile(join(brains, brainId, 'local.json'), 'utf8')).alias;
  expect(await aliasOf(failedBrain)).toBe('notes');

  const secret = await readRetireSecret(host.lockDir);
  const accepted = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', [INSTANCE_SECRET_HEADER]: secret ?? '' },
  });
  expect(accepted.status).toBe(200);
  await retired.promise;
  await host.close();

  const reopened = await reopen(folder);
  await reopened.opening;
  expect(reopened.localBrain.project.projectId).toBe(failedBrain);
  expect(reopened.localBrain.project.generation).not.toBe(failedGeneration);
  expect((await readdir(brains)).filter((name) => !name.startsWith('.'))).toEqual([failedBrain]);
  expect(await aliasOf(failedBrain)).toBe('notes');
  expect(reopened.localBrain.project.earlierBrainDatabases).toBeUndefined();
  const welcome = await contentRead(reopened, 'welcome.md');
  expect(await welcome.json()).toMatchObject({
    document: { path: 'welcome.md' },
    content: '# Welcome\n',
  });
  const write = await v1Write(reopened, 'after-reopen.md', '# After\n');
  expect(write.status, await write.clone().text()).toBe(200);
  expect(await reopened.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'after-reopen.md')).toBe('# After\n');
});

test('a reader that finds the server lock while a first open checks its import finds no brain locator yet, then reads the brain id from it once the check passes', async () => {
  const { folder, host, check } = await hostInWindow();
  const local = brainLockDir(folder);
  const lock = readServerLock(local);
  expect(lock !== null && lockServesV1BrainFamilies(lock), `the server lock in ${local}`).toBe(
    true,
  );
  const locatorPath = join(local, brainLocatorFileName());
  await expect(readFile(locatorPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

  check.release();
  await expect
    .poll(() => existsSync(locatorPath), {
      timeout: 30_000,
      message: `no brain locator appeared at ${locatorPath}`,
    })
    .toBe(true);
  const locator: { projectId: string } = JSON.parse(await readFile(locatorPath, 'utf8'));
  expect(locator.projectId).toBe(host.localBrain.project.projectId);
  await host.opening;
});

function cloudInventory(folder: string) {
  return inventoryLocalBrainForCloud({
    contentDir: folder,
    projectDir: folder,
    stateRoot: join(dirname(folder), 'state'),
    ownerLocalIds: [],
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  });
}

const HELD_BY_OPEN = {
  name: 'LocalBrainHeldByOpenError',
  code: 'local-brain-held-by-open',
};

test('a Cloud inventory while a first open checks its import is refused as held by that open, and reads the brain once the check passes', async () => {
  const { folder, host, check } = await hostInWindow();
  await expect(cloudInventory(folder)).rejects.toMatchObject(HELD_BY_OPEN);

  check.release();
  await host.opening;
  expect((await cloudInventory(folder)).localProjectId).toBe(host.localBrain.project.projectId);
});

test('a Cloud inventory after a first open failed its check is refused as held by that open, not as a folder that is no local brain', async () => {
  const { folder, host, check } = await hostInWindow();
  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();
  await expect(cloudInventory(folder)).rejects.toMatchObject(HELD_BY_OPEN);
});

const importProgressRecord = (host: LocalFolderHost) =>
  join(host.localBrain.project.stateDirectory, 'local', LOCAL_IMPORT_PROGRESS_FILE);

async function recordedImporter(host: LocalFolderHost): Promise<number | undefined> {
  const raw = await readFile(importProgressRecord(host), 'utf8').catch(() => undefined);
  return raw === undefined ? undefined : parseLocalImportProgress(raw)?.pid;
}

async function heldWithItsProgressRecord(options?: Parameters<typeof hostInWindow>[0]) {
  const window = await hostInWindow(options);
  await expect
    .poll(() => recordedImporter(window.host), {
      timeout: 10_000,
      message: 'the import progress record names this process while the check is held',
    })
    .toBe(process.pid);
  expect(existsSync(join(window.host.lockDir, LOCAL_IMPORT_PROGRESS_FILE))).toBe(false);
  return window;
}

test('a first open keeps its import progress record while it checks its import, and removes it once the check passes', async () => {
  const { host, check } = await heldWithItsProgressRecord();

  check.release();
  await host.opening;

  expect(existsSync(importProgressRecord(host))).toBe(false);
});

test('a first open whose check fails removes its import progress record once the failure is recorded', async () => {
  const { host, check } = await heldWithItsProgressRecord();

  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();

  expect(existsSync(importProgressRecord(host))).toBe(false);
});

test('a first open closed while it checks its import removes its import progress record', async () => {
  let observeStep: CloseStepObserver | undefined;
  const { host, check } = await heldWithItsProgressRecord({
    diagnosticsRecord: false,
    onCloseStep: (event) => observeStep?.(event),
  });
  const progressRecord = importProgressRecord(host);
  const progressFiles = () =>
    readdirSync(dirname(progressRecord)).filter((file) => file === LOCAL_IMPORT_PROGRESS_FILE);
  expect(progressFiles()).toEqual([LOCAL_IMPORT_PROGRESS_FILE]);
  const held = holdImportProgressRemoval(progressRecord, new Set(['local.import-progress.finish']));
  observeStep = held.onCloseStep;

  const closing = host.close().then(() => ({
    files: progressFiles(),
    removalCompleted: held.removal.completed,
  }));
  void closing.catch(() => undefined);
  await check.aborted;
  check.release();
  const progressAtClose = await closing;
  held.release();
  await expect(host.opening).rejects.toThrow(
    'The local project closed before its first import check finished',
  );

  expect(held.removal).toEqual({ entered: true, existedOnEntry: true, completed: true });
  expect(progressFiles()).toEqual([]);
  expect(progressAtClose).toEqual({ files: [], removalCompleted: true });
});

test('a first open keeps folder ownership through removal of its import progress record', async () => {
  let observeStep: CloseStepObserver | undefined;
  const { folder, host, check } = await heldWithItsProgressRecord({
    diagnosticsRecord: false,
    onCloseStep: (event) => observeStep?.(event),
  });
  const registry = join(dirname(folder), 'authority', 'registry.sqlite');
  const ownersAtRemoval: Array<ReadonlySet<string> | null> = [];
  const held = holdImportProgressRemoval(
    importProgressRecord(host),
    new Set(['local.import-progress.finish', 'local.authority.release']),
    () => withServerAuthorityBrainDirs((dirs) => ownersAtRemoval.push(dirs), registry),
  );
  observeStep = held.onCloseStep;

  withServerAuthorityBrainDirs((dirs) => expect(dirs).toEqual(new Set([folder])), registry);
  const closing = host.close();
  await check.aborted;
  check.release();
  await closing;
  await expect(host.opening).rejects.toThrow(
    'The local project closed before its first import check finished',
  );
  withServerAuthorityBrainDirs((dirs) => expect(dirs).toEqual(new Set()), registry);
  expect(held.removal).toEqual({ entered: true, existedOnEntry: true, completed: true });
  expect(ownersAtRemoval).toEqual([new Set([folder])]);
});

test('a first open closed while it checks its import, without failing, keeps that import, and the next open checks it again', async () => {
  const { folder, host, check } = await hostInWindow();
  const brain = host.localBrain.project.projectId;
  const closing = host.close();
  await check.aborted;
  check.release();
  await closing;
  await expect(host.opening).rejects.toThrow(
    'The local project closed before its first import check finished',
  );

  const reopened = await reopen(folder);
  expect(reopened.opening).toBeDefined();
  await reopened.opening;
  expect(reopened.localBrain.project.projectId).toBe(brain);
});

test('after a check that found a damaged stored copy, a file changed on disk before the folder is opened again is copied again, and the brain opens', async () => {
  const { folder, host } = await damagedOpen();
  await host.close();
  await writeFile(join(folder, 'welcome.md'), '# Welcome back\n');

  const reopened = await reopen(folder);
  await reopened.opening;
  const write = await v1Write(reopened, 'after-reopen.md', '# After\n');
  expect(write.status, await write.clone().text()).toBe(200);
  expect(await reopened.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'after-reopen.md')).toBe('# After\n');
});

test('an exec sent during the window that edits a page a write sent before it changed merges into that change and says so', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  const appendHeld = reached();
  const append = v1Write(host, 'welcome.md', 'Added by the API.\n', { position: 'append' });
  await appendHeld;
  const execHeld = reached();
  const exec = mcpCall(host, 'exec', { command: "sed -i 's/Welcome/Hello/' welcome.md" });
  await execHeld;

  check.release();
  expect((await append).status).toBe(200);
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    advisories: [
      {
        path: '/brain/welcome.md',
        warnings: [expect.objectContaining({ code: 'content_divergence' })],
      },
    ],
  });
  await settledOpen();
  const page = await onDisk(folder, 'welcome.md');
  expect(page).toContain('# Hello');
  expect(page).toContain('Added by the API.');
});

function contentRead(host: LocalFolderHost, path: string) {
  return fetch(`${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
}

test('a /v1 read of a page that is only on disk waits for the check, then answers with the page', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const held = reached();
  const read = contentRead(host, 'later.md');
  await held;

  check.release();
  const response = await read;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    document: { path: 'later.md' },
    content: '# Later\n',
  });
});

test('a /v1 read of a page only on disk in a folder whose name starts with ._ waits for the check, then answers with the page', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  await mkdir(join(folder, '._stash'));
  await writeFile(join(folder, '._stash/later.md'), '# Later\n');
  const held = reached();
  const read = contentRead(host, '._stash/later.md');
  const first = await Promise.race([held.then(() => 'waited for the check'), read]);
  expect(typeof first === 'string' ? first : `answered ${first.status} at once`).toBe(
    'waited for the check',
  );

  check.release();
  const response = await read;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    document: { path: '._stash/later.md' },
    content: '# Later\n',
  });
});

test('a /v1 read during the window of a page the import read, or of a name on neither disk nor store, answers at once', async () => {
  const { host, check } = await hostInWindow();
  const captured = await contentRead(host, 'welcome.md');
  expect(captured.status).toBe(200);
  expect(await captured.json()).toMatchObject({ content: '# Welcome\n' });
  const missing = await contentRead(host, 'nowhere.md');
  expect(missing.status).toBe(404);
  await missing.body?.cancel();
  check.release();
});

test('a /v1 read during the window of a page the brain never takes in answers at once, though its file is on disk', async () => {
  const window = await windowWithFiles({
    '.gitignore': 'drafts/ignored.md\n',
    'drafts/ignored.md': '# Ignored\n',
  });
  const held = window.reached();
  const first = await Promise.race([
    held.then(() => 'waited for the check'),
    contentRead(window.host, 'drafts/ignored.md'),
  ]);
  if (typeof first === 'string') throw new Error(first);
  expect(first.status).toBe(404);
  await first.body?.cancel();
  window.check.release();
  await window.host.opening;
});

test('opening a page only on disk in the editor while the brain is still opening is turned away as temporarily unavailable, never as access denied', async () => {
  const { folder, host, check } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  replaceReadWait(host.runtime.writeAdmission, () =>
    Promise.reject(BrainOpenRefusal.opening().forRead()),
  );
  const editor = connect(host, 'later.md');
  const reason = await new Promise<string>((resolve) =>
    editor.provider.on('authenticationFailed', (failure: { reason: string }) =>
      resolve(failure.reason),
    ),
  );
  expect(reason).toBe('temporarily-unavailable');
  check.release();
});

test('opening a page only on disk in the editor after a failed check is turned away as a brain that could not finish opening, never as access denied', async () => {
  const { folder, host } = await failedOpen();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const editor = connect(host, 'later.md');
  const reason = await new Promise<string>((resolve) =>
    editor.provider.on('authenticationFailed', (failure: { reason: string }) =>
      resolve(failure.reason),
    ),
  );
  expect(reason).toBe('project-open-failed');
});

test('a /v1 read of a page only on disk after a failed check answers with the failed-open refusal', async () => {
  const { folder, host } = await failedOpen();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const response = await contentRead(host, 'later.md');
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBeNull();
  expect(await response.json()).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    data: {
      type: OPEN_FAILED,
      detail:
        "OpenKnowledge's copy of this brain's files doesn't match them, so it cannot load this file. The files on disk are unchanged.",
    },
  });
  const missing = await contentRead(host, 'nowhere.md');
  expect(missing.status).toBe(404);
  await missing.body?.cancel();
});

test('opening a page that is only on disk in the editor waits for the check, then loads it', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const held = reached();
  const editor = connect(host, 'later.md');
  await held;
  let synced = false;
  void editor.synced.then(() => {
    synced = true;
  });
  expect(synced).toBe(false);

  check.release();
  await editor.synced;
  await expect.poll(() => editor.document.getText('source').toString()).toBe('# Later\n');
});

test('an MCP exec that reads a file only on disk waits for the check and then runs, while one that reads only what the import read runs at once', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const captured = await mcpCall(host, 'exec', { command: 'cat welcome.md' });
  expect(JSON.stringify(captured.structuredContent)).toContain('# Welcome');

  const held = reached();
  const exec = mcpCall(host, 'exec', { command: 'cat later.md' });
  await held;
  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ stdout: '# Later\n', exitCode: 0 });
});

const MISSES_PAST_THE_TRACKED_LIMIT = Array.from(
  { length: 65 },
  (_, index) => `test -e missing-${index}.md`,
).join('; ');

test('an MCP exec ls of a skill bundle the import read waits for the check, then lists its files that only the first file sync takes in', async () => {
  const bundle = '.claude/skills/notes-skill';
  const { folder, host, reached, check } = await hostInWindow({
    files: { [`${bundle}/SKILL.md`]: SKILL, [`${bundle}/setup.sh`]: 'echo setup\n' },
  });
  await writeFile(join(folder, bundle, 'run.sh'), 'echo run\n');
  const held = reached();
  const exec = mcpCall(host, 'exec', { command: `ls ${bundle}` });
  await held;
  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const { stdout } = result.structuredContent as { stdout: string };
  expect(stdout.trim().split('\n').toSorted()).toEqual(['SKILL.md', 'run.sh', 'setup.sh']);
});

test('an MCP exec that misses more names than it tracks before reading a file only on disk waits for the check and then runs', async () => {
  const { folder, host, reached, check } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const held = reached();
  const exec = mcpCall(host, 'exec', {
    command: `${MISSES_PAST_THE_TRACKED_LIMIT}; cat later.md`,
  });
  await held;
  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ stdout: '# Later\n', exitCode: 0 });
});

test('an MCP exec that writes a page and reads a file only on disk runs again after the check, and its write lands exactly once', async () => {
  const { folder, host, reached, check, settledOpen } = await hostInWindow();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const held = reached();
  const exec = mcpCall(host, 'exec', {
    command: "printf 'Agent line.\\n' >> welcome.md && cat later.md",
  });
  await held;
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\n');

  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ stdout: '# Later\n', exitCode: 0 });
  await settledOpen();
  expect(await onDisk(folder, 'welcome.md')).toBe('# Welcome\nAgent line.\n');
  expect(await (await contentRead(host, 'welcome.md')).json()).toMatchObject({
    content: '# Welcome\nAgent line.\n',
  });
});

test('an MCP exec that reads a file only on disk after a failed check is refused for good', async () => {
  const { folder, host } = await failedOpen();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const result = await mcpCall(host, 'exec', { command: 'cat later.md' });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-open-failed', retryable: false },
  });
  const missing = await mcpCall(host, 'exec', { command: 'cat nowhere.md' });
  expect(JSON.stringify(missing.structuredContent)).toContain('No such file');
});

test('an MCP exec that misses more names than it tracks after a failed check is refused for good', async () => {
  const { folder, host } = await failedOpen();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const result = await mcpCall(host, 'exec', {
    command: `${MISSES_PAST_THE_TRACKED_LIMIT}; cat later.md`,
  });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-open-failed', retryable: false },
  });
});

test('a link read sent during the window waits, then answers once the check passes', async () => {
  const { host, reached, check } = await hostInWindow();
  const held = reached();
  const read = fetch(`${host.url}/v1/brains/local/links/graph`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const first = await Promise.race([
    held.then(() => 'held'),
    read.then(async (response) => `answered ${response.status}: ${await response.clone().text()}`),
  ]);
  expect(first).toBe('held');

  check.release();
  const response = await read;
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({
    nodes: [expect.objectContaining({ kind: 'document', path: 'welcome.md' })],
  });
});

test('a link read after a failed check answers with the failed-open refusal, on /v1 and through the MCP links tool', async () => {
  const { host } = await failedOpen();
  const linkWorded =
    "OpenKnowledge's copy of this brain's files doesn't match them, so it cannot read this brain's links. The files on disk are unchanged.";
  const response = await fetch(`${host.url}/v1/brains/local/links/graph`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBeNull();
  expect(await response.json()).toEqual({
    code: 'SERVICE_UNAVAILABLE',
    message: linkWorded,
    data: { type: API_UNAVAILABLE },
  });
  const links = await mcpCall(host, 'links', { op: { kind: 'list_hubs' } });
  expect(links.isError).toBe(true);
  expect(links.structuredContent?.error).toMatchObject({
    code: 'api-unavailable',
    message: `${linkWorded} Tell the user rather than retrying.`,
    retryable: false,
    data: { type: API_UNAVAILABLE },
  });
});

test('a search sent while a first open checks its import answers that the index is building, with a retry delay', async () => {
  const { host } = await hostInWindow();
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query: 'welcome' }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(503);
  expect(response.headers.get('retry-after'), body).toBe('2');
  expect(JSON.parse(body)).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
});

test('a search after a failed check answers that the brain did not finish opening, with no retry delay, on /v1 and through the MCP search tool', async () => {
  const { host } = await failedOpen();
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query: 'welcome' }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(503);
  expect(response.headers.get('retry-after'), body).toBeNull();
  const refusal = JSON.parse(body);
  expect(refusal).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The brain did not finish opening.',
  });
  expect(refusal.code, body).not.toBe('DERIVED_INDEX_BUILDING');
  const searched = await mcpCall(host, 'search', { query: 'welcome' });
  expect(searched.isError).toBe(true);
  expect(searched.structuredContent?.error).toMatchObject({
    message: 'The brain did not finish opening. Tell the user rather than retrying.',
    retryable: false,
  });
});

async function windowWithFiles(files: Readonly<Record<string, string | Buffer>>) {
  const check = holdFirstOpenCheck();
  heldChecks.push(check);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-open-window-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  host.opening?.catch(() => undefined);
  await check.checking;
  return { folder, host, check, reached: () => nextAdmission(host.runtime.writeAdmission) };
}

async function heldExec(
  window: { readonly host: LocalFolderHost; readonly reached: () => Promise<void> },
  command: string,
) {
  const held = window.reached();
  const exec = mcpCall(window.host, 'exec', { command });
  const first = await Promise.race([
    held.then(() => 'held'),
    exec.then((result) => `answered at once: ${JSON.stringify(result.structuredContent)}`),
  ]);
  return { first, exec };
}

test('an MCP exec rm -r of a folder during the window waits for the check, then removes and reports every file in it, including a page written there during the window', async () => {
  const window = await windowWithFiles({ 'rr/page.md': '# RR\n', 'rr/pic.png': PNG });
  const { folder, host, check } = window;
  await writeFile(join(folder, 'rr', 'later.md'), '# Later\n');
  const { first, exec } = await heldExec(window, 'rm -r rr');
  expect(first).toBe('held');
  expect(await onDisk(folder, 'rr/later.md')).toBe('# Later\n');

  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const removed = [
    { path: '/brain/rr/later.md', op: 'delete' },
    { path: '/brain/rr/page.md', op: 'delete' },
    { path: '/brain/rr/pic.png', op: 'delete', kind: 'asset' },
    { path: '/brain/rr', op: 'delete' },
  ];
  expect(result.structuredContent?.wrote).toEqual(expect.arrayContaining(removed));
  expect(result.structuredContent?.wrote).toHaveLength(removed.length);
  await host.opening;
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await readdir(folder)).not.toContain('rr');
});

test('an MCP exec mv of a folder during the window waits for the check, then carries its image and rewrites the link to it', async () => {
  const window = await windowWithFiles({
    'mc/page.md': '# MC\n',
    'mc/pic.png': PNG,
    'outer.md': '# Outer\n\n![](mc/pic.png)\n',
  });
  const { folder, host, check } = window;
  const { first, exec } = await heldExec(window, 'mv mc mc2');
  expect(first).toBe('held');

  check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent?.wrote).toEqual([
    { path: '/brain/mc2', op: 'rename', from: '/brain/mc' },
    { path: '/brain/outer.md', op: 'update', bytes: 26 },
  ]);
  await host.opening;
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await readFile(join(folder, 'mc2', 'pic.png'))).toEqual(PNG);
  expect(await onDisk(folder, 'outer.md')).toBe('# Outer\n\n![](mc2/pic.png)\n');
});

test('an MCP exec ls during the window waits for the check, then lists an image that is only on disk', async () => {
  const window = await hostInWindow();
  await writeFile(join(window.folder, 'pic.png'), PNG);
  const { first, exec } = await heldExec(window, 'ls');
  expect(first).toBe('held');

  window.check.release();
  const result = await exec;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ stdout: 'pic.png\nwelcome.md\n', exitCode: 0 });
});

async function execBeforeAnyWait(
  window: { readonly host: LocalFolderHost; readonly reached: () => Promise<void> },
  command: string,
) {
  const held = window.reached();
  return Promise.race([
    held.then(() => 'waited for the check'),
    mcpCall(window.host, 'exec', { command }),
  ]);
}

test.for([
  ['at the root', 'cat welcome.md', '# Welcome\n'],
  ['at the root, by its absolute path', 'cat /brain/welcome.md', '# Welcome\n'],
  ['in a folder', 'cat docs/page.md', '# Page\n'],
] as const)(
  'an MCP exec during the window that reads only a page the import read (%s) answers at once, with nothing waiting for the check',
  async ([, command, stdout]) => {
    const window = await windowWithFiles({ 'docs/page.md': '# Page\n' });
    const first = await execBeforeAnyWait(window, command);
    expect(first).toMatchObject({ structuredContent: { stdout, exitCode: 0 } });
    window.check.release();
    await window.host.opening;
  },
);

test.for(['during the window', 'after a failed check'])(
  'an MCP exec ls of a folder that holds only pages the import read answers at once %s, with nothing waiting for the check',
  async (when) => {
    const window = await windowWithFiles({ 'docs/a.md': '# A\n', 'docs/b.md': '# B\n' });
    if (when === 'after a failed check') {
      window.check.fail('welcome.md');
      await expect(window.host.opening).rejects.toThrow();
    }
    const first = await execBeforeAnyWait(window, 'ls docs');
    expect(first).toMatchObject({ structuredContent: { stdout: 'a.md\nb.md\n', exitCode: 0 } });
    window.check.release();
  },
);

test('an MCP exec ls of a folder with an image only on disk after a failed check is refused for good with the failed text', async () => {
  const window = await windowWithFiles({ 'img/a.md': '# A\n', 'img/pic.png': PNG });
  window.check.fail('welcome.md');
  await expect(window.host.opening).rejects.toThrow();
  const result = await mcpCall(window.host, 'exec', { command: 'ls img' });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'brain-open-failed',
      retryable: false,
      message:
        "Not run: this command reads a file or lists a folder that this brain has not loaded from disk, and this brain cannot load it because its stored copy of the brain's files doesn't match them. Nothing was applied, and the files on disk are unchanged.",
    },
  });
});

test.for([
  ['a file the brain ignores', 'cat secret.log'],
  ['a file under .git', 'cat .git/HEAD'],
  ['a file through a linked folder', 'cat linked/page.md'],
  ['a file whose name holds a backslash, which the brain never stores', "cat 'odd\\page.md'"],
  ['a name longer than the file system allows', `cat ${'x'.repeat(300)}.md`],
] as const)(
  'an MCP exec during the window that reads %s answers at once, with nothing waiting for the check',
  async ([, command]) => {
    const window = await windowWithFiles({
      '.gitignore': 'secret.log\n',
      'secret.log': 'secret\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      'odd\\page.md': '# Odd\n',
    });
    const outside = join(window.folder, '..', 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'page.md'), '# Outside\n');
    await symlink(outside, join(window.folder, 'linked'));
    const first = await execBeforeAnyWait(window, command);
    expect(first).not.toBe('waited for the check');
    expect(JSON.stringify(first)).not.toContain('Outside');
    window.check.release();
    await window.host.opening;
  },
);

test('an MCP exec ls during the window answers at once when the only files in the folder missing from the brain are ones it never takes in', async () => {
  const window = await windowWithFiles({
    '.gitignore': 'drafts/scratch.png\n',
    'drafts/a.md': '# A\n',
    'drafts/scratch.png': PNG,
    'drafts/.DS_Store': 'x',
  });
  const first = await execBeforeAnyWait(window, 'ls -A drafts');
  expect(first).toMatchObject({ structuredContent: { stdout: 'a.md\n', exitCode: 0 } });
  window.check.release();
  await window.host.opening;
});
