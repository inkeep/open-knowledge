import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, writeFileSync } from 'node:fs';
import {
  chmod,
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  AcpRegistry,
  createMutationGate,
  getLocalDir,
  getLogger,
} from '@inkeep/openknowledge-server';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import { createMachineSkillCatalog } from '@inkeep/openknowledge-server/machine-skill-catalog';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { afterEach, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { createHostLocalApi } from './local-api.ts';
import {
  folderBrainOpens,
  type LocalFolderBrain,
  type LocalFolderHost,
  startLocalFolderBrain,
  startLocalFolderHost,
} from './local-folder.ts';
import { serveNodeBrain } from './shell.ts';
import { isShutdownTimeout } from './shutdown.ts';
import { StoreDocumentNotices } from './store-document-notices.ts';

type OpenLocalRuntime = typeof import('@inkeep/openknowledge-local-brain').openLocalBrainRuntime;

const noticeRuntimeCapture = vi.hoisted<{
  capture: boolean;
  runtime: Awaited<ReturnType<OpenLocalRuntime>> | undefined;
  options: Parameters<OpenLocalRuntime>[0] | undefined;
  reopen: OpenLocalRuntime | undefined;
}>(() => ({
  capture: false,
  runtime: undefined,
  options: undefined,
  reopen: undefined,
}));

vi.mock('@inkeep/openknowledge-local-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-local-brain')>();
  const openRuntime = actual.openLocalBrainRuntime;
  noticeRuntimeCapture.reopen = openRuntime;
  return {
    ...actual,
    async openLocalBrainRuntime(...args: Parameters<typeof actual.openLocalBrainRuntime>) {
      const runtime = await actual.openLocalBrainRuntime(...args);
      if (noticeRuntimeCapture.capture) {
        noticeRuntimeCapture.runtime = runtime;
        noticeRuntimeCapture.options = args[0];
      }
      return runtime;
    },
  };
});

const inventoryGate = vi.hoisted(() => ({
  armed: false,
  beforeTargetedInventory: undefined as (() => void) | undefined,
  calls: 0,
  targetedCalls: 0,
  reached: undefined as (() => void) | undefined,
  release: undefined as Promise<void> | undefined,
}));

vi.mock('../../local-brain/src/inventory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../local-brain/src/inventory.ts')>();
  const gate = async (options: Parameters<typeof actual.inventoryImportedDocs>[2]) => {
    inventoryGate.calls++;
    if (options?.onDirectory === undefined) {
      inventoryGate.targetedCalls++;
      const beforeTargetedInventory = inventoryGate.beforeTargetedInventory;
      if (beforeTargetedInventory !== undefined) {
        inventoryGate.beforeTargetedInventory = undefined;
        inventoryGate.armed = inventoryGate.release !== undefined;
        beforeTargetedInventory();
      }
    }
    if (inventoryGate.armed && options?.onDirectory !== undefined) {
      inventoryGate.reached?.();
      await inventoryGate.release;
    }
  };
  return {
    ...actual,
    async *inventoryImportedDocs(...args: Parameters<typeof actual.inventoryImportedDocs>) {
      await gate(args[2]);
      yield* actual.inventoryImportedDocs(...args);
    },
    async *inventoryImportedDocBatches(
      ...args: Parameters<typeof actual.inventoryImportedDocBatches>
    ) {
      await gate(args[2]);
      yield* actual.inventoryImportedDocBatches(...args);
    },
  };
});

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox(): Promise<{ root: string; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-local-api-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  return { root, folder };
}

async function boot(
  options: Pick<
    Parameters<typeof startLocalFolderHost>[0],
    'machine' | 'shutdownTimeoutMs' | 'holdPublication'
  > & {
    readonly seed?: (folder: string) => Promise<void>;
    readonly reuse?: { readonly root: string; readonly folder: string };
  } = {},
): Promise<{ host: LocalFolderHost; folder: string }> {
  const { seed, reuse, ...hostOptions } = options;
  const { root, folder } = reuse ?? (await sandbox());
  await seed?.(folder);
  const okCli = join(root, 'ok-cli.mjs');
  await writeFile(okCli, '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    localOpCliArgs: [process.execPath, okCli],
    agentThreads: {
      globalDir: join(root, 'home', '.openknowledge'),
      registry: new AcpRegistry({
        localDir: join(root, 'state', 'acp-registry'),
        log: getLogger('test'),
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              version: 1,
              agents: [
                {
                  id: 'gemini',
                  name: 'Gemini CLI',
                  version: '1.0.0',
                  distribution: { npx: { package: '@google/gemini-cli@1.0.0', args: ['--acp'] } },
                },
              ],
            }),
            { status: 200 },
          )) as typeof fetch,
      }),
    },
    ...hostOptions,
  });
  hosts.push(host);
  return { host, folder };
}

async function json(response: Response): Promise<unknown> {
  const text = await response.text();
  return text === '' ? undefined : JSON.parse(text);
}

test('the folder host serves the brain, metrics and client-log procedures', async () => {
  const { host, folder } = await boot();
  const brain = await fetch(`${host.url}/v1/brains/local`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(brain.status).toBe(200);
  expect(await brain.json()).toMatchObject({ kind: 'local', folder });
  for (const metric of ['reconciliation', 'agent-presence', 'agent-effects', 'watcher-decisions'])
    expect(
      (
        await fetch(`${host.url}/v1/local/metrics/${metric}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
      metric,
    ).toBe(200);
  const logs = await fetch(`${host.url}/v1/local/client-logs/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ entries: [{ level: 'info', message: 'hello from a tab' }] }),
  });
  expect([logs.status, await logs.json()]).toEqual([200, { accepted: 1 }]);
  expect(
    (
      await fetch(`${host.url}/v1/local/openapi.json`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('a page on another site without an Origin, or a proxied request, is refused before any handler', async () => {
  const { host } = await boot();
  const crossSite = await fetch(`${host.url}/v1/local/metrics/reconciliation`, {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  expect(crossSite.status).toBe(403);
  const forwarded = await fetch(`${host.url}/v1/local/metrics/agent-presence`, {
    headers: { 'x-forwarded-for': '203.0.113.7' },
  });
  expect(forwarded.status).toBe(403);
});

function refusal(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; contentType: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () =>
        resolve({
          status: response.statusCode,
          contentType: response.headers['content-type'],
          body,
        }),
      );
    });
    request.on('error', reject);
    request.end();
  });
}

test('a rebound Host or a proxied request on /v1 is refused with the HOST_NOT_ALLOWED envelope', async () => {
  const { host } = await boot();
  for (const path of ['/v1/local/metrics/reconciliation', '/v1/brains/local/settings']) {
    for (const [headers, message] of [
      [{ host: 'attacker.example.com' }, 'Host header not allowed.'],
      [{ 'x-forwarded-for': '203.0.113.7' }, 'Proxied request refused'],
    ] as const) {
      const refused = await refusal(`${host.url}${path}`, headers);
      expect({ status: refused.status, contentType: refused.contentType }, path).toEqual({
        status: 403,
        contentType: 'application/json',
      });
      const body = JSON.parse(refused.body) as { message: string };
      expect(body, path).toMatchObject({ defined: true, code: 'HOST_NOT_ALLOWED' });
      expect(body.message.startsWith(message), `${path}: ${body.message}`).toBe(true);
    }
  }
});

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
}

async function deviceSkills(home: string, path = ''): Promise<Response> {
  const answered = await createDeviceSkillsApi({ home }).handle(
    new Request(`https://device.invalid/v1/local/device/skills${path}`),
  );
  if (answered === undefined) throw new Error(`no device skills route for ${path}`);
  return answered;
}

async function machineSkill(home: string, name: string): Promise<Record<string, unknown>> {
  const listed = await deviceSkills(home);
  expect(listed.status).toBe(200);
  const { items } = (await listed.json()) as { items: Record<string, unknown>[] };
  const row = items.find((skill) => skill.name === name);
  if (row === undefined) throw new Error(`machine skill ${name} is not listed`);
  return row;
}

const DETECTED_SKILL_MD = '---\nname: frontend-design\ndescription: House UI rules\n---\n';

async function seedDetectedPluginSkill(brain: string): Promise<string> {
  const plugins = join(brain, '..', 'home', '.claude', 'plugins');
  const installPath = join(plugins, 'cache', 'acme-market', 'acme', '1.0.0');
  const skillDir = join(installPath, 'skills', 'frontend-design');
  await mkdir(join(installPath, '.claude-plugin'), { recursive: true });
  await writeFile(
    join(installPath, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'acme', version: '1.0.0' }),
  );
  await mkdir(join(skillDir, 'scripts'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), DETECTED_SKILL_MD);
  await writeFile(join(skillDir, 'scripts', 'lint.sh'), 'echo lint\n');
  await writeFile(
    join(plugins, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'acme@acme-market': [
          { scope: 'project', projectPath: brain, installPath, version: '1.0.0' },
        ],
      },
    }),
  );
  return skillDir;
}

