import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  brainSettingsFilePath,
  LOCAL_HOST_SANDBOX_MARKER,
} from '@inkeep/openknowledge-core/server';
import { BRAIN_SETTINGS, DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { APP_PAGE_ORIGIN, ownPageOrigins } from '../../server/src/page-origin-cases.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { connectSystemDoc } from './system-doc-signals.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const LINKS = 'validation.links';
const FOLDER = 'content.attachmentFolderPath';
const DEFAULT_FOLDER = './{{filename}}.assets';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Booted {
  readonly host: LocalFolderHost;
  readonly file: string;
}

async function bootFolder(settings: string): Promise<Booted> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-settings-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const file = brainSettingsFilePath(folder);
  roots.push(dirname(dirname(file)));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, settings);
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.opening;
  return { host, file };
}

const settingsUrl = (host: LocalFolderHost) => `${host.url}/v1/brains/local/settings`;

function readSettings(host: LocalFolderHost, origin?: string): Promise<Response> {
  return fetch(settingsUrl(host), {
    headers: {
      'openknowledge-connection-type': 'cli',
      ...(origin === undefined ? {} : { origin }),
    },
  });
}

function changeSettings(host: LocalFolderHost, body: unknown, origin?: string): Promise<Response> {
  return fetch(settingsUrl(host), {
    method: 'PATCH',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      ...(origin === undefined ? {} : { origin }),
    },
    body: JSON.stringify(body),
  });
}

interface Entry {
  readonly value: unknown;
  readonly source: string;
  readonly capabilities: {
    readonly change: { readonly allowed: boolean; readonly reasons: string[] };
  };
}

async function entries(host: LocalFolderHost): Promise<Record<string, Entry>> {
  const read = await readSettings(host);
  expect(read.status).toBe(200);
  const answer = await read.json();
  expect(answer).not.toHaveProperty('unreadable');
  return answer.settings;
}

interface WriteLinkEvidence {
  readonly brokenLinks: string[];
  readonly linkWarnings: string[];
}

async function writeLinkEvidence(host: LocalFolderHost): Promise<WriteLinkEvidence> {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    `linking-${randomUUID()}.md`,
    {
      content: '# Linking\n\nSee [the plan](missing-plan.md).\n',
      mode: 'replace',
      idempotencyKey: randomUUID(),
    },
  );
  expect(response.status).toBe(200);
  const answer = (await response.json()) as {
    readonly brokenLinks: readonly { readonly href: string }[];
    readonly warnings?: readonly { readonly kind: string; readonly source?: string }[];
  };
  return {
    brokenLinks: answer.brokenLinks.map((link) => link.href),
    linkWarnings: (answer.warnings ?? [])
      .filter((warning) => warning.source === 'links')
      .map((warning) => warning.kind),
  };
}

const LISTED_NOT_WARNED: WriteLinkEvidence = {
  brokenLinks: ['missing-plan.md'],
  linkWarnings: [],
};

async function placedPath(host: LocalFolderHost, name: string, mark: number): Promise<string> {
  const answer = v1UploadAnswer(
    await uploadOverV1(host.url, Buffer.concat([PNG, Buffer.from([mark])]), {
      name,
      parentDocumentPath: 'welcome.md',
    }),
  );
  expect(answer.status).toBe(200);
  return answer.path ?? '';
}

