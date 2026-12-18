import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { callDeviceSkills } from './brain-api-fetch';
import { machineSkillsHidden } from './device-skills';
import { hideDeviceSkills, serveDeviceSkills } from './device-skills.test-helper';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { i18n } from './i18n';
import { setBrainRuntime } from './runtime-profile';
import {
  deleteSkill,
  duplicateSkill,
  fetchSkillPreview,
  installSkill,
  listDetectedSkills,
  listSkills,
  moveSkill,
  renameSkillFile,
  saveSkill,
  uploadSkill,
} from './skills-api';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => {
  const stand = (head: string, query?: Record<string, string>) =>
    fetch(query === undefined ? head : `${head}?${new URLSearchParams(query).toString()}`);
  return {
    callDeviceSkills: (await importOriginal<typeof import('@/lib/brain-api-fetch')>())
      .callDeviceSkills,
    brainApiFetch: (url: string, init?: RequestInit) => fetch(url, init),
    callBrainSkills: (operation: string, request?: { query?: Record<string, string> }) =>
      stand(`brain:${operation}`, request?.query),
    readSkillRegistry: (read: string, query: Record<string, string>) =>
      stand(`registry:${read}`, query),
  };
});

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

const originalFetch = globalThis.fetch;
const requested: string[] = [];
const SKILL = '---\nname: notes\ndescription: Notes.\n---\n# Notes\n';

function homeWithNotesSkill(): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, '.agents', 'skills', 'notes');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), SKILL);
  writeFileSync(join(folder, 'a.md'), '# A\n');
  return home;
}