test('the detected list answers the plugin skills agents load for the brain that the brain does not serve', async () => {
  let skillDir = '';
  const { host } = await boot({
    seed: async (brain) => {
      skillDir = await seedDetectedPluginSkill(brain);
      await mkdir(join(brain, '.claude', 'skills', 'served'), { recursive: true });
      await writeFile(
        join(brain, '.claude', 'skills', 'served', 'SKILL.md'),
        '---\nname: served\ndescription: House UI rules\n---\n',
      );
    },
  });

  const detected = await fetch(`${host.url}/v1/local/skills/detected`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });

  expect([detected.status, await detected.json()]).toEqual([
    200,
    {
      items: [
        {
          name: 'frontend-design',
          description: 'House UI rules',
          path: skillDir,
          hosts: ['claude'],
          filePaths: ['scripts/lint.sh'],
          plugin: { name: 'acme', marketplace: 'acme-market', provider: 'claude', url: null },
          outsideBrain: true,
        },
      ],
      nextCursor: null,
    },
  ]);
  expect(
    (
      await fetch(`${host.url}/v1/brains/local/skills/served`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
}, 60_000);

test('a file of a detected skill is read only by the path and file name the detected list gives', async () => {
  let skillDir = '';
  let secret = '';
  const { host, folder } = await boot({
    seed: async (brain) => {
      skillDir = await seedDetectedPluginSkill(brain);
      secret = join(brain, '..', 'home', '.ssh', 'id_rsa');
      await mkdir(dirname(secret), { recursive: true });
      await writeFile(secret, 'PRIVATE KEY\n');
      await symlink(dirname(secret), join(skillDir, 'references'));
      await symlink(secret, join(skillDir, 'scripts', 'leak.sh'));
    },
  });
  const read = async (query: Record<string, string>) => {
    const response = await fetch(
      `${host.url}/v1/local/skills/detected/files?${new URLSearchParams(query)}`,
    );
    return { status: response.status, body: await json(response) };
  };
  const listed = (await json(await fetch(`${host.url}/v1/local/skills/detected`))) as {
    items: { path: string; filePaths: string[] }[];
  };
  expect(listed.items).toMatchObject([
    { path: skillDir, filePaths: ['scripts/lint.sh', 'references/id_rsa'] },
  ]);

  const manifest = await read({ skillPath: skillDir, path: 'SKILL.md' });
  expect(manifest).toMatchObject({
    status: 200,
    body: { path: 'SKILL.md', text: DETECTED_SKILL_MD },
  });
  expect((manifest.body as { etag: string }).etag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
  expect(await read({ skillPath: skillDir, path: 'scripts/lint.sh' })).toMatchObject({
    status: 200,
    body: { path: 'scripts/lint.sh', text: 'echo lint\n' },
  });

  const refused = {
    'a path that climbs out of the skill folder': {
      skillPath: skillDir,
      path: relative(skillDir, secret),
    },
    'an absolute path': { skillPath: skillDir, path: secret },
    'a real folder that is not a detected skill': { skillPath: dirname(secret), path: 'id_rsa' },
    'the brain folder, which is not a detected skill': { skillPath: folder, path: 'welcome.md' },
    'a link inside the skill to a file outside it': {
      skillPath: skillDir,
      path: 'scripts/leak.sh',
    },
    'a listed file reached through a linked folder that leaves the skill': {
      skillPath: skillDir,
      path: 'references/id_rsa',
    },
  };
  for (const [what, query] of Object.entries(refused)) {
    const answer = await read(query);
    expect([what, answer.status]).toEqual([what, 404]);
    expect(JSON.stringify(answer.body)).not.toContain('PRIVATE KEY');
  }
  for (const query of [{}, { path: 'SKILL.md' }, { skillPath: skillDir }])
    expect((await read(query as Record<string, string>)).status).toBe(400);
}, 60_000);

const MOVED_SKILL = {
  'SKILL.md': '---\nname: notes\ndescription: Notes.\nmetadata:\n  team: docs\n---\n# Notes\n',
  'references/field notes.md': '# Reference\nCafé and 日本語\n',
};

async function importBrainSkill(
  hostUrl: string,
  name: string,
  files: Record<string, string>,
): Promise<void> {
  const imported = await postJson(`${hostUrl}/v1/brains/local/skills/import`, {
    source: `global:${name}`,
    skill: name,
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
  });
  const answer = (await imported.clone().json()) as { outcome?: string };
  expect(imported.status, JSON.stringify(answer)).toBe(answer.outcome === 'created' ? 201 : 200);
}

async function seedHomeSkill(
  home: string,
  name: string,
  files: Record<string, string | Buffer>,
): Promise<string> {
  const dir = join(home, '.claude/skills', name);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

async function copyIntoEditor(host: LocalFolderHost, folder: string, editor: string, name: string) {
  expect(await host.settleProjection(5_000)).toBe(true);
  await cp(join(folder, '.agents/skills', name), join(folder, editor, 'skills', name), {
    recursive: true,
  });
  await host.localBrain.files.reconcile();
  expect(await host.settleProjection(5_000)).toBe(true);
  const listed = await fetch(`${host.url}/v1/brains/local/skills/${name}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(((await listed.json()) as { hosts: string[] }).hosts).toContain(editor.slice(1));
}

async function readSkillBundle(
  where: string,
  scope: 'project' | 'global',
  name: string,
): Promise<Record<string, string> | 404> {
  const read =
    scope === 'project'
      ? await fetch(`${where}/v1/brains/local/skills/${name}?includeContent=true`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      : await deviceSkills(where, `/${name}?includeContent=true`);
  if (read.status === 404) return 404;
  expect(read.status).toBe(200);
  const { files } = (await read.json()) as { files: { path: string; text: string | null }[] };
  return Object.fromEntries(files.map((file) => [file.path, file.text ?? '<binary>']));
}

async function moveScope(
  hostUrl: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${hostUrl}/v1/local/skills/move-scope`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test('the folder host tells the app it serves skill moves itself', async () => {
  const { host } = await boot();
  const config = await fetch(`${host.url}/api/config`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(config.status).toBe(200);
  expect(await config.json()).toMatchObject({ serverSkillMoves: true });
});

test('a skill moves from the brain to the machine and back, every byte intact and the source removed', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await importBrainSkill(host.url, 'keep-project', {
    'SKILL.md': '---\nname: keep-project\ndescription: Keep.\n---\n# Keep\n',
  });
  await seedHomeSkill(home, 'keep-machine', {
    'SKILL.md': '---\nname: keep-machine\ndescription: Keep.\n---\n# Keep\n',
  });

  const toMachine = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([toMachine.status, await toMachine.json()]).toEqual([
    200,
    { path: null, droppedLocations: [] },
  ]);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toBe(404);
  expect(await readSkillBundle(home, 'global', 'notes')).toEqual(MOVED_SKILL);
  const machinePath = (await machineSkill(home, 'notes')).path as string;
  expect(await readFile(join(home, machinePath), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);

  const toBrain = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect([toBrain.status, await toBrain.json()]).toEqual([
    200,
    { path: '.agents/skills/notes', droppedLocations: [] },
  ]);
  expect(await readSkillBundle(home, 'global', 'notes')).toBe(404);
  expect(existsSync(join(home, machinePath))).toBe(false);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toEqual(MOVED_SKILL);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'],
  );
  expect(await readSkillBundle(host.url, 'project', 'keep-project')).not.toBe(404);
  expect(await readSkillBundle(home, 'global', 'keep-machine')).not.toBe(404);
}, 120_000);

test('a move into the brain credits the local person, or the agent named by the agent headers on their behalf, with or without a session ID', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await seedHomeSkill(home, 'notes', MOVED_SKILL);
  const versions = async () => {
    const metadata = await fetch(
      `${host.url}/v1/brains/local/documents/lookup?${new URLSearchParams({ path: '.agents/skills/notes/SKILL.md' })}`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(metadata.status).toBe(200);
    const { id } = (await metadata.json()) as { id: string };
    const listed = await fetch(
      `${host.url}/v1/brains/local/documents/${encodeURIComponent(id)}/versions`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(listed.status).toBe(200);
    return ((await listed.json()) as { items: Record<string, unknown>[] }).items;
  };

  const byPerson = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'global',
    toScope: 'brain',
  });
  expect(byPerson.status).toBe(200);
  const [personVersion] = await versions();
  const [personCredit] =
    (personVersion?.contributors as
      | { createdBy: { userId: string } | null; actor: unknown }[]
      | undefined) ?? [];
  const person = personCredit?.createdBy?.userId;
  expect(person).toEqual(expect.stringMatching(/^local-/));
  expect(personVersion?.contributors).toEqual([expect.objectContaining({ actor: null })]);

  expect(
    (await moveScope(host.url, { name: 'notes', fromScope: 'brain', toScope: 'global' })).status,
  ).toBe(200);
  const byAgent = await moveScope(
    host.url,
    { name: 'notes', fromScope: 'global', toScope: 'brain', summary: 'Bring notes in' },
    { 'openknowledge-session-id': 'move-agent', 'openknowledge-session-name': 'Mover' },
  );
  expect(byAgent.status).toBe(200);
  const [agentVersion] = await versions();
  expect(agentVersion).toMatchObject({
    contributors: [
      {
        createdBy: expect.objectContaining({ userId: person }),
        actor: { name: expect.any(String) },
      },
    ],
    summaries: ['Bring notes in'],
  });

  expect(
    (await moveScope(host.url, { name: 'notes', fromScope: 'brain', toScope: 'global' })).status,
  ).toBe(200);
  const byNamedAgent = await moveScope(
    host.url,
    { name: 'notes', fromScope: 'global', toScope: 'brain' },
    { 'openknowledge-session-name': 'Namer' },
  );
  expect(byNamedAgent.status).toBe(200);
  const [namedVersion] = await versions();
  expect(namedVersion?.contributors).toEqual([
    { createdBy: expect.objectContaining({ userId: person }), actor: { name: 'Namer' } },
  ]);
}, 120_000);

test('a move onto a skill of the same name at the destination is refused and changes nothing', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  const occupant = { 'SKILL.md': '---\nname: notes\ndescription: Other.\n---\n# Other\n' };
  await seedHomeSkill(home, 'notes', occupant);

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect(moved.status).toBe(409);
  expect(await moved.json()).toMatchObject({
    code: 'DOC_ALREADY_EXISTS',
    message: expect.stringMatching(/^A global skill named "notes" already exists\. /),
    data: { moveState: 'nothing_written', droppedLocations: [] },
  });
  expect(await readSkillBundle(host.url, 'project', 'notes')).toEqual(MOVED_SKILL);
  expect(await readSkillBundle(home, 'global', 'notes')).toEqual(occupant);
}, 120_000);

test('moving a skill that does not exist answers not found and writes nothing', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');

  const moved = await moveScope(host.url, {
    name: 'absent',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect(moved.status).toBe(404);
  expect(await moved.json()).toMatchObject({
    code: 'NOT_FOUND',
    message: 'Skill not found. Skill "absent" not found in global scope.',
    data: {
      moveState: 'nothing_written',
      droppedLocations: [],
    },
  });
  expect(await readSkillBundle(host.url, 'project', 'absent')).toBe(404);
  expect(existsSync(join(home, '.claude/skills/absent'))).toBe(false);
}, 120_000);

test('a move to a machine with no agent folder lands the skill in ~/.agents/skills', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await seedHomeSkill(home, 'notes', MOVED_SKILL);
  expect(
    (await moveScope(host.url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
  ).toBe(200);
  for (const dot of [
    '.claude',
    '.agents',
    '.cursor',
    '.codex',
    '.copilot',
    '.opencode',
    '.pi',
    '.gemini',
    '.lmstudio',
  ])
    await rm(join(home, dot), { recursive: true, force: true });

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([moved.status, await moved.json()]).toMatchObject([200, { path: null }]);
  expect(await readFile(join(home, '.agents/skills/notes/SKILL.md'), 'utf-8')).toBe(
    MOVED_SKILL['SKILL.md'],
  );
  expect(await readSkillBundle(host.url, 'project', 'notes')).toBe(404);
}, 120_000);

test('a machine skill with a binary companion moves into the brain with its bytes', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  const binary = Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]);
  const dir = await seedHomeSkill(home, 'notes', { ...MOVED_SKILL, 'logo.png': binary });

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect([moved.status, await moved.json()]).toEqual([
    200,
    { path: '.agents/skills/notes', droppedLocations: ['claude'] },
  ]);
  expect(await readSkillBundle(home, 'global', 'notes')).toBe(404);
  expect(existsSync(dir)).toBe(false);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toEqual({
    ...MOVED_SKILL,
    'logo.png': '<binary>',
  });
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, '.agents', 'skills', 'notes', 'logo.png'))).toEqual(binary);
}, 120_000);

type MoveFault =
  | 'import'
  | 'mismatch'
  | 'unreadable'
  | 'delete'
  | 'delete-second'
  | 'delete-then-differ'
  | 'delete-then-unreadable'
  | 'forget'
  | 'hold-after-import'
  | 'holding'
  | 'edit-source';

interface MoveFaults {
  current?: MoveFault;
  onImport?: () => Promise<void>;
  deletes?: number;
  heldPaths?: readonly string[];
}

const DELETE_THEN: Partial<Record<MoveFault, MoveFault>> = {
  'delete-then-differ': 'mismatch',
  'delete-then-unreadable': 'unreadable',
};

const OS_IGNORES_DIRECTORY_MODES = process.platform === 'win32' || process.getuid?.() === 0;

async function refusesWrites(dir: string): Promise<boolean> {
  const probe = join(dir, '.write-probe');
  try {
    await writeFile(probe, '');
  } catch {
    return true;
  }
  await rm(probe, { force: true });
  return false;
}