test('a folder brain answers one entry for each setting and changes them by name in its settings file', async () => {
  const { host, file } = await bootFolder(
    '# Kept by hand\nvalidation:\n  links: off\neditor:\n  wordWrap: false\n',
  );
  expect(await entries(host)).toEqual({
    [LINKS]: {
      value: 'off',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    [FOLDER]: {
      value: DEFAULT_FOLDER,
      source: 'default',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
  });

  const changed = await changeSettings(host, { set: { [FOLDER]: './media' }, reset: [LINKS] });
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({
    settings: {
      [LINKS]: {
        value: 'on',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      [FOLDER]: {
        value: './media',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  const text = await readFile(file, 'utf8');
  expect(text).toContain('# Kept by hand');
  expect(text).toContain('editor:\n  wordWrap: false');
  expect(text).toContain('  attachmentFolderPath: ./media');
  expect(text).not.toContain('links');
});

test('a change that is refused in any part changes nothing in the file', async () => {
  const text = 'validation:\n  links: on\n';
  const { host, file } = await bootFolder(text);
  const refusals = [
    { set: { 'later.setting': 'on' } },
    { set: { [LINKS]: 'loud', [FOLDER]: './media' } },
    { set: { [LINKS]: 'off' }, reset: [LINKS] },
    { reset: [LINKS, LINKS] },
    {},
  ];
  for (const body of refusals) {
    const refused = await changeSettings(host, body);
    expect(refused.status, JSON.stringify(body)).toBe(400);
  }
  expect(await readFile(file, 'utf8')).toBe(text);
});

test('two callers changing one setting both succeed and the later one is in effect, and changes to two settings both land', async () => {
  const { host } = await bootFolder('');
  expect((await changeSettings(host, { set: { [LINKS]: 'off' } })).status).toBe(200);
  expect((await changeSettings(host, { set: { [LINKS]: 'on' } }, APP_PAGE_ORIGIN)).status).toBe(
    200,
  );
  expect((await changeSettings(host, { set: { [FOLDER]: '/attachments' } })).status).toBe(200);
  expect(await entries(host)).toMatchObject({
    [LINKS]: { value: 'on', source: 'chosen' },
    [FOLDER]: { value: '/attachments', source: 'chosen' },
  });
});

test('an entry says the caller may change it exactly when a change sent the same way is applied', async () => {
  const { host } = await bootFolder('');
  const [ownPage] = ownPageOrigins(Number(new URL(host.url).port));
  const observed: {
    origin: string;
    canChange: (boolean | undefined)[];
    status: number;
    inEffect: unknown;
  }[] = [];
  for (const [origin, links] of [
    [undefined, 'off'],
    [APP_PAGE_ORIGIN, 'on'],
    [ownPage, 'off'],
  ] as const) {
    const read = await readSettings(host, origin);
    expect(read.status, String(origin)).toBe(200);
    const { settings } = (await read.json()) as { settings: Record<string, Entry> };
    const changed = await changeSettings(host, { set: { [LINKS]: links } }, origin);
    observed.push({
      origin: String(origin),
      canChange: [
        settings[LINKS]?.capabilities.change.allowed,
        settings[FOLDER]?.capabilities.change.allowed,
      ],
      status: changed.status,
      inEffect: (await entries(host))[LINKS]?.value,
    });
  }
  expect(observed).toEqual([
    { origin: 'undefined', canChange: [true, true], status: 200, inEffect: 'off' },
    { origin: APP_PAGE_ORIGIN, canChange: [true, true], status: 200, inEffect: 'on' },
    { origin: String(ownPage), canChange: [true, true], status: 200, inEffect: 'off' },
  ]);
});

test('every reader on a folder brain gives the answer its settings file holds, with no restart', async () => {
  const { host, file } = await bootFolder('');

  const states = [
    {
      state: 'nothing stored',
      text: '',
      links: 'on',
      folder: DEFAULT_FOLDER,
      placedIn: 'welcome.assets/',
    },
    {
      state: 'both chosen',
      text: 'validation:\n  links: off\ncontent:\n  attachmentFolderPath: ./media\n',
      links: 'off',
      folder: './media',
      placedIn: 'media/',
    },
    {
      state: 'an unusable link level beside a chosen folder',
      text: 'validation:\n  links: loud\ncontent:\n  attachmentFolderPath: ./media\n',
      links: 'on',
      folder: './media',
      placedIn: 'media/',
    },
    {
      state: 'an unusable folder beside a chosen link level',
      text: 'validation:\n  links: off\ncontent:\n  attachmentFolderPath: ../outside\n',
      links: 'off',
      folder: DEFAULT_FOLDER,
      placedIn: 'welcome.assets/',
    },
    {
      state: "a folder inside the brain's own state directory",
      text: 'content:\n  attachmentFolderPath: /.openknowledge/media\n',
      links: 'on',
      folder: DEFAULT_FOLDER,
      placedIn: 'welcome.assets/',
    },
    {
      state: 'a file that cannot be parsed',
      text: 'validation:\n  links: [off\n',
      links: 'on',
      folder: DEFAULT_FOLDER,
      placedIn: 'welcome.assets/',
    },
  ];
  for (const [index, expected] of states.entries()) {
    await writeFile(file, expected.text);
    const response = await readSettings(host);
    expect(response.status).toBe(200);
    const read = await response.json();
    const answered = {
      state: expected.state,
      read: [read.settings[LINKS]?.value, read.settings[FOLDER]?.value],
      written: await writeLinkEvidence(host),
      placed: await placedPath(host, `state-${index}.png`, index),
    };
    expect(answered).toEqual({
      state: expected.state,
      read: [expected.links, expected.folder],
      written: LISTED_NOT_WARNED,
      placed: `${expected.placedIn}state-${index}.png`,
    });
  }
});

test('an agent write lists its broken link with no link warning at either value, and the next placed file follows a change made through the operation', async () => {
  const { host } = await bootFolder('');
  expect((await changeSettings(host, { set: { [LINKS]: 'off' } })).status).toBe(200);
  expect(await writeLinkEvidence(host)).toEqual(LISTED_NOT_WARNED);
  expect((await changeSettings(host, { set: { [LINKS]: 'on' } })).status).toBe(200);
  expect(await writeLinkEvidence(host)).toEqual(LISTED_NOT_WARNED);

  expect((await changeSettings(host, { set: { [FOLDER]: '/attachments' } })).status).toBe(200);
  expect(await placedPath(host, 'after-change.png', 1)).toBe('attachments/after-change.png');
});

test.each(['warning', 'error'])(
  'a settings file holding the retired level %s reads as on, chosen, and keeps its text',
  async (level) => {
    const text = `validation:\n  links: ${level}\n`;
    const { host, file } = await bootFolder(text);
    expect((await entries(host))[LINKS]).toEqual({
      value: 'on',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(await writeLinkEvidence(host)).toEqual(LISTED_NOT_WARNED);
    expect(await readFile(file, 'utf8')).toBe(text);
  },
);

test('a change that sets a retired level stores on and reads it back as chosen', async () => {
  const { host, file } = await bootFolder('validation:\n  links: off\n');
  const changed = await changeSettings(host, { set: { [LINKS]: 'error' } });
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({
    settings: { [LINKS]: { value: 'on', source: 'chosen' } },
  });
  expect(await readFile(file, 'utf8')).toBe('validation:\n  links: on\n');
  expect((await entries(host))[LINKS]).toMatchObject({ value: 'on', source: 'chosen' });
});

test('an unusable stored value is kept as written when the other setting changes, and a new choice replaces it', async () => {
  const { host, file } = await bootFolder('validation:\n  links: loud # typed by hand\n');
  expect((await entries(host))[LINKS]).toEqual({
    value: 'on',
    source: 'unusable',
    capabilities: { change: { allowed: true, reasons: [] } },
  });

  expect((await changeSettings(host, { set: { [FOLDER]: './media' } })).status).toBe(200);
  expect(await readFile(file, 'utf8')).toContain('  links: loud # typed by hand\n');

  const replaced = await changeSettings(host, { set: { [LINKS]: 'off' } });
  expect(await replaced.json()).toMatchObject({
    settings: { [LINKS]: { value: 'off', source: 'chosen' } },
  });
});

test('a setting written as one key reads as misplaced over the API and through the settings tool, and a reset over the API removes the key', async () => {
  const { host, file } = await bootFolder(
    'validation.links: off\ncontent:\n  attachmentFolderPath: ./media\n',
  );
  expect(await entries(host)).toMatchObject({
    [LINKS]: {
      value: 'on',
      source: 'misplaced',
      capabilities: { change: { allowed: true, reasons: [] } },
    },
    [FOLDER]: { value: './media', source: 'chosen' },
  });
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  closers.push(() => client.close());
  const read = await client.callTool({ name: 'settings', arguments: { op: { kind: 'get' } } });
  expect(read.isError).not.toBe(true);
  expect(read.structuredContent).toMatchObject({
    settings: { [LINKS]: { value: 'on', source: 'misplaced' } },
  });

  const reset = await changeSettings(host, { reset: [LINKS] });
  expect(reset.status, await reset.clone().text()).toBe(200);
  expect(await readFile(file, 'utf8')).toBe('content:\n  attachmentFolderPath: ./media\n');
  expect((await entries(host))[LINKS]).toMatchObject({ value: 'on', source: 'default' });
});

test('a settings file that cannot be parsed reads as defaults that cannot be changed, says where, and refuses a change without writing', async () => {
  const text = 'validation:\n  links: [off\n';
  const { host, file } = await bootFolder(text);
  const read = await readSettings(host);
  expect(read.status).toBe(200);
  const answer = await read.json();
  const capabilities = { change: { allowed: false, reasons: ['settings_unreadable'] } };
  expect(answer).toEqual({
    settings: {
      [LINKS]: { value: 'on', source: 'unreadable', capabilities },
      [FOLDER]: { value: DEFAULT_FOLDER, source: 'unreadable', capabilities },
    },
    unreadable: {
      message: expect.stringContaining(file),
      file,
      line: expect.any(Number),
      column: expect.any(Number),
    },
  });

  const refused = await changeSettings(host, { set: { [LINKS]: 'off' } });
  expect(refused.status).toBe(409);
  const refusal = await refused.json();
  expect(refusal).toMatchObject({
    code: 'SETTINGS_UNREADABLE',
    message: expect.stringContaining(file),
    data: {
      location: { file, line: answer.unreadable.line, column: answer.unreadable.column },
      reasons: ['settings_unreadable'],
    },
  });
  expect(refusal.code.toLowerCase()).toBe(answer.settings[LINKS].capabilities.change.reasons[0]);
  expect(await readFile(file, 'utf8')).toBe(text);
});

test('the settings signal is sent for a change, an outside edit, a deletion, and the file created again with the text it held', async () => {
  const { host, file } = await bootFolder('validation:\n  links: on\n');
  const signals = await connectSystemDoc(host.url);
  closers.push(() => signals.close());
  const signalled = async (trigger: () => Promise<unknown>) => {
    const sent = signals.next('settings');
    await trigger();
    await expect(sent).resolves.toBeUndefined();
  };

  await signalled(() => changeSettings(host, { set: { [LINKS]: 'off' } }));
  const changed = await readFile(file, 'utf8');
  await signalled(() => writeFile(file, `${changed}# edited in another editor\n`));
  const held = await readFile(file, 'utf8');
  await signalled(() => rm(file));
  await signalled(() => writeFile(file, held));
});

test('a folder brain offers a settings tool whose schema tells each setting, and whose change is kept and signalled', async () => {
  const { host, file } = await bootFolder('');
  const signals = await connectSystemDoc(host.url);
  closers.push(() => signals.close());
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  closers.push(() => client.close());

  const tool = (await client.listTools()).tools.find(({ name }) => name === 'settings');
  const branches =
    (tool?.inputSchema.properties?.op as { oneOf?: unknown[]; anyOf?: unknown[] })?.oneOf ??
    (tool?.inputSchema.properties?.op as { anyOf?: unknown[] } | undefined)?.anyOf ??
    [];
  const update = (
    branches as {
      properties: {
        kind: { const?: string };
        set?: { properties: Record<string, { description?: string; enum?: string[] }> };
      };
    }[]
  ).find((branch) => branch.properties.kind.const === 'update');
  const described = Object.fromEntries(
    BRAIN_SETTINGS.map((entry) => [
      entry.name,
      {
        description: update?.properties.set?.properties[entry.name]?.description,
        values: update?.properties.set?.properties[entry.name]?.enum,
      },
    ]),
  );
  expect(described).toEqual({
    [LINKS]: {
      description: BRAIN_SETTINGS.find((entry) => entry.name === LINKS)?.description,
      values: ['off', 'on'],
    },
    [FOLDER]: {
      description: BRAIN_SETTINGS.find((entry) => entry.name === FOLDER)?.description,
      values: undefined,
    },
  });

  const read = await client.callTool({ name: 'settings', arguments: { op: { kind: 'get' } } });
  expect(read.isError).not.toBe(true);
  expect(read.structuredContent).toMatchObject({
    settings: {
      [LINKS]: {
        value: 'on',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });

  const sent = signals.next('settings');
  const changed = await client.callTool({
    name: 'settings',
    arguments: { op: { kind: 'update', set: { [LINKS]: 'off' } } },
  });
  expect(changed.isError).not.toBe(true);
  expect(changed.structuredContent).toMatchObject({
    settings: { [LINKS]: { value: 'off', source: 'chosen' } },
  });
  await sent;
  expect(await readFile(file, 'utf8')).toContain('links: off');
});

test('an aliased group keeps its choice and refuses only edits that touch it', async () => {
  const text = 'shared: &shared { links: off }\nvalidation: *shared\n';
  const { host, file } = await bootFolder(text);
  const read = await entries(host);
  const location = { file, line: 2, column: 1 };
  expect(read[LINKS]).toEqual({
    value: 'off',
    source: 'chosen',
    capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
    problem: { ...location, message: expect.stringContaining('validation') },
  });
  expect(read[FOLDER].capabilities.change).toEqual({ allowed: true, reasons: [] });
  const refused = await changeSettings(host, { reset: [LINKS], set: { [FOLDER]: './no' } });
  expect(refused.status).toBe(409);
  const refusal = await refused.json();
  expect(refusal.code.toLowerCase()).toBe(read[LINKS].capabilities.change.reasons[0]);
  expect(refusal.data).toEqual({ location, reasons: ['settings_unreadable'] });
  expect(await readFile(file, 'utf8')).toBe(text);
  const changed = await changeSettings(host, { set: { [FOLDER]: './media' } });
  expect(changed.status).toBe(200);
  const saved = await changed.json();
  expect(saved).not.toHaveProperty('unreadable');
  expect(saved).toMatchObject({
    settings: { [LINKS]: read[LINKS], [FOLDER]: { value: './media', source: 'chosen' } },
  });
  expect(await entries(host)).toEqual(saved.settings);
});

test('the folder listener refuses settings reads and changes from an unapproved origin', async () => {
  const { host } = await bootFolder('');
  const url = `${host.url}/v1/brains/local/settings`;
  const headers = { 'openknowledge-connection-type': 'cli' };
  const read = await fetch(url, { headers });
  expect(read.status).toBe(200);
  const answer = await read.json();
  expect(answer).not.toHaveProperty('unreadable');
  expect(answer).toMatchObject({
    settings: { 'validation.links': { capabilities: { change: { allowed: true, reasons: [] } } } },
  });
  const denied = { ...headers, origin: 'https://example.com' };
  const blocked = await fetch(url, { headers: denied });
  expect(blocked.status).toBe(403);
  const error = await blocked.json();
  expect(error.code).toBe('INVALID_ORIGIN');
  expect(error).not.toHaveProperty('data.reasons');
  const refused = await fetch(url, {
    method: 'PATCH',
    headers: { ...denied, 'content-type': 'application/json' },
    body: JSON.stringify({ reset: ['validation.links'] }),
  });
  expect(refused.status).toBe(403);
  const refusal = await refused.json();
  expect(refusal.code).toBe('INVALID_ORIGIN');
  expect(refusal).not.toHaveProperty('data.reasons');
});