function picked(path: string, body: string): File {
  const file = new File([body], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

async function globalCalls(): Promise<boolean[]> {
  requested.length = 0;
  const answered = [
    await listSkills('global'),
    await listDetectedSkills(),
    await installSkill({ scope: 'global', name: 'notes', targets: ['codex'] }),
    await uploadSkill(
      [picked('uploaded/SKILL.md', SKILL.replace('name: notes', 'name: uploaded'))],
      'global',
    ),
    await fetchSkillPreview({ source: '/home/u/.codex/skills/handy', name: 'handy' }),
    await duplicateSkill({ scope: 'global', name: 'notes', existingNames: new Set(['notes']) }),
    await moveSkill({ scope: 'global', fromName: 'notes', toName: 'jots' }),
    await renameSkillFile({ scope: 'global', name: 'jots', from: 'a.md', to: 'b.md' }),
    await deleteSkill('global', 'jots', {}),
  ];
  return answered.map(({ ok }) => ok);
}

beforeEach(() => {
  i18n.activate('en');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Response.json({ skills: [], packs: [], truncated: false, name: 'notes' });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  hideDeviceSkills();
  setBrainRuntime(false);
});

describe('machine skills routing', () => {
  test('a desktop window reaches this machine through the device skills routes', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkillsFrom(homeWithNotesSkill());

    expect(machineSkillsHidden()).toBe(false);
    expect(await globalCalls()).toEqual([true, true, true, true, false, true, true, true, true]);
    expect(endpoint.skillRequests).toEqual([
      'GET /v1/local/device/skills',
      'GET /v1/local/device/skills/detected',
      'POST /v1/local/device/skills/notes/move-to-agents',
      'POST /v1/local/device/skills/import',
      'POST /v1/local/device/skills/notes/duplicate',
      'POST /v1/local/device/skills/notes/rename',
      'POST /v1/local/device/skills/jots/files/move',
      'DELETE /v1/local/device/skills/jots',
    ]);
    expect(requested).toEqual([]);
  });

  test('reading, editing, copying and renaming a Global skill use the selected host', async () => {
    setBrainRuntime(true);
    const home = homeWithNotesSkill();
    const folder = join(home, '.claude/skills/notes');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `${SKILL}Claude copy.\n`);
    serveDeviceSkillsFrom(home);

    const copy = { scope: 'global', name: 'notes', host: 'claude' } as const;
    const read = await callDeviceSkills('get', { query: copy });
    expect(await read.json()).toMatchObject({ skill: { body: '# Notes\nClaude copy.\n' } });
    const saved = await saveSkill({
      ...copy,
      frontmatter: { name: 'notes', description: 'Notes.' },
      body: 'Updated fork.\n',
    });
    expect(saved).toMatchObject({ ok: true, path: '.claude/skills/notes/SKILL.md' });
    expect(await duplicateSkill({ ...copy, existingNames: new Set(['notes']) })).toMatchObject({
      ok: true,
      name: 'notes-copy',
    });
    expect(readFileSync(join(home, '.agents/skills/notes-copy/SKILL.md'), 'utf8')).toContain(
      'Updated fork.',
    );
    expect(
      await moveSkill({ scope: 'global', host: 'claude', fromName: 'notes', toName: 'jots' }),
    ).toMatchObject({
      ok: true,
      to: '.claude/skills/jots',
    });
    expect(readFileSync(join(home, '.agents/skills/notes/SKILL.md'), 'utf8')).toBe(SKILL);
  });

  test('deleting the shown copy of a Global skill whose copies differ removes only that copy', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    for (const [root, body] of [
      ['.agents/skills', 'Agents copy.'],
      ['.claude/skills', 'Claude copy.'],
    ] as const) {
      mkdirSync(join(home, root, 'notes'), { recursive: true });
      writeFileSync(join(home, root, 'notes', 'SKILL.md'), `${SKILL}${body}\n`);
    }
    serveDeviceSkillsFrom(home);

    const claude = await deleteSkill('global', 'notes', { path: '.claude/skills/notes/SKILL.md' });
    expect(claude).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.claude/skills/notes'))).toBe(false);
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);

    const agents = await deleteSkill('global', 'notes', { path: '.agents/skills/notes/SKILL.md' });
    expect(agents).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(false);
  });

  test('deleting a shown copy of a Global skill held only outside .agents removes only that copy', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    for (const [root, body] of [
      ['.copilot/skills', 'Copilot copy.'],
      ['.gemini/skills', 'Gemini copy.'],
    ] as const) {
      mkdirSync(join(home, root, 'notes'), { recursive: true });
      writeFileSync(join(home, root, 'notes', 'SKILL.md'), `${SKILL}${body}\n`);
    }
    serveDeviceSkillsFrom(home);

    const copilot = await deleteSkill('global', 'notes', {
      path: '.copilot/skills/notes/SKILL.md',
    });
    expect(copilot).toMatchObject({ ok: true, existed: true });
    expect(existsSync(join(home, '.copilot/skills/notes'))).toBe(false);
    expect(existsSync(join(home, '.gemini/skills/notes'))).toBe(true);
  });

  test('deleting a Global skill with a host the device does not know is refused and deletes nothing', async () => {
    setBrainRuntime(true);
    const home = mkdtempSync(join(tmpdir(), 'ok-global-skills-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.agents/skills/notes'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/notes/SKILL.md'), `${SKILL}Agents copy.\n`);
    serveDeviceSkillsFrom(home);

    expect(await deleteSkill('global', 'notes', { host: 'agnets' })).toMatchObject({ ok: false });
    expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);
  });

  test('a window with no local endpoint has no machine to reach', async () => {
    setBrainRuntime(true);
    hideDeviceSkills();

    expect(machineSkillsHidden()).toBe(true);
    expect(await globalCalls()).toEqual([
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(requested).toEqual([]);
  });

  test('project-scope calls on a store project stay on the project server', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkillsFrom(homeWithNotesSkill());
    requested.length = 0;
    await installSkill({ scope: 'project', name: 'pdf', targets: ['codex'] });
    await listSkills('project');
    await fetchSkillPreview({ source: 'acme/kit', name: 'alpha' });
    expect(requested).toEqual([
      'brain:moveToAgents',
      'brain:list?scope=project',
      'registry:content?source=acme%2Fkit&name=alpha',
    ]);
    expect(endpoint.skillRequests).toEqual([]);
  });

  test('detected skills come from this machine alone when the brain serves no skill moves', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.detected.list', () => ({
      items: [
        {
          name: 'global-one',
          description: null,
          path: '/home/u/.claude/plugins/kit/skills/global-one',
          hosts: ['claude'],
          filePaths: ['SKILL.md'],
          plugin: null,
          outsideBrain: true,
        },
      ],
      nextCursor: null,
    }));
    requested.length = 0;

    const detected = await listDetectedSkills();

    expect(detected.ok && detected.skills.map((skill) => skill.name)).toEqual(['global-one']);
    expect(endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      'GET /v1/local/device/skills/detected',
    ]);
    expect(requested).toEqual([]);
  });

  test.each([
    ['folder', false],
    ['cloud-in-browser', true],
  ] as const)(
    'a %s runtime with no machine answers no detected skills without a request',
    async (_host, brainRuntime) => {
      setBrainRuntime(brainRuntime);
      hideDeviceSkills();
      requested.length = 0;
      expect(await listDetectedSkills()).toEqual({ ok: true, skills: [], packs: [] });
      expect(requested).toEqual([]);
    },
  );
});