async function faultyMoveHost(fault: MoveFaults, seed?: (folder: string) => Promise<void>) {
  const { root, folder } = await sandbox();
  await seed?.(folder);
  const home = join(root, 'home');
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    configHomeDir: home,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  });
  const stores = brain.runtime.skillStores;
  if (stores === undefined) throw new Error('the folder project has no skill stores');
  const faultyStores: typeof stores = (writer) => {
    const store = stores(writer);
    const copies = store.copies;
    return {
      ...store,
      run: async (command, summary, preconditions) => {
        if (fault.current === 'import')
          return {
            kind: 'busy',
            error: { code: 'brain-busy', message: 'Injected busy store.', retryable: true },
          };
        if (fault.current === 'edit-source') await fault.onImport?.();
        const ran = await store.run(command, summary, preconditions);
        if (fault.current === 'hold-after-import') fault.current = 'holding';
        return ran;
      },
      paths: () =>
        fault.current === 'holding'
          ? [...store.paths(), ...(fault.heldPaths ?? [])]
          : store.paths(),
      catalog: new Proxy(store.catalog, {
        get(target, property) {
          if (property === 'readServedSkillFile' && fault.current === 'mismatch')
            return async (path: string) => {
              const read = await target.readServedSkillFile(path);
              return read && { ...read, text: `${read.text}!` };
            };
          if (property === 'readServedSkillFile' && fault.current === 'unreadable')
            return () => Promise.reject(new Error('Injected read failure.'));
          const value: unknown = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
      documents: {
        ...store.documents,
        deleteFolder: (path, summary) => {
          const then = fault.current === undefined ? undefined : DELETE_THEN[fault.current];
          if (then !== undefined) fault.current = then;
          fault.deletes = (fault.deletes ?? 0) + 1;
          return fault.current === 'delete' ||
            then !== undefined ||
            (fault.current === 'delete-second' && fault.deletes > 1)
            ? Promise.reject(new Error('Injected delete failure.'))
            : store.documents.deleteFolder(path, summary);
        },
      },
      ...(copies === undefined
        ? {}
        : {
            copies: {
              ...copies,
              forget: (name, folders) =>
                fault.current === 'forget'
                  ? Promise.reject(new Error('Injected copy bookkeeping failure.'))
                  : copies.forget(name, folders),
            },
          }),
    };
  };
  const api = createHostLocalApi({
    contentDir: folder,
    projectDir: folder,
    projectId: brain.brainId,
    principal: brain.localPrincipal,
    ...folderBrainOpens(brain),
    acpRegistry: new AcpRegistry({
      localDir: join(root, 'state', 'acp-registry'),
      log: getLogger('test'),
    }),
    runtime: { ...brain.runtime, skillStores: faultyStores },
    mutations: brain.mutations,
    homeDirOverride: home,
    machineSkills: createMachineSkillCatalog(home),
    brainDocumentId: () => undefined,
    ...(brain.localBrain.storage.skillImports === undefined
      ? {}
      : { skillImports: brain.localBrain.storage.skillImports }),
  });
  const server = createServer((request, response) => {
    void api.handle(request, response).then((handled) => {
      if (!handled) response.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP listener');
  closers.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await api.close();
    await brain.close();
  });
  const brainSkillMd = async (name: string) => {
    const [skill] = (await brain.runtime.application.skills?.listServedSkills({ name })) ?? [];
    if (skill === undefined) return undefined;
    return (await brain.runtime.application.skills?.readServedSkillFile(`${skill.path}/SKILL.md`))
      ?.text;
  };
  const brainHosts = async (name: string) => [
    ...((await brain.runtime.application.skills?.listServedSkills({ name }))?.flatMap(
      (skill) => skill.copies,
    ) ?? []),
    ...(brain.runtime.application.docRegistry.listSymlinks?.() ?? [])
      .map((link) => link.path)
      .filter((path) => path.endsWith(`/skills/${name}`)),
  ];
  const brainEntries = async (): Promise<Record<string, LockEntry>> => ({
    ...(await brain.localBrain.storage.skillImports?.read()),
  });
  return {
    url: `http://127.0.0.1:${address.port}`,
    home,
    folder,
    projectSkillMd: brainSkillMd,
    projectHosts: brainHosts,
    projectEntries: brainEntries,
  };
}

test.each([
  ['import', 'nothing_written', 'Injected busy store.'],
  ['mismatch', 'partially_applied', 'The copy in project scope does not match the original'],
] as const)(
  'a move into the brain that fails at %s keeps the machine skill (%s)',
  async (step, moveState, detail) => {
    const fault: MoveFaults = {};
    const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost(fault);
    const dir = await seedHomeSkill(home, 'notes', MOVED_SKILL);
    fault.current = step;

    const moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });
    fault.current = undefined;

    expect(moved.status).toBe(503);
    expect(await moved.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      message: expect.stringContaining(detail),
      data: { moveState, droppedLocations: [] },
    });
    expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);
    expect(await readFile(join(dir, 'references/field notes.md'), 'utf8')).toBe(
      MOVED_SKILL['references/field notes.md'],
    );
    expect(await brainSkillMd('notes')).toBe(
      moveState === 'partially_applied' ? MOVED_SKILL['SKILL.md'] : undefined,
    );
  },
  120_000,
);

test('a move out of the brain whose source removal fails leaves both complete copies', async () => {
  const fault: MoveFaults = {};
  const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost(fault);
  const dir = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  expect(
    (await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
  ).toBe(200);
  expect(existsSync(dir)).toBe(false);
  fault.current = 'delete';

  const moved = await moveScope(url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
  fault.current = undefined;

  expect(moved.status).toBe(503);
  const body = await moved.json();
  expect(body).toMatchObject({
    code: 'STORAGE_ERROR',
    message: expect.stringMatching(
      /^Failed to move skill \(source removal failed\); destination copy retained\. /,
    ),
    data: {
      moveState: 'destination_retained',
      sourceState: 'intact',
      droppedLocations: [],
    },
  });
  expect(body.message).toContain('"notes" is unchanged in project scope');
  expect(await brainSkillMd('notes')).toBe(MOVED_SKILL['SKILL.md']);
  const [machineCopy] = (await readdir(join(home), { recursive: true })).filter((path) =>
    path.endsWith(join('notes', 'SKILL.md')),
  );
  if (machineCopy === undefined) throw new Error('the machine copy is missing');
  expect(await readFile(join(home, machineCopy), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);
}, 120_000);

test('a move whose source changes while it runs leaves the changed source in place', async () => {
  const fault: MoveFaults = {};
  const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost(fault);
  const dir = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  const edited = `${MOVED_SKILL['SKILL.md']}Edited during the move.\n`;
  fault.onImport = () => writeFile(join(dir, 'SKILL.md'), edited);
  fault.current = 'edit-source';

  const moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });
  fault.current = undefined;

  expect(moved.status).toBe(503);
  expect(await moved.json()).toMatchObject({
    code: 'STORAGE_ERROR',
    message: expect.stringContaining('The original in global scope changed during the move'),
    data: { moveState: 'partially_applied' },
  });
  expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe(edited);
  expect(await brainSkillMd('notes')).toBe(MOVED_SKILL['SKILL.md']);
}, 120_000);

test('a move whose follow-up fails after the source is removed succeeds with a warning', async () => {
  const fault: MoveFaults = {};
  const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost(fault);
  await seedHomeSkill(home, 'notes', MOVED_SKILL);
  expect(
    (await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
  ).toBe(200);
  fault.current = 'forget';

  const moved = await moveScope(url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
  fault.current = undefined;

  expect([moved.status, await moved.json()]).toEqual([
    200,
    {
      path: null,
      droppedLocations: [],
      warnings: [
        {
          code: 'skill_move_cleanup_failed',
          detail:
            "The skill moved, but updating its copies in the brain's editor folders failed after the original was removed.",
        },
      ],
    },
  ]);
  expect(await brainSkillMd('notes')).toBeUndefined();
  expect(await readFile(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'],
  );
}, 120_000);

test.skipIf(OS_IGNORES_DIRECTORY_MODES)(
  'a move out of the machine whose source removal fails keeps the machine skill whole',
  async () => {
    const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost({});
    const dir = await seedHomeSkill(home, 'notes', MOVED_SKILL);
    const skillsRoot = join(home, '.claude/skills');
    await chmod(skillsRoot, 0o555);
    let moved: Response;
    try {
      expect(await refusesWrites(skillsRoot), 'the skills folder still accepts writes').toBe(true);
      moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });
    } finally {
      await chmod(skillsRoot, 0o755);
    }

    expect(moved.status).toBe(503);
    expect(await moved.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { moveState: 'destination_retained', sourceState: 'intact', droppedLocations: [] },
    });
    expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);
    expect(await readFile(join(dir, 'references/field notes.md'), 'utf8')).toBe(
      MOVED_SKILL['references/field notes.md'],
    );
    expect(await brainSkillMd('notes')).toBe(MOVED_SKILL['SKILL.md']);
  },
  120_000,
);

test.skipIf(OS_IGNORES_DIRECTORY_MODES)(
  'a move onto the machine whose import fails writes nothing and keeps the brain skill',
  async () => {
    const fault: MoveFaults = {};
    const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost(fault);
    await seedHomeSkill(home, 'notes', MOVED_SKILL);
    expect(
      (await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
    ).toBe(200);
    const skillsRoot = join(home, '.agents/skills');
    await mkdir(skillsRoot, { recursive: true });
    await chmod(skillsRoot, 0o555);
    let moved: Response;
    try {
      expect(await refusesWrites(skillsRoot), 'the skills folder still accepts writes').toBe(true);
      moved = await moveScope(url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
    } finally {
      await chmod(skillsRoot, 0o755);
    }

    expect(moved.status).toBe(503);
    expect(await moved.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { moveState: 'nothing_written', droppedLocations: [] },
    });
    expect(await brainSkillMd('notes')).toBe(MOVED_SKILL['SKILL.md']);
    expect(existsSync(join(skillsRoot, 'notes'))).toBe(false);
  },
  120_000,
);

test('a brain skill removed from only some of its folders reports what it lost', async () => {
  const fault: MoveFaults = {};
  const {
    url,
    home,
    folder,
    projectHosts: brainHosts,
  } = await faultyMoveHost(fault, async (folder) => {
    for (const root of ['.agents/skills', '.claude/skills'])
      for (const [path, text] of Object.entries(MOVED_SKILL)) {
        await mkdir(dirname(join(folder, root, 'notes', path)), { recursive: true });
        await writeFile(join(folder, root, 'notes', path), text);
      }
  });
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  const before = await brainHosts('notes');
  expect(before).toHaveLength(2);
  fault.current = 'delete-second';

  const moved = await moveScope(url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
  fault.current = undefined;

  const kept = await brainHosts('notes');
  expect(kept).toHaveLength(1);
  const lost = before
    .filter((copy) => !kept.includes(copy))
    .map((copy) => copy.split('/')[0]?.slice(1));
  expect(moved.status).toBe(503);
  expect(await moved.json()).toMatchObject({
    code: 'STORAGE_ERROR',
    message: expect.stringContaining(`after it was removed for ${lost.join(', ')}`),
    data: {
      moveState: 'destination_retained',
      sourceState: 'lossy',
      droppedLocations: lost,
    },
  });
  expect(existsSync(join(folder, kept[0] ?? '', 'SKILL.md'))).toBe(true);
}, 120_000);

test.each([
  ['delete-then-differ', 'lossy', 'no longer matches the version that was copied'],
  ['delete-then-unreadable', 'unknown', 'could not be read to check what remains'],
] as const)(
  'a source removal that fails and leaves nothing removed (%s) is reported as %s, never as a partial removal',
  async (step, sourceState, detail) => {
    const fault: MoveFaults = {};
    const { url, home, projectHosts: brainHosts } = await faultyMoveHost(fault);
    await seedHomeSkill(home, 'notes', MOVED_SKILL);
    expect(
      (await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
    ).toBe(200);
    const before = await brainHosts('notes');
    fault.current = step;

    const moved = await moveScope(url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
    fault.current = undefined;

    const body = await moved.json();
    expect(moved.status).toBe(503);
    expect(body).toMatchObject({
      code: 'STORAGE_ERROR',
      message: expect.stringContaining(detail),
      data: {
        moveState: 'destination_retained',
        sourceState,
        droppedLocations: [],
      },
    });
    expect(body.message).not.toContain('after it was removed');
    expect(await brainHosts('notes')).toEqual(before);
  },
  120_000,
);

test('a machine skill whose editor copies differ is refused and every copy is kept', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  const claude = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  const other = join(home, '.agents/skills/notes');
  await mkdir(other, { recursive: true });
  const differing = "---\nname: notes\ndescription: Another editor's copy.\n---\n# Other\n";
  await writeFile(join(other, 'SKILL.md'), differing);

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect(moved.status).toBe(409);
  expect(await moved.json()).toMatchObject({
    code: 'CONCURRENT_OVERWRITE_REFUSED',
    message: expect.stringMatching(/^Copies of "notes" differ between editors\. /),
    data: { moveState: 'nothing_written', droppedLocations: [] },
  });
  expect(await readFile(join(claude, 'SKILL.md'), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);
  expect(await readFile(join(other, 'SKILL.md'), 'utf8')).toBe(differing);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toBe(404);
}, 120_000);

test('a move never removes an unreadable folder of the same name in another editor', async () => {
  const { url, home, projectSkillMd: brainSkillMd } = await faultyMoveHost({});
  const dir = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  const stray = join(home, '.cursor/skills/notes');
  await mkdir(stray, { recursive: true });
  await writeFile(join(stray, 'draft.txt'), 'not a skill yet\n');

  const moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });
  const body = await moved.json();

  expect(moved.status).toBe(503);
  expect(body).toMatchObject({
    code: 'STORAGE_ERROR',
    data: {
      moveState: 'destination_retained',
      sourceState: 'intact',
      droppedLocations: [],
    },
  });
  expect(body.message).toMatch(
    / The original was not removed because the cursor skill folder is named "notes" but could not be verified as a copy of it\. "notes" is unchanged in global scope, so nothing was lost\. To finish the move, make the cursor skill folder readable if it holds a copy of "notes", or move it aside if it does not; then remove the copy in project scope and move the skill again\.$/,
  );
  expect(body.message).not.toContain('Remove the copy before retrying');
  expect(await readFile(join(stray, 'draft.txt'), 'utf8')).toBe('not a skill yet\n');
  expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toBe(MOVED_SKILL['SKILL.md']);
  expect(await brainSkillMd('notes')).toBe(MOVED_SKILL['SKILL.md']);
}, 120_000);

test('a machine skill with identical editor copies moves into the brain as one skill in .agents and reports the editors it left', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  const claude = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  const cursor = join(home, '.cursor/skills/notes');
  await cp(claude, cursor, { recursive: true });

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect([moved.status, await moved.json()]).toEqual([
    200,
    {
      path: '.agents/skills/notes',
      droppedLocations: ['claude', 'cursor'],
    },
  ]);
  expect(existsSync(claude)).toBe(false);
  expect(existsSync(cursor)).toBe(false);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toEqual(MOVED_SKILL);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'],
  );
  for (const editor of ['.claude', '.cursor'])
    expect(existsSync(join(folder, editor, 'skills/notes'))).toBe(false);
}, 120_000);

