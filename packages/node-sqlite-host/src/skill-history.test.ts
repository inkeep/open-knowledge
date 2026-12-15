import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { createSkillBaselineRecorder, getLogger } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { MCP_SESSION_NAME_HEADER } from '../../server/src/mcp/agent-identity.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const CONFIG = '';
const SKILL_FOLDER = '.agents/skills/trip-log';
const AGENT = {
  [MCP_SESSION_NAME_HEADER]: 'scout',
  'openknowledge-session-id': 'c0ffee00-1111-4222-8333-444455556666',
};

async function boot(): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-history-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), CONFIG);
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return { host, folder };
}

async function call(
  host: LocalFolderHost,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${host.url}${path}`, {
    method,
    headers: {
      'openknowledge-connection-type': 'cli',
      'content-type': 'application/json',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function writeDocument(host: LocalFolderHost, path: string, content: string) {
  const found = await call(
    host,
    'GET',
    `/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
  );
  if (found.status !== 200)
    return call(host, 'POST', '/v1/brains/local/documents', { path, content }, AGENT);
  const { id } = found.body.document as { id: string };
  return call(
    host,
    'POST',
    `/v1/brains/local/documents/${id}/content/write`,
    { content, mode: 'replace' },
    AGENT,
  );
}

async function writeSkill(
  host: LocalFolderHost,
  heading: string,
  script: string,
  status: 200 | 201 = 201,
): Promise<void> {
  const skill = await call(
    host,
    'PUT',
    '/v1/brains/local/skills/trip-log',
    { frontmatter: { name: 'trip-log', description: 'Use when logging.' }, body: `${heading}\n` },
    AGENT,
  );
  expect(skill.status, JSON.stringify(skill.body)).toBe(status);
  const file = await writeDocument(host, '.agents/skills/trip-log/scripts/run.sh', script);
  expect([200, 201], JSON.stringify(file.body)).toContain(file.status);
}

function importerStore(host: LocalFolderHost) {
  const stores = host.runtime.skillStores;
  if (stores === undefined) throw new Error('the folder host has no skill stores');
  return stores({ id: 'importer', refusalHandler: 'skill-import' });
}

async function recordBaseline(host: LocalFolderHost, name = 'trip-log', folder = SKILL_FOLDER) {
  const record = importerStore(host).recordBaseline;
  if (record === undefined) throw new Error('the folder host records no skill baselines');
  return record({ name, folder, trigger: 'import' });
}

async function recordImports(
  host: LocalFolderHost,
  skills: Record<string, { readonly baselineRef?: string }>,
): Promise<void> {
  const entries = Object.fromEntries(
    Object.entries(skills).map(([name, entry]) => [
      name,
      {
        source: 'github:acme/skills',
        contentHash: 'imported',
        importedAt: '2026-10-27T00:00:00.000Z',
        ...entry,
      },
    ]),
  );
  const records = host.localBrain.storage.skillImports;
  if (records === undefined) throw new Error('the folder host keeps no skill import records');
  await records.change(() => entries);
}

function captureWarnings(): { data: unknown; message: string }[] {
  const warns: { data: unknown; message: string }[] = [];
  const warn = vi
    .spyOn(getLogger('skill-history'), 'warn')
    .mockImplementation((data, message) => void warns.push({ data, message }));
  onTestFinished(() => warn.mockRestore());
  return warns;
}

describe('skill history on the folder host', () => {
  test('the history answers in one lookup which of a set of versions it holds as install versions', async () => {
    const { host } = await boot();
    await writeSkill(host, '# Version ONE', 'echo one\n');
    const baseline = await recordBaseline(host);
    if (!baseline.ok) throw new Error(`no baseline: ${baseline.reason}`);
    const history = host.localBrain.storage.historyStore;

    expect(
      await history.existingArtifactVersions({
        versions: [baseline.baselineRef, 'a.999999', 'f'.repeat(40), '../x'],
      }),
    ).toEqual(new Set([baseline.baselineRef]));
    expect(await history.existingArtifactVersions({ versions: [] })).toEqual(new Set());
  });

  test('the brain skill list marks a skill revertable only while its lock names an install version the history holds', async () => {
    const { host } = await boot();
    await writeSkill(host, '# Version ONE', 'echo one\n');
    const baseline = await recordBaseline(host);
    if (!baseline.ok) throw new Error(`no baseline: ${baseline.reason}`);
    const listed = async () => {
      const list = await call(host, 'GET', '/v1/brains/local/skills');
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      return (list.body.items as { name: string; revertable: boolean }[]).find(
        (skill) => skill.name === 'trip-log',
      );
    };

    expect((await listed())?.revertable).toBe(false);
    await recordImports(host, { 'trip-log': { baselineRef: baseline.baselineRef } });
    expect((await listed())?.revertable).toBe(true);
    await recordImports(host, { 'trip-log': { baselineRef: 'f'.repeat(40) } });
    expect((await listed())?.revertable).toBe(false);
  });

  test('a baseline is refused, and nothing is recorded, for an unknown skill, another folder, an unsettled brain, a disagreeing SKILL.md or an oversized skill', async () => {
    const { host } = await boot();
    await writeSkill(host, '# Version ONE', 'echo one\n');
    const history = host.localBrain.storage.historyStore;
    const { catalog, readStoredHead } = importerStore(host);
    const request = {
      store: { catalog, readStoredHead },
      name: 'trip-log',
      folder: SKILL_FOLDER,
      trigger: 'import',
      createdBy: 'importer',
    } as const;
    const settled = createSkillBaselineRecorder({ store: history, settle: async () => true });

    expect(await recordBaseline(host, 'ghost')).toEqual({ ok: false, reason: 'skill-not-found' });
    expect(await recordBaseline(host, 'trip-log', '.claude/skills/trip-log')).toEqual({
      ok: false,
      reason: 'skill-not-found',
    });
    expect(
      await createSkillBaselineRecorder({ store: history, settle: async () => false })(request),
    ).toEqual({ ok: false, reason: 'unsettled' });
    expect(
      await settled({
        ...request,
        store: { catalog, readStoredHead: async () => ({ ok: true, content: '# Elsewhere\n' }) },
      }),
    ).toEqual({ ok: false, reason: 'inconsistent' });
    expect(
      await createSkillBaselineRecorder({
        store: { recordArtifactVersion: async () => ({ ok: false, reason: 'too-large' }) },
        settle: async () => true,
      })(request),
    ).toEqual({ ok: false, reason: 'too-large' });
    expect(await settled(request)).toMatchObject({ ok: true, recorded: true });
  });

  test('a baseline whose storage throws is refused as storage-failed and logged with its folder', async () => {
    const { host } = await boot();
    await writeSkill(host, '# Version ONE', 'echo one\n');
    const { catalog, readStoredHead } = importerStore(host);
    const warns = captureWarnings();
    const recorded = await createSkillBaselineRecorder({
      store: {
        recordArtifactVersion: async () => {
          throw new Error('The fence token changed');
        },
      },
      settle: async () => true,
    })({
      store: { catalog, readStoredHead },
      name: 'trip-log',
      folder: SKILL_FOLDER,
      trigger: 'reimport',
      createdBy: 'importer',
    });
    expect(recorded).toEqual({ ok: false, reason: 'storage-failed' });
    expect(
      warns
        .filter((warn) => warn.message.startsWith('A skill baseline was not recorded'))
        .map((warn) => warn.data),
    ).toEqual([
      {
        folder: SKILL_FOLDER,
        trigger: 'reimport',
        reason: 'storage-failed',
        err: expect.objectContaining({ message: 'The fence token changed' }),
      },
    ]);
  });
});