const ACME = 'https://github.com/acme/skills';

type LockEntry = { source: string; localHash?: string; baselineRef?: string };

async function lockEntries(base: string): Promise<Record<string, LockEntry>> {
  const path = join(base, '.openknowledge', 'skills-lock.json');
  if (!existsSync(path)) return {};
  return (JSON.parse(await readFile(path, 'utf8')) as { skills: Record<string, LockEntry> }).skills;
}

function brainRecords(host: LocalFolderHost) {
  const records = host.localBrain.storage.skillImports;
  if (records === undefined) throw new Error('the folder host keeps no skill import records');
  return records;
}

async function brainEntries(host: LocalFolderHost): Promise<Record<string, LockEntry>> {
  return { ...(await brainRecords(host).read()) };
}

test('a skill moved under a new name lands under that name with its SKILL.md renamed, and no copy keeps the old name', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);

  const moved = await moveScope(host.url, {
    name: 'notes',
    toName: 'field-notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([moved.status, await moved.json()]).toEqual([200, { path: null, droppedLocations: [] }]);
  expect(await readSkillBundle(home, 'global', 'field-notes')).toEqual({
    ...MOVED_SKILL,
    'SKILL.md': MOVED_SKILL['SKILL.md'].replace('name: notes', 'name: field-notes'),
  });
  expect(await readSkillBundle(home, 'global', 'notes')).toBe(404);
  expect(await readSkillBundle(host.url, 'project', 'notes')).toBe(404);
}, 120_000);

test('a skill with editor copies moved under a new name lands only in .agents under that name, in both directions', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await copyIntoEditor(host, folder, '.cursor', 'notes');

  const toMachine = await moveScope(host.url, {
    name: 'notes',
    toName: 'field-notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([toMachine.status, await toMachine.json()]).toEqual([
    200,
    { path: null, droppedLocations: ['cursor'] },
  ]);
  expect(await readFile(join(home, '.agents/skills/field-notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'].replace('name: notes', 'name: field-notes'),
  );
  for (const editor of ['.agents', '.cursor']) {
    expect(existsSync(join(home, editor, 'skills/notes'))).toBe(false);
  }
  expect(existsSync(join(home, '.cursor/skills/field-notes'))).toBe(false);

  const toBrain = await moveScope(host.url, {
    name: 'field-notes',
    toName: 'trail-notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect([toBrain.status, await toBrain.json()]).toEqual([
    200,
    { path: '.agents/skills/trail-notes', droppedLocations: [] },
  ]);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, '.agents/skills/trail-notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'].replace('name: notes', 'name: trail-notes'),
  );
  expect(existsSync(join(folder, '.cursor/skills/trail-notes'))).toBe(false);
  for (const editor of ['.agents', '.cursor']) {
    for (const old of ['notes', 'field-notes'])
      expect(existsSync(join(folder, editor, 'skills', old))).toBe(false);
    expect(existsSync(join(home, editor, 'skills/field-notes'))).toBe(false);
  }
}, 120_000);

test("a move carries an imported skill's lock entry to the other scope, unmodified there and revertable in the brain", async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await brainRecords(host).change(() => ({
    notes: {
      source: ACME,
      contentHash: 'upstream-hash',
      localHash: 'pre-move-local-hash',
      baselineRef: 'a.before-the-move',
      importedAt: '2026-07-29T12:00:00.000Z',
    },
  }));

  expect(
    (await moveScope(host.url, { name: 'notes', fromScope: 'brain', toScope: 'global' })).status,
  ).toBe(200);

  const global = (await lockEntries(home)).notes;
  expect(global).toMatchObject({ source: ACME, contentHash: 'upstream-hash' });
  expect(global?.localHash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
  expect(global).not.toHaveProperty('baselineRef');
  expect((await brainEntries(host)).notes).toBeUndefined();
  const machineRow = await machineSkill(home, 'notes');
  expect(machineRow).toMatchObject({ origin: { source: ACME }, modified: false });

  expect(
    (await moveScope(host.url, { name: 'notes', fromScope: 'global', toScope: 'brain' })).status,
  ).toBe(200);

  const brain = (await brainEntries(host)).notes;
  expect(brain).toMatchObject({ source: ACME, contentHash: 'upstream-hash' });
  expect(brain?.localHash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
  expect(brain?.baselineRef).toEqual(expect.any(String));
  expect(brain?.baselineRef).not.toBe('a.before-the-move');
  expect((await lockEntries(home)).notes).toBeUndefined();
  const listed = await fetch(`${host.url}/v1/brains/local/skills`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(listed.status).toBe(200);
  const { items } = (await listed.json()) as { items: Record<string, unknown>[] };
  const brainRow = items.find((skill) => skill.name === 'notes');
  expect(brainRow).toMatchObject({ origin: { source: ACME }, revertable: true, modified: false });
}, 120_000);

test('a locked skill moved under a new name keeps its recorded source under that name only, unmodified in both scopes', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  const machineNotes = await seedHomeSkill(home, 'notes', {
    'SKILL.md': '---\nname: notes\ndescription: Already on the machine.\n---\n# Machine notes\n',
  });
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await brainRecords(host).change(() => ({
    notes: {
      source: ACME,
      contentHash: 'upstream-hash',
      localHash: 'pre-move-local-hash',
      importedAt: '2026-07-29T12:00:00.000Z',
    },
  }));

  const toMachine = await moveScope(host.url, {
    name: 'notes',
    toName: 'field-notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect(toMachine.status, await toMachine.clone().text()).toBe(200);
  expect(Object.keys(await lockEntries(home))).toEqual(['field-notes']);
  expect(await brainEntries(host)).toEqual({});
  const machineRow = await machineSkill(home, 'field-notes');
  expect(machineRow).toMatchObject({ origin: { source: ACME }, modified: false });
  expect(await readFile(join(machineNotes, 'SKILL.md'), 'utf8')).toContain('# Machine notes');

  const toBrain = await moveScope(host.url, {
    name: 'field-notes',
    toName: 'trail-notes',
    fromScope: 'global',
    toScope: 'brain',
  });

  expect(toBrain.status, await toBrain.clone().text()).toBe(200);
  expect(await lockEntries(home)).toEqual({});
  expect(Object.keys(await brainEntries(host))).toEqual(['trail-notes']);
  expect((await brainEntries(host))['trail-notes']?.baselineRef).toEqual(expect.any(String));
  const listed = await fetch(`${host.url}/v1/brains/local/skills`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(listed.status).toBe(200);
  const { items } = (await listed.json()) as { items: Record<string, unknown>[] };
  const brainRow = items.find((skill) => skill.name === 'trail-notes');
  expect(brainRow).toMatchObject({ origin: { source: ACME }, revertable: true, modified: false });
}, 120_000);

test('a move whose destination skills-lock.json cannot be read still moves the skill, and names the entry it could not move', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await copyIntoEditor(host, folder, '.cursor', 'notes');
  await brainRecords(host).change(() => ({
    notes: {
      source: ACME,
      contentHash: 'upstream-hash',
      importedAt: '2026-07-29T12:00:00.000Z',
    },
  }));
  await mkdir(join(home, '.openknowledge'), { recursive: true });
  await writeFile(join(home, '.openknowledge', 'skills-lock.json'), '{ not a lock');

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([moved.status, await moved.json()]).toEqual([
    200,
    {
      path: null,
      droppedLocations: ['cursor'],
      warnings: [
        {
          code: 'skill_import_record_not_moved',
          detail: expect.stringMatching(
            /^The skill moved to global, but its import record could not be moved with it \(Refusing to rewrite .+: its contents are not a skills lock this server understands\)\. A stale record may remain under its old name\.$/,
          ),
        },
      ],
    },
  ]);
  expect(await readFile(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(
    MOVED_SKILL['SKILL.md'],
  );
  expect((await brainEntries(host)).notes).toMatchObject({ source: ACME });
}, 120_000);

test('a move into the brain records the installed version and links no editor', async () => {
  const fault: MoveFaults = {};
  const {
    url,
    home,
    projectEntries: brainEntries,
    projectHosts: brainHosts,
  } = await faultyMoveHost(fault);
  await seedHomeSkill(home, 'notes', MOVED_SKILL);
  await mkdir(join(home, '.openknowledge'), { recursive: true });
  await writeFile(
    join(home, '.openknowledge', 'skills-lock.json'),
    JSON.stringify({
      schema: 1,
      skills: {
        notes: {
          source: ACME,
          contentHash: 'upstream-hash',
          importedAt: '2026-07-29T12:00:00.000Z',
        },
      },
    }),
  );

  const moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });

  expect([moved.status, await moved.json()]).toEqual([
    200,
    {
      path: '.agents/skills/notes',
      droppedLocations: ['claude'],
    },
  ]);
  expect(await brainHosts('notes')).toEqual(['.agents/skills/notes']);
  const entry = (await brainEntries()).notes;
  expect(entry).toMatchObject({
    source: ACME,
    localHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(entry?.baselineRef).toEqual(expect.any(String));
}, 120_000);

test.each([
  { held: 'no entry', homeLock: undefined },
  {
    held: 'a stale entry',
    homeLock: {
      schema: 1,
      skills: {
        notes: {
          source: 'https://github.com/acme/old-skills',
          contentHash: 'stale-hash',
          localHash: 'stale-local-hash',
          importedAt: '2026-07-01T12:00:00.000Z',
        },
      },
    },
  },
])(
  'a move whose old lock entry cannot be removed still refreshes the moved entry where the machine lock held $held under that name, and says the old one remains',
  async ({ homeLock }) => {
    const { host, folder } = await boot();
    const home = join(folder, '..', 'home');
    await mkdir(join(home, '.claude/skills'), { recursive: true });
    if (homeLock !== undefined) {
      await mkdir(join(home, '.openknowledge'), { recursive: true });
      await writeFile(join(home, '.openknowledge', 'skills-lock.json'), JSON.stringify(homeLock));
    }
    await importBrainSkill(host.url, 'notes', MOVED_SKILL);
    const records = brainRecords(host);
    await records.change(() => ({
      notes: {
        source: ACME,
        contentHash: 'upstream-hash',
        localHash: 'pre-move-local-hash',
        importedAt: '2026-07-29T12:00:00.000Z',
        baselineRef: '0123456789abcdef0123456789abcdef01234567',
      },
    }));
    const removal = vi
      .spyOn(records, 'change')
      .mockRejectedValueOnce(new Error('injected record removal failure'));
    let moved: Response;
    try {
      moved = await moveScope(host.url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
    } finally {
      removal.mockRestore();
    }

    expect(moved.status, await moved.clone().text()).toBe(200);
    expect((await moved.json()).warnings).toEqual([
      {
        code: 'skill_import_record_not_removed',
        detail: expect.stringMatching(
          /^The skill's import record moved to global, but its old project record could not be removed \(injected record removal failure\)\. A stale record may remain under its old name\.$/,
        ),
      },
    ]);
    const global = (await lockEntries(home)).notes;
    expect(global).toMatchObject({ source: ACME, contentHash: 'upstream-hash' });
    expect(global).not.toHaveProperty('baselineRef');
    expect(global?.localHash).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
    expect((await brainEntries(host)).notes).toMatchObject({ source: ACME });
    const machineRow = await machineSkill(home, 'notes');
    expect(machineRow).toMatchObject({ origin: { source: ACME }, modified: false });
  },
  120_000,
);

test.skipIf(OS_IGNORES_DIRECTORY_MODES)(
  'a move whose entry the machine lock refuses keeps the stale machine entry under that name, and says the entry could not be moved',
  async () => {
    const { host, folder } = await boot();
    const home = join(folder, '..', 'home');
    const machineState = join(home, '.openknowledge');
    await mkdir(join(home, '.claude/skills'), { recursive: true });
    await mkdir(join(machineState, 'local'), { recursive: true });
    const stale = {
      source: 'https://github.com/acme/old-skills',
      contentHash: 'stale-hash',
      localHash: 'stale-local-hash',
      importedAt: '2026-07-01T12:00:00.000Z',
    };
    await writeFile(
      join(machineState, 'skills-lock.json'),
      JSON.stringify({ schema: 1, skills: { notes: stale } }),
    );
    await importBrainSkill(host.url, 'notes', MOVED_SKILL);
    await brainRecords(host).change(() => ({
      notes: {
        source: ACME,
        contentHash: 'upstream-hash',
        localHash: 'pre-move-local-hash',
        importedAt: '2026-07-29T12:00:00.000Z',
      },
    }));
    await chmod(machineState, 0o555);
    let moved: Response;
    try {
      expect(
        await refusesWrites(machineState),
        'the machine state folder still accepts writes',
      ).toBe(true);
      moved = await moveScope(host.url, { name: 'notes', fromScope: 'brain', toScope: 'global' });
    } finally {
      await chmod(machineState, 0o755);
    }

    expect(moved.status, await moved.clone().text()).toBe(200);
    expect((await moved.json()).warnings).toEqual([
      {
        code: 'skill_import_record_not_moved',
        detail: expect.stringMatching(
          /^The skill moved to global, but its import record could not be moved with it \(.+\)\. A stale record may remain under its old name\.$/,
        ),
      },
    ]);
    expect((await lockEntries(home)).notes).toEqual(stale);
    expect((await brainEntries(host)).notes).toMatchObject({
      source: ACME,
      localHash: 'pre-move-local-hash',
    });
  },
  120_000,
);

test('a move to global leaves an editor folder that holds something else under that name alone', async () => {
  const { host, folder } = await boot();
  const home = join(folder, '..', 'home');
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await mkdir(join(home, '.cursor/skills/notes'), { recursive: true });
  await writeFile(join(home, '.cursor/skills/notes/keep.md'), '# Not this skill\n');
  await importBrainSkill(host.url, 'notes', MOVED_SKILL);
  await copyIntoEditor(host, folder, '.cursor', 'notes');

  const moved = await moveScope(host.url, {
    name: 'notes',
    fromScope: 'brain',
    toScope: 'global',
  });

  expect([moved.status, await moved.json()]).toEqual([
    200,
    { path: null, droppedLocations: ['cursor'] },
  ]);
  expect(await readdir(join(home, '.cursor/skills/notes'))).toEqual(['keep.md']);
}, 120_000);

test('a move into the brain leaves an editor folder the store holds something else in alone', async () => {
  const fault: MoveFaults = { heldPaths: ['.cursor/skills/notes/keep.md'] };
  const { url, home, projectHosts: brainHosts } = await faultyMoveHost(fault);
  const claude = await seedHomeSkill(home, 'notes', MOVED_SKILL);
  await cp(claude, join(home, '.cursor/skills/notes'), { recursive: true });
  fault.current = 'hold-after-import';

  const moved = await moveScope(url, { name: 'notes', fromScope: 'global', toScope: 'brain' });
  fault.current = undefined;

  expect([moved.status, await moved.json()]).toEqual([
    200,
    {
      path: '.agents/skills/notes',
      droppedLocations: ['claude', 'cursor'],
    },
  ]);
  expect(await brainHosts('notes')).toEqual(['.agents/skills/notes']);
}, 120_000);

test('skills.sh registry reads are served at /v1/skill-registry as account reads', async () => {
  const { host } = await boot();
  const nativeFetch = globalThis.fetch;
  const outbound: string[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(host.url)) return nativeFetch(input, init);
    outbound.push(url);
    return Promise.reject(new TypeError('fetch failed'));
  });
  try {
    const popular = await fetch(`${host.url}/v1/skill-registry?limit=5`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(popular.status).toBe(503);
    expect(await popular.json()).toMatchObject({ code: 'REGISTRY_UNREACHABLE' });
    expect(outbound).not.toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('registry search on a folder host falls back to a GitHub topic search while skills.sh is down', async () => {
  const { host } = await boot();
  const nativeFetch = globalThis.fetch;
  let gitHub = (): Response =>
    Response.json({ items: [{ full_name: 'acme/review-kit', name: 'review-kit' }] });
  const mcp = await connectFetchMcpClient(`${host.url}/brain-mcp`, nativeFetch);
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(host.url)) return nativeFetch(input, init);
    if (url.startsWith('https://api.github.com/')) return Promise.resolve(gitHub());
    return Promise.resolve(new Response('upstream down', { status: 503 }));
  });
  const mcpSearch = () =>
    mcp.callTool({
      name: 'skill_registry',
      arguments: { op: { kind: 'search', query: 'review' } },
    });
  try {
    const v1 = await fetch(`${host.url}/v1/skill-registry/search?query=review`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(v1.status).toBe(200);
    expect(await v1.json()).toMatchObject({
      degraded: true,
      items: [{ source: 'acme/review-kit', name: 'review-kit', installs: null }],
    });
    const viaMcp = await mcpSearch();
    expect(viaMcp.isError, JSON.stringify(viaMcp)).not.toBe(true);
    expect(viaMcp.structuredContent).toMatchObject({
      degraded: true,
      items: [{ source: 'acme/review-kit', name: 'review-kit' }],
    });

    gitHub = () => new Response('{"message":"API rate limit exceeded"}', { status: 403 });
    const refusedViaMcp = await mcpSearch();
    expect(refusedViaMcp.isError).toBe(true);
    expect(refusedViaMcp.structuredContent).toMatchObject({
      error: { code: 'registry-unreachable' },
    });
    const account = await fetch(`${host.url}/v1/skill-registry/search?query=review`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(account.status).toBe(503);
    expect(await account.json()).toMatchObject({ code: 'REGISTRY_UNREACHABLE' });
  } finally {
    vi.unstubAllGlobals();
    await mcp.close();
  }
});

test('the machine families are served', async () => {
  const { host } = await boot();
  const catalog = await fetch(`${host.url}/v1/local/agents/catalog`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const catalogBody = (await catalog.json()) as Record<string, unknown>;
  expect(catalogBody).toMatchObject({ agents: [{ id: 'gemini', name: 'Gemini CLI' }] });
  const installed = await fetch(`${host.url}/v1/local/agents/installed`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(installed.status).toBe(200);
}, 120_000);

test('the machine options reach the handlers', async () => {
  const { host } = await boot({
    machine: {
      agentIntegrations: {
        execute: () => ({ action: 'written' }),
        probe: () => ({ state: 'absent' }),
      },
    },
  });
  const apply = await fetch(`${host.url}/v1/local/agents/apply-integrations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({
      intents: [{ satisfierId: 'claude/mcp/project/config-entry', desired: 'present' }],
    }),
  });
  expect(apply.status).toBe(200);
  expect(await apply.json()).toMatchObject({
    actions: [{ satisfierId: 'claude/mcp/project/config-entry', action: 'written' }],
  });
}, 30_000);

test("a local API built on a gate other than the brain's refuses to compose", async () => {
  const { root, folder } = await sandbox();
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    configHomeDir: join(root, 'home'),
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  });
  try {
    expect(() =>
      createHostLocalApi({
        contentDir: folder,
        projectDir: folder,
        projectId: brain.brainId,
        principal: brain.localPrincipal,
        ...folderBrainOpens(brain),
        acpRegistry: new AcpRegistry({
          localDir: join(root, 'state', 'acp-registry'),
          log: getLogger('test'),
        }),
        runtime: brain.runtime,
        mutations: createMutationGate({ runWithinWriteWaitBudget: (write) => write() }),
        homeDirOverride: join(root, 'home'),
        machineSkills: createMachineSkillCatalog(join(root, 'home')),
        brainDocumentId: () => undefined,
      }),
    ).toThrow(/served without localCallSemantics on this server's mutation gate/);
  } finally {
    await brain.close();
  }
});

test('serving a folder brain closes its local API after the listener and before the brain', async () => {
  const { root, folder } = await sandbox();
  const closes: string[] = [];
  const served = await serveNodeBrain<LocalFolderBrain>({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    lockDir: getLocalDir(folder),
    releaseLock: () => undefined,
    start: async () => {
      const brain = await startLocalFolderBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        configHomeDir: join(root, 'home'),
        contentDir: folder,
        stateRoot: join(root, 'state'),
        authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      });
      return {
        ...brain,
        close: async () => {
          closes.push('project');
          await brain.close();
        },
      };
    },
    createLocalApi: (brain) => {
      const api = createHostLocalApi({
        contentDir: folder,
        projectDir: folder,
        projectId: brain.brainId,
        principal: brain.localPrincipal,
        ...folderBrainOpens(brain),
        acpRegistry: new AcpRegistry({
          localDir: join(root, 'state', 'acp-registry'),
          log: getLogger('test'),
        }),
        runtime: brain.runtime,
        mutations: brain.mutations,
        homeDirOverride: join(root, 'home'),
        machineSkills: createMachineSkillCatalog(join(root, 'home')),
        brainDocumentId: () => undefined,
      });
      return {
        ...api,
        close: async () => {
          closes.push('local-api');
          await api.close();
        },
      };
    },
  });
  const closeListener = served.httpServer.close.bind(served.httpServer);
  served.httpServer.close = ((callback?: (error?: Error) => void) => {
    closes.push('listener');
    return closeListener(callback);
  }) as typeof served.httpServer.close;

  await served.close();

  expect(closes).toEqual(['listener', 'local-api', 'project']);
});

test('a local API drain that never settles times out and the shutdown continues', {
  timeout: 5_000,
}, async () => {
  const { root, folder } = await sandbox();
  const closes: string[] = [];
  const served = await serveNodeBrain<LocalFolderBrain>({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    lockDir: getLocalDir(folder),
    releaseLock: () => undefined,
    shutdownTimeoutMs: 50,
    start: async () => {
      const brain = await startLocalFolderBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        configHomeDir: join(root, 'home'),
        contentDir: folder,
        stateRoot: join(root, 'state'),
        authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      });
      return {
        ...brain,
        close: async () => {
          closes.push('project');
          await brain.close();
        },
      };
    },
    createLocalApi: (brain) => ({
      ...createHostLocalApi({
        contentDir: folder,
        projectDir: folder,
        projectId: brain.brainId,
        principal: brain.localPrincipal,
        ...folderBrainOpens(brain),
        acpRegistry: new AcpRegistry({
          localDir: join(root, 'state', 'acp-registry'),
          log: getLogger('test'),
        }),
        runtime: brain.runtime,
        mutations: brain.mutations,
        homeDirOverride: join(root, 'home'),
        machineSkills: createMachineSkillCatalog(join(root, 'home')),
        brainDocumentId: () => undefined,
      }),
      close: () =>
        new Promise<void>(() => {
          closes.push('local-api');
        }),
    }),
  });
  const closeListener = served.httpServer.close.bind(served.httpServer);
  served.httpServer.close = ((callback?: (error?: Error) => void) => {
    closes.push('listener');
    return closeListener(callback);
  }) as typeof served.httpServer.close;

  let failure: unknown;
  await served.close().catch((error: unknown) => {
    failure = error;
  });

  expect(isShutdownTimeout(failure)).toBe(true);
  expect(closes).toEqual(['listener', 'local-api', 'project']);
});

test('the folder host serves document notice and refresh V1 envelopes', async () => {
  const { host } = await boot();
  const brain = await fetch(`${host.url}/v1/brains/local`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(brain.status).toBe(200);
  const missingMethod = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });
  expect(missingMethod.status).toBe(404);
  const foreign = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli', Origin: 'https://site.example.com' },
  });
  expect(foreign.status).toBe(403);

  const observed: { label: string; status: number; contentType: string | null; body: unknown }[] =
    [];
  const request = async (label: string, route: string, body?: unknown) => {
    const response = await fetch(`${host.url}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    observed.push({
      label,
      status: response.status,
      contentType: response.headers.get('content-type'),
      body: await json(response),
    });
  };
  await request('list', '/v1/local/doc-notices');
  await request('dismiss', '/v1/local/doc-notices/dismiss', {
    path: 'welcome.md',
    id: 'missing-notice',
  });
  await request('dismiss-invalid', '/v1/local/doc-notices/dismiss', { path: 'welcome.md' });
  await request('refresh', '/v1/local/documents/refresh', { paths: ['welcome.md'] });
  await request('refresh-invalid', '/v1/local/documents/refresh', { paths: [] });
  expect(observed).toMatchObject([
    {
      label: 'list',
      status: 200,
      contentType: 'application/json',
      body: { items: [], nextCursor: null },
    },
    { label: 'dismiss', status: 200, contentType: 'application/json', body: { dismissed: false } },
    {
      label: 'dismiss-invalid',
      status: 400,
      contentType: 'application/json',
      body: { code: 'BAD_REQUEST' },
    },
    {
      label: 'refresh',
      status: 200,
      contentType: 'application/json',
      body: { found: 0 },
    },
    {
      label: 'refresh-invalid',
      status: 400,
      contentType: 'application/json',
      body: { code: 'BAD_REQUEST' },
    },
  ]);
});

test('an unreadable projected file raises a dismissible document notice', async () => {
  const { host, folder } = await boot();
  await host.opening;
  const invalid = Uint8Array.from([0xff, 0xfe]);
  await writeFile(join(folder, 'welcome.md'), invalid);
  const pass = await host.localBrain.files.reconcile();
  expect(pass.unreadable).toContain('welcome.md');

  const listed = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const listing = await json(listed);
  expect({ status: listed.status, body: listing }).toMatchObject({
    status: 200,
    body: {
      items: [{ path: 'welcome.md', file: 'welcome.md', kind: 'save_held', cause: 'not_utf8' }],
    },
  });
  const notices = (listing as { items: { id: string }[] }).items;
  const alternate = await fetch(`${host.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'welcome.md', id: `0${notices[0].id}` }),
  });
  expect({ status: alternate.status, body: await json(alternate) }).toEqual({
    status: 200,
    body: { dismissed: false },
  });
  const dismissed = await fetch(`${host.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'welcome.md', id: notices[0].id }),
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });
  const empty = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: empty.status, body: await json(empty) }).toEqual({
    status: 200,
    body: { items: [], nextCursor: null },
  });
  expect(new Uint8Array(await readFile(join(folder, 'welcome.md')))).toEqual(invalid);
});

test('a kept-version notice is listed and dismissed under the name its document moved to', async () => {
  const { host } = await boot();
  await host.opening;
  await host.localBrain.files.close();
  const { db, projectId: brainId } = host.localBrain.project;
  const docId = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('welcome.md'));
  if (docId === undefined) throw new Error('Welcome fixture document was not imported');
  await db.query(
    'INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq) VALUES (?, ?, ?, ?, ?, NULL)',
    [
      `document-notices:${brainId}`,
      docId,
      'local-file-sync',
      'document-version-kept',
      JSON.stringify({
        docName: 'welcome.md',
        file: 'welcome.md',
        firstAt: '2026-10-27T00:00:00.000Z',
        lastAt: '2026-10-27T00:00:00.000Z',
        events: 1,
        kind: 'both_kept',
        kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
      }),
    ],
  );
  await db.query('UPDATE doc_mapping SET rel_path = ? WHERE doc_id = ?', [
    'guide/welcome.md',
    docId,
  ]);

  const listed = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const listing = await json(listed);
  expect({ status: listed.status, body: listing }).toMatchObject({
    status: 200,
    body: {
      items: [
        {
          path: 'guide/welcome.md',
          file: 'guide/welcome.md',
          kind: 'both_kept',
          createdAt: '2026-10-27T00:00:00.000Z',
        },
      ],
    },
  });
  const [notice] = (listing as { items: { id: string }[] }).items;
  expect(notice).not.toHaveProperty('firstAt');
  const underOldName = await postJson(`${host.url}/v1/local/doc-notices/dismiss`, {
    path: 'welcome.md',
    id: notice.id,
  });
  expect({ status: underOldName.status, body: await json(underOldName) }).toEqual({
    status: 200,
    body: { dismissed: false },
  });
  const dismissed = await postJson(`${host.url}/v1/local/doc-notices/dismiss`, {
    path: 'guide/welcome.md',
    id: notice.id,
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });
  const empty = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: empty.status, body: await json(empty) }).toEqual({
    status: 200,
    body: { items: [], nextCursor: null },
  });
});

test('a notice failure during startup releases the runtime lease and preserves its error', async () => {
  const { host, folder } = await boot();
  await host.opening;
  const reuse = { root: dirname(folder), folder };
  const db = host.localBrain.project.db;
  const workspaceId = `document-notices:${host.localBrain.project.projectId}`;
  await db.query(
    `INSERT INTO notice (
      workspace_id, doc_id, actor, reason, detail, created_seq
    ) VALUES (?, NULL, ?, ?, ?, NULL)`,
    [workspaceId, 'local-file-sync', 'document-not-utf8', '{}'],
  );
  await host.close();

  Object.assign(noticeRuntimeCapture, {
    capture: true,
    runtime: undefined,
    options: undefined,
  });
  try {
    await expect(boot({ reuse })).rejects.toThrow('Store document notice has invalid state');
    expect(noticeRuntimeCapture.runtime).toBeDefined();
    const options = noticeRuntimeCapture.options;
    const reopen = noticeRuntimeCapture.reopen;
    if (options === undefined || reopen === undefined)
      throw new Error('The real runtime open was not captured');
    const { onFileSyncPass, ...reopenOptions } = options;
    if (onFileSyncPass === undefined)
      throw new Error('The captured runtime did not have a pass observer');
    const runtime = await reopen(reopenOptions);
    try {
      expect(runtime.project.projectId).toBe(host.localBrain.project.projectId);
    } finally {
      await runtime.close();
    }
  } finally {
    noticeRuntimeCapture.capture = false;
    await noticeRuntimeCapture.runtime?.close().catch(() => undefined);
  }
});

test('notice failures do not replace committed file sync work and retry next pass', async () => {
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'held.md'), '# Initially readable\n'),
  });
  await host.opening;
  const db = host.localBrain.project.db;
  const workspaceId = `document-notices:${host.localBrain.project.projectId}`;
  inventoryGate.armed = false;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inventoryGate.reached = () => reached.resolve();
  inventoryGate.release = release.promise;
  const warning = vi
    .spyOn(getLogger('local-folder-host'), 'warn')
    .mockImplementation((_entry, message) => {
      if (message === 'Store document notices could not be updated after a file sync pass')
        inventoryGate.armed = true;
    });
  try {
    const result = await host.localBrain.files.withFilesSettled(async () => {
      await db.query(
        `INSERT INTO notice (
          workspace_id, doc_id, actor, reason, detail, created_seq
        ) VALUES (?, NULL, ?, ?, ?, NULL)`,
        [workspaceId, 'local-file-sync', 'document-not-utf8', '{'],
      );
      await writeFile(join(folder, 'committed.md'), '# Committed\n');
      await writeFile(join(folder, 'held.md'), Uint8Array.from([0xff]));
      return 'operation-completed';
    });

    expect(result).toBe('operation-completed');
    expect(warning).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'Store document notices could not be updated after a file sync pass',
    );
    const committed = await host.localBrain.storage.collaborationPersistence.readStoredHead(
      storedDocumentPath('committed.md'),
    );
    expect(committed.ok).toBe(true);
    if (committed.ok) expect(committed.content).toContain('# Committed');

    host.localBrain.files.nudge();
    await reached.promise;
    await db.query('DELETE FROM notice WHERE workspace_id = ? AND actor = ? AND reason = ?', [
      workspaceId,
      'local-file-sync',
      'document-not-utf8',
    ]);
    const beforeRetry = await fetch(`${host.url}/v1/local/doc-notices`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect({ status: beforeRetry.status, body: await json(beforeRetry) }).toEqual({
      status: 200,
      body: { items: [], nextCursor: null },
    });

    inventoryGate.armed = false;
    release.resolve();
    await host.localBrain.files.reconcile();
    const response = await fetch(`${host.url}/v1/local/doc-notices`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({
      items: [{ path: 'held.md', file: 'held.md', cause: 'not_utf8' }],
    });
  } finally {
    inventoryGate.armed = false;
    release.resolve();
    inventoryGate.reached = undefined;
    inventoryGate.release = undefined;
    warning.mockRestore();
  }
});

test('a fenced Git pass preserves dismissal until the unreadable file recovers', async () => {
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const { host, folder } = await boot({
    seed: async (path) => {
      const runGit = (args: readonly string[]) => {
        execFileSync('git', args, {
          cwd: path,
          env: gitEnv,
          stdio: 'pipe',
          timeout: 15_000,
          killSignal: 'SIGKILL',
        });
      };
      runGit(['init', '--initial-branch=main', '-q']);
      configureTestGitRepository(path, runGit);
      runGit(['add', '-A']);
      runGit([
        '-c',
        'user.name=Notice fixture',
        '-c',
        'user.email=notice-fixture@example.invalid',
        'commit',
        '-qm',
        'Seed notice fixture',
      ]);
    },
  });
  await host.opening;
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff]));
  const initialPass = await host.localBrain.files.reconcile();
  expect(initialPass.fenced).toBeUndefined();
  expect(initialPass.unreadable).toContain('welcome.md');
  const firstResponse = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(firstResponse.status).toBe(200);
  const first = (await json(firstResponse)) as { items: { id: string }[] };
  expect(first.items).toHaveLength(1);
  const id = first.items[0].id;
  const dismissed = await postJson(`${host.url}/v1/local/doc-notices/dismiss`, {
    path: 'welcome.md',
    id,
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });
  const lock = join(folder, '.git', 'index.lock');
  await writeFile(lock, '', { flag: 'wx' });
  try {
    const fenced = await host.localBrain.files.reconcile();
    expect(fenced.fenced?.reasons).toContain(GIT_INDEX_LOCK);
  } finally {
    await rm(lock);
  }
  const resumed = await host.localBrain.files.reconcileSettled();
  expect(resumed.fenced).toBeUndefined();
  expect(resumed.unreadable).toContain('welcome.md');
  const hidden = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: hidden.status, body: await json(hidden) }).toEqual({
    status: 200,
    body: { items: [], nextCursor: null },
  });
  await writeFile(join(folder, 'welcome.md'), '# Repaired\n');
  await host.localBrain.files.reconcile();
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff, 0xfe]));
  await host.localBrain.files.reconcile();
  const raised = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(raised.status).toBe(200);
  const next = (await json(raised)) as { items: { id: string }[] };
  expect(next.items).toHaveLength(1);
  expect(next.items[0].id).not.toBe(id);
});

test('refresh imports only the named external edit through the request before watcher reconciliation', async () => {
  inventoryGate.calls = 0;
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'other.md'), '# Other\n'),
  });
  expect(inventoryGate.calls).toBeGreaterThan(0);
  await host.opening;
  await host.localBrain.files.reconcile();
  const persistence = host.localBrain.storage.collaborationPersistence;
  const otherBefore = await persistence.readStoredHead(storedDocumentPath('other.md'));
  expect(otherBefore.ok).toBe(true);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inventoryGate.reached = () => reached.resolve();
  inventoryGate.release = release.promise;
  inventoryGate.beforeTargetedInventory = () => {
    writeFileSync(join(folder, 'welcome.md'), '# Changed from disk');
    writeFileSync(join(folder, 'other.md'), '# Unrequested edit');
    host.localBrain.files.nudge();
  };
  try {
    const refreshed = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['welcome.md'] }),
    });
    expect({ status: refreshed.status, body: await json(refreshed) }).toEqual({
      status: 200,
      body: { found: 1 },
    });
    await reached.promise;
    const after = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
    expect(after.ok).toBe(true);
    if (after.ok) expect(after.content).toContain('Changed from disk');
    expect(await persistence.readStoredHead(storedDocumentPath('other.md'))).toEqual(otherBefore);
    release.resolve();
    inventoryGate.armed = false;
    await host.localBrain.files.reconcile();
    const watched = await persistence.readStoredHead(storedDocumentPath('other.md'));
    expect(watched.ok).toBe(true);
    if (watched.ok) expect(watched.content).toContain('Unrequested edit');
  } finally {
    release.resolve();
    inventoryGate.armed = false;
    inventoryGate.beforeTargetedInventory = undefined;
    inventoryGate.reached = undefined;
    inventoryGate.release = undefined;
  }
});

test('refresh skips a held mapped document and imports the independent requested edit', async () => {
  let held = false;
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'blocked.md'), '# Blocked\n'),
    holdPublication: (path) => held && path === 'blocked.md',
  });
  await host.opening;
  held = true;
  await writeFile(join(folder, 'blocked.md'), '# Pending\n');
  await host.localBrain.files.reconcile();
  const blockedId = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('blocked.md'));
  if (blockedId === undefined) throw new Error('Blocked fixture document was not imported');
  expect(
    (
      await LocalProjectionJournal.status(
        host.localBrain.project.db,
        host.localBrain.project.bindingId,
        blockedId,
      )
    ).state,
  ).toBe('pending');
  const persistence = host.localBrain.storage.collaborationPersistence;
  const blockedBefore = await persistence.readStoredHead(storedDocumentPath('blocked.md'));
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inventoryGate.reached = () => reached.resolve();
  inventoryGate.release = release.promise;
  inventoryGate.beforeTargetedInventory = () => {
    writeFileSync(join(folder, 'blocked.md'), '# Still held\n');
    writeFileSync(join(folder, 'welcome.md'), '# Independent edit\n');
    host.localBrain.files.nudge();
  };
  try {
    const refreshed = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['blocked.md', 'welcome.md'] }),
    });
    expect({ status: refreshed.status, body: await json(refreshed) }).toEqual({
      status: 200,
      body: { found: 1 },
    });
    await reached.promise;
    expect(await persistence.readStoredHead(storedDocumentPath('blocked.md'))).toEqual(
      blockedBefore,
    );
    const welcome = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
    expect(welcome.ok).toBe(true);
    if (welcome.ok) expect(welcome.content).toContain('Independent edit');
    release.resolve();
    inventoryGate.armed = false;
    await host.localBrain.files.reconcile();
    const watched = await persistence.readStoredHead(storedDocumentPath('blocked.md'));
    expect(watched.ok).toBe(true);
    if (watched.ok) expect(watched.content).toContain('Still held');
  } finally {
    release.resolve();
    inventoryGate.armed = false;
    inventoryGate.beforeTargetedInventory = undefined;
    inventoryGate.reached = undefined;
    inventoryGate.release = undefined;
  }
});

test('refresh records a rejected unreadable name separately from an independent import', async () => {
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'other.md'), '# Other\n'),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const persistence = host.localBrain.storage.collaborationPersistence;
  const otherBefore = await persistence.readStoredHead(storedDocumentPath('other.md'));
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inventoryGate.reached = () => reached.resolve();
  inventoryGate.release = release.promise;
  const warnings = vi.spyOn(getLogger('local-file-sync'), 'warn');
  inventoryGate.beforeTargetedInventory = () => {
    writeFileSync(join(folder, 'other.md'), Uint8Array.of(0xff, 0xfe));
    writeFileSync(join(folder, 'welcome.md'), '# Independent edit\n');
    host.localBrain.files.nudge();
  };
  try {
    const refreshed = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['other.md', 'welcome.md'] }),
    });
    expect({ status: refreshed.status, body: await json(refreshed) }).toEqual({
      status: 200,
      body: { found: 1 },
    });
    await reached.promise;
    expect(await persistence.readStoredHead(storedDocumentPath('other.md'))).toEqual(otherBefore);
    const welcome = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
    expect(welcome.ok).toBe(true);
    if (welcome.ok) expect(welcome.content).toContain('Independent edit');
    expect(warnings).toHaveBeenCalledWith(
      expect.objectContaining({
        checked: 2,
        found: 1,
        unchanged: 0,
        conflict: 1,
        skippedInventory: 0,
        outcome: 'partial',
      }),
      'Targeted refresh left requested documents unapplied',
    );
  } finally {
    release.resolve();
    inventoryGate.armed = false;
    inventoryGate.beforeTargetedInventory = undefined;
    inventoryGate.reached = undefined;
    inventoryGate.release = undefined;
    warnings.mockRestore();
  }
});

test('refresh classifies a mapped tombstone as unmapped without changing its pending publication', async () => {
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'blocked.md'), '# Blocked\n'),
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  await host.localBrain.files.flushDocument(storedDocumentPath('blocked.md'));
  const id = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('blocked.md'));
  if (id === undefined) throw new Error('Blocked fixture document was not imported');
  const db = host.localBrain.project.db;
  const beforeDeletion = await LocalProjectionJournal.status(
    db,
    host.localBrain.project.bindingId,
    id,
  );
  expect(beforeDeletion.state).toBe('settled');
  expect(beforeDeletion.revision).not.toBeNull();
  expect(
    (
      await db.query<{ deleted_at: number | null }>(
        'SELECT deleted_at FROM docs WHERE doc_id = ?',
        [id],
      )
    ).rows[0]?.deleted_at,
  ).toBeNull();
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), id]);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('blocked.md'))).toBe(id);
  const binding = (
    await db.query<{ binding_id: string; generation: string; binding_epoch: number }>(
      "SELECT binding_id, generation, binding_epoch FROM local_projection_bindings WHERE state = 'active'",
    )
  ).rows[0];
  if (binding === undefined) throw new Error('The fixture has no active folder binding');
  const workspace = `${binding.binding_id}:${binding.generation}:${binding.binding_epoch}`;
  const mapped = (
    await db.query<{ deleted_at: number | null }>(
      'SELECT d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND m.doc_id = ?',
      [workspace, id],
    )
  ).rows[0];
  expect(mapped).toBeDefined();
  expect(mapped?.deleted_at).not.toBeNull();
  const afterDeletion = await LocalProjectionJournal.status(db, binding.binding_id, id);
  expect(afterDeletion.state).toBe('pending');
  expect(afterDeletion.revision).not.toBeNull();
  const targetedBefore = inventoryGate.targetedCalls;
  const messages = vi.spyOn(getLogger('local-file-sync'), 'debug');
  try {
    const response = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['blocked.md'] }),
    });
    expect({ status: response.status, body: await json(response) }).toEqual({
      status: 200,
      body: { found: 0 },
    });
    expect(inventoryGate.targetedCalls - targetedBefore).toBe(0);
    expect(messages).toHaveBeenCalledWith(
      expect.objectContaining({ checked: 0, found: 0, unmapped: 1, held: 0, outcome: 'skipped' }),
      'Targeted refresh completed without an import',
    );
    expect(await LocalProjectionJournal.status(db, binding.binding_id, id)).toEqual(afterDeletion);
    expect(messages).not.toHaveBeenCalledWith(expect.anything(), 'Targeted refresh held by Git');
    expect(messages).not.toHaveBeenCalledWith(
      expect.anything(),
      'Targeted refresh held by a Git transition',
    );
    expect(await readFile(join(folder, 'blocked.md'), 'utf8')).toBe('# Blocked\n');
    expect(
      (
        await db.query<{ deleted_at: number | null }>(
          'SELECT deleted_at FROM docs WHERE doc_id = ?',
          [id],
        )
      ).rows[0]?.deleted_at,
    ).not.toBeNull();
  } finally {
    messages.mockRestore();
  }
});

test('a refresh path names its document only with the exact extension the document has', async () => {
  const { host } = await boot({
    seed: async (path) => {
      await mkdir(join(path, 'notes'), { recursive: true });
      await writeFile(join(path, 'notes', 'plan.mdx'), '# Plan\n');
      await writeFile(join(path, 'README.MD'), '# Readme\n');
      await writeFile(join(path, 'config.yaml'), 'mode: on\n');
    },
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const files = host.localBrain.files;
  expect(
    await files.recheckDocuments(['notes/plan.md', 'config', 'absent.md'].map(storedDocumentPath)),
  ).toEqual({
    checked: 0,
    found: 0,
  });
  expect(
    await files.recheckDocuments(
      ['notes/plan.mdx', 'config.yaml', 'welcome.md'].map(storedDocumentPath),
    ),
  ).toEqual({
    checked: 3,
    found: 0,
  });
  expect(await files.recheckDocuments(['README.MD'].map(storedDocumentPath))).toEqual({
    checked: 1,
    found: 0,
  });
  expect(await files.recheckDocuments(['README.md', 'README.MD'].map(storedDocumentPath))).toEqual({
    checked: 1,
    found: 0,
  });
});

test('refresh deduplicates requested names without scanning unrelated aliased files', async () => {
  const { host, folder } = await boot();
  await host.opening;
  await host.localBrain.files.reconcile();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  inventoryGate.reached = () => reached.resolve();
  inventoryGate.release = release.promise;
  inventoryGate.beforeTargetedInventory = () => {
    writeFileSync(join(folder, 'unrelated.md'), '# Unrelated\n');
    linkSync(join(folder, 'unrelated.md'), join(folder, 'unrelated-copy.md'));
    writeFileSync(join(folder, 'welcome.md'), '# Requested edit\n');
    host.localBrain.files.nudge();
  };
  try {
    const refreshed = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['welcome.md', 'absent.md', 'welcome.md'] }),
    });
    expect({ status: refreshed.status, body: await json(refreshed) }).toEqual({
      status: 200,
      body: { found: 1 },
    });
    await reached.promise;
    const head = await host.localBrain.storage.collaborationPersistence.readStoredHead(
      storedDocumentPath('welcome.md'),
    );
    expect(head.ok).toBe(true);
    if (head.ok) expect(head.content).toContain('Requested edit');
    expect(await readFile(join(folder, 'unrelated.md'), 'utf8')).toBe('# Unrelated\n');
    expect(await readFile(join(folder, 'unrelated-copy.md'), 'utf8')).toBe('# Unrelated\n');
  } finally {
    release.resolve();
    inventoryGate.armed = false;
    inventoryGate.beforeTargetedInventory = undefined;
    inventoryGate.reached = undefined;
    inventoryGate.release = undefined;
  }
});

test('a later requested page with a second hard link is left out while an earlier requested edit is imported', async () => {
  const { host, folder } = await boot({
    seed: (path) => writeFile(join(path, 'blocked.md'), '# Blocked\n'),
  });
  await host.opening;
  await link(join(folder, 'blocked.md'), join(folder, 'blocked-alias.md'));
  const persistence = host.localBrain.storage.collaborationPersistence;
  const blockedBefore = await persistence.readStoredHead(storedDocumentPath('blocked.md'));
  inventoryGate.beforeTargetedInventory = () => {
    writeFileSync(join(folder, 'welcome.md'), '# Valid but not yet imported\n');
  };
  try {
    const response = await fetch(`${host.url}/v1/local/documents/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ paths: ['welcome.md', 'blocked.md'] }),
    });
    expect({ status: response.status, body: await json(response) }).toEqual({
      status: 200,
      body: { found: 1 },
    });
    const welcome = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
    expect(welcome.ok && welcome.content).toContain('Valid but not yet imported');
    expect(await persistence.readStoredHead(storedDocumentPath('blocked.md'))).toEqual(
      blockedBefore,
    );
  } finally {
    inventoryGate.beforeTargetedInventory = undefined;
  }
});

test('refresh leaves a requested page with a second hard link out without changing its stored head', async () => {
  const { host, folder } = await boot();
  const persistence = host.localBrain.storage.collaborationPersistence;
  const before = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
  expect(before.ok).toBe(true);
  await link(join(folder, 'welcome.md'), join(folder, 'welcome-alias.md'));

  const response = await fetch(`${host.url}/v1/local/documents/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ paths: ['welcome.md'] }),
  });
  expect({ status: response.status, body: await json(response) }).toEqual({
    status: 200,
    body: { found: 0 },
  });
  const after = await persistence.readStoredHead(storedDocumentPath('welcome.md'));
  expect(after).toEqual(before);
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
});

test('Store document notices stay scoped to their brain on shared state', async () => {
  const { host: first, folder } = await boot();
  await first.opening;
  const sibling = join(dirname(folder), 'other-notes');
  await mkdir(join(sibling, '.openknowledge'), { recursive: true });
  await writeFile(join(sibling, '.openknowledge', 'config.yml'), '');
  await writeFile(join(sibling, 'welcome.md'), '# Other project\n');
  const { host: second } = await boot({ reuse: { root: dirname(folder), folder: sibling } });
  await second.opening;
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff]));
  await writeFile(join(sibling, 'welcome.md'), Uint8Array.from([0xfe]));
  await first.localBrain.files.reconcile();
  await second.localBrain.files.reconcile();

  const firstResponse = await fetch(`${first.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const secondResponse = await fetch(`${second.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect([firstResponse.status, secondResponse.status]).toEqual([200, 200]);
  const firstNotices = (await json(firstResponse)) as { items: { id: string }[] };
  const secondNotices = (await json(secondResponse)) as { items: { id: string }[] };
  expect(firstNotices.items).toHaveLength(1);
  expect(secondNotices.items).toHaveLength(1);

  const dismissed = await fetch(`${first.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'welcome.md', id: firstNotices.items[0].id }),
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });
  const remaining = await fetch(`${second.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: remaining.status, body: await json(remaining) }).toMatchObject({
    status: 200,
    body: { items: [{ id: secondNotices.items[0].id, path: 'welcome.md' }] },
  });
});

test('held notices read in pages keep their IDs and dismissal across passes, each listed once, the newest recorded first, and a page refills past a dismissed notice', async () => {
  const { host } = await boot();
  await host.opening;
  await host.localBrain.files.close();
  const adapter = new StoreDocumentNotices(
    host.localBrain.project.db,
    host.localBrain.project.projectId,
    () => {},
  );
  const unreadable = Array.from(
    { length: 201 },
    (_, index) => `held/doc-${String(index).padStart(3, '0')}.md`,
  );
  type Listed = { id: string; path: string };
  const listed = async () => {
    const notices: Listed[] = [];
    const pages: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
      const response = await fetch(`${host.url}/v1/local/doc-notices${query}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(response.status).toBe(200);
      const page = (await json(response)) as { items: Listed[]; nextCursor: string | null };
      notices.push(...page.items);
      pages.push(page.items.length);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return { notices, pages };
  };

  await adapter.observe(unreadable);
  const first = await listed();
  expect(first.pages).toEqual([50, 50, 50, 50, 1]);
  expect(new Set(first.notices.map((notice) => notice.path)).size).toBe(201);
  const ids = first.notices.map((notice) => Number(notice.id));
  expect(ids).toEqual(ids.toSorted((a, b) => b - a));
  const held = first.notices[10];
  if (held === undefined) throw new Error('The held notice list is short');
  const dismissed = await fetch(`${host.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: held.path, id: held.id }),
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });

  await adapter.observe(unreadable);
  await adapter.observe(unreadable);
  const read = await listed();
  const after = read.notices;
  expect(read.pages).toEqual([50, 50, 50, 50]);
  expect(after.some((notice) => notice.path === held.path)).toBe(false);
  expect(after).toEqual(first.notices.filter((notice) => notice.id !== held.id));
  await adapter.observe(unreadable);
  expect((await listed()).notices).toEqual(after);

  const malformed = await fetch(`${host.url}/v1/local/doc-notices?cursor=not-a-cursor`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(malformed.status).toBe(400);
});

test('includeTotalCount counts exactly the notices a full cursor walk lists, on every page and with two limits, leaving out a dismissed notice', async () => {
  const { host } = await boot();
  await host.opening;
  await host.localBrain.files.close();
  const adapter = new StoreDocumentNotices(
    host.localBrain.project.db,
    host.localBrain.project.projectId,
    () => {},
  );
  await adapter.observe(Array.from({ length: 7 }, (_, index) => `held/doc-${index}.md`));
  type Page = {
    items: { id: string; path: string }[];
    nextCursor: string | null;
    totalCount?: number;
  };
  const walk = async (query: string) => {
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const after: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const response = await fetch(`${host.url}/v1/local/doc-notices?${query}${after}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(response.status).toBe(200);
      const page = (await json(response)) as Page;
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return { pages, items: pages.flatMap((page) => page.items) };
  };

  const before = await walk('limit=3&includeTotalCount=true');
  expect(before.items).toHaveLength(7);
  expect(before.pages.map((page) => page.totalCount)).toEqual([7, 7, 7]);
  const held = before.items[3];
  if (held === undefined) throw new Error('The held notice list is short');
  const dismissed = await fetch(`${host.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: held.path, id: held.id }),
  });
  expect(dismissed.status).toBe(200);

  for (const limit of [2, 4]) {
    const after = await walk(`limit=${limit}&includeTotalCount=true`);
    expect(after.items).toHaveLength(6);
    expect(after.items.some((notice) => notice.id === held.id)).toBe(false);
    expect(after.pages.map((page) => page.totalCount)).toEqual(after.pages.map(() => 6));
  }
  for (const query of ['limit=2', 'limit=2&includeTotalCount=false'])
    for (const page of (await walk(query)).pages) expect(page).not.toHaveProperty('totalCount');
});

test('a mapped file made unreadable while down appears in the first reopened listing', async () => {
  const { host, folder } = await boot();
  await host.opening;
  const reuse = { root: dirname(folder), folder };
  await host.close();
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff]));
  const { host: reopened } = await boot({ reuse });
  const response = await fetch(`${reopened.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: response.status, body: await json(response) }).toMatchObject({
    status: 200,
    body: {
      items: [{ path: 'welcome.md', file: 'welcome.md', kind: 'save_held', cause: 'not_utf8' }],
    },
  });
});

test('a file repaired while the host is down is absent from the first reopened listing', async () => {
  const { host, folder } = await boot();
  await host.opening;
  const reuse = { root: dirname(folder), folder };
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff]));
  await host.localBrain.files.reconcile();
  const held = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(held.status).toBe(200);
  expect((await json(held)) as { items: unknown[] }).toMatchObject({
    items: [{ path: 'welcome.md' }],
  });
  await host.close();
  await writeFile(join(folder, 'welcome.md'), '# Repaired while down\n');
  const { host: reopened } = await boot({ reuse });
  const response = await fetch(`${reopened.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: response.status, body: await json(response) }).toEqual({
    status: 200,
    body: { items: [], nextCursor: null },
  });
});

test('Store notice dismissal persists across a restart until the held file recovers', async () => {
  const { host, folder } = await boot();
  await host.opening;
  const reuse = { root: dirname(folder), folder };
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff]));
  await host.localBrain.files.reconcile();
  const firstResponse = await fetch(`${host.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(firstResponse.status).toBe(200);
  const first = (await json(firstResponse)) as { items: { id: string }[] };
  expect(first.items).toHaveLength(1);
  const id = first.items[0].id;

  await host.close();
  const { host: reopened } = await boot({ reuse });
  const persisted = await fetch(`${reopened.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: persisted.status, body: await json(persisted) }).toMatchObject({
    status: 200,
    body: { items: [{ id, path: 'welcome.md', cause: 'not_utf8' }] },
  });
  const dismissed = await fetch(`${reopened.url}/v1/local/doc-notices/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path: 'welcome.md', id }),
  });
  expect({ status: dismissed.status, body: await json(dismissed) }).toEqual({
    status: 200,
    body: { dismissed: true },
  });

  await reopened.close();
  const { host: dismissedHost } = await boot({ reuse });
  const hidden = await fetch(`${dismissedHost.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect({ status: hidden.status, body: await json(hidden) }).toEqual({
    status: 200,
    body: { items: [], nextCursor: null },
  });
  await writeFile(join(folder, 'welcome.md'), '# Repaired');
  await dismissedHost.localBrain.files.reconcile();
  await writeFile(join(folder, 'welcome.md'), Uint8Array.from([0xff, 0xfe]));
  await dismissedHost.localBrain.files.reconcile();
  const raised = await fetch(`${dismissedHost.url}/v1/local/doc-notices`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(raised.status).toBe(200);
  const next = (await json(raised)) as { items: { id: string }[] };
  expect(next.items).toHaveLength(1);
  expect(next.items[0].id).not.toBe(id);
});
