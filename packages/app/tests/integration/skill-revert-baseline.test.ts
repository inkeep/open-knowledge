import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

const AGENT = { agentId: 'agent-test', agentName: 'Test Agent' };
const AGENT_HEADERS = {
  'openknowledge-session-id': AGENT.agentId,
  'openknowledge-session-name': AGENT.agentName,
};

let srcRoot: string;
let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;
const brainSkills = () =>
  createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: base(),
    validation: 'except-outputs',
    headers: AGENT_HEADERS,
  }).brains.skills;

const skillMd = (name: string, heading: string) =>
  `---\nname: ${name}\ndescription: Use when logging.\n---\n\n${heading}\n`;

function sourceSkill(name: string, heading: string): string {
  const dir = join(srcRoot, name);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd(name, heading));
  writeFileSync(join(dir, 'scripts', 'run.sh'), 'echo installed\n');
  return dir;
}

async function send(
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await cliFetch(`${base()}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...AGENT_HEADERS },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function importSkill(request: Record<string, unknown>): Promise<void> {
  const imported = await send('POST', `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/import`, request);
  expect(imported.status, JSON.stringify(imported.body)).toBe(
    imported.body.outcome === 'created' ? 201 : 200,
  );
  expect(imported.body).not.toHaveProperty('warnings');
}

async function editSkill(name: string, heading: string): Promise<void> {
  const edited = await send('PUT', `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/${name}`, {
    body: `${heading}\n`,
    frontmatter: { name, description: 'Use when logging.' },
  });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
}

async function readSkill(name: string) {
  const skill = await brainSkills().get({
    brainId: LOCAL_BRAIN_ALIAS,
    name,
    includeContent: true,
  });
  const text = skill.files?.find((file) => file.path === 'SKILL.md')?.text ?? '';
  return { body: text.replace(/^---\n[\s\S]*?\n---\n/, ''), skillMd: text };
}

async function revertable(name: string): Promise<boolean> {
  const listed = await brainSkills().list({ brainId: LOCAL_BRAIN_ALIAS });
  return listed.items.find((skill) => skill.name === name)?.revertable === true;
}

async function lockedBaseline(name: string): Promise<unknown> {
  return (await server.readSkillImports())[name]?.baselineRef;
}

const untilRevertable = (name: string) =>
  pollUntil(() => revertable(name), 15_000, 100, `${name} to list as revertable`);

beforeAll(() => {
  srcRoot = mkdtempSync(join(tmpdir(), 'ok-revert-src-'));
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(() => {
  rmSync(srcRoot, { recursive: true, force: true });
});

describe('reverting an imported project skill', () => {
  beforeEach(async () => {
    server = await createTestServer();
    mkdirSync(join(server.contentDir, '.claude'), { recursive: true });
  }, HARNESS_BOOT_TIMEOUT_MS);
  afterEach(async () => {
    await server.cleanup();
  });

  test('a skill imported from a folder lists as revertable, and a revert after an edit restores the imported version', async () => {
    await importSkill({ source: sourceSkill('trail-log', '# Installed') });
    await untilRevertable('trail-log');
    await editSkill('trail-log', '# Edited');
    expect((await readSkill('trail-log')).body).toContain('# Edited');

    const reverted = await brainSkills().revert({
      params: { brainId: LOCAL_BRAIN_ALIAS, name: 'trail-log' },
    });

    expect(reverted.restoredFiles).toContain('SKILL.md');
    expect((await readSkill('trail-log')).body).toContain('# Installed');
    expect(await revertable('trail-log')).toBe(true);
  });

  test('the project API checks a folder project skill for an update, applies it, and reverts an edit to it', async () => {
    const source = sourceSkill('reef-log', '# Installed');
    await importSkill({ source });
    await untilRevertable('reef-log');
    const skills = brainSkills();
    const check = () => skills.upstream.get({ brainId: LOCAL_BRAIN_ALIAS, name: 'reef-log' });

    expect(await check()).toMatchObject({ updateAvailable: false });
    writeFileSync(join(source, 'SKILL.md'), skillMd('reef-log', '# Updated'));
    expect(await check()).toMatchObject({ updateAvailable: true });
    expect((await readSkill('reef-log')).body).toContain('# Installed');

    await skills.reimport({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'reef-log' } });
    await pollUntil(
      async () => (await readSkill('reef-log')).body.includes('# Updated'),
      15_000,
      100,
      'the update to land',
    );
    expect(await check()).toMatchObject({ updateAvailable: false });
    await untilRevertable('reef-log');
    await editSkill('reef-log', '# Edited');

    await skills.revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'reef-log' } });

    const skill = await readSkill('reef-log');
    expect(skill.body).toContain('# Updated');
    expect(skill.body).not.toContain('# Edited');
  });

  test('a skill updated from its source records a new install baseline, which a revert after an edit restores', async () => {
    const source = sourceSkill('tide-log', '# Installed');
    await importSkill({ source });
    await untilRevertable('tide-log');
    const imported = await lockedBaseline('tide-log');
    writeFileSync(join(source, 'SKILL.md'), skillMd('tide-log', '# Updated'));

    const updated = await brainSkills().reimport({
      params: { brainId: LOCAL_BRAIN_ALIAS, name: 'tide-log' },
    });

    expect(updated).toMatchObject({ updated: true });
    expect(updated).not.toHaveProperty('warnings');
    await pollUntil(
      async () => (await readSkill('tide-log')).body.includes('# Updated'),
      15_000,
      100,
      'the update to land',
    );
    await pollUntil(
      async () =>
        typeof (await lockedBaseline('tide-log')) === 'string' &&
        (await lockedBaseline('tide-log')) !== imported,
      15_000,
      100,
      'the update to record a new install baseline',
    );
    await untilRevertable('tide-log');
    await editSkill('tide-log', '# Edited');

    await brainSkills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'tide-log' } });

    const skill = await readSkill('tide-log');
    expect(skill.body).toContain('# Updated');
    expect(skill.body).not.toContain('# Installed');
  });

  test('updating each of two imported skills records a new install baseline for the skill it changed only, and each reverts to the version last installed from the source', async () => {
    const bundle = join(srcRoot, 'tide-bundle');
    for (const name of ['ebb-log', 'flow-log']) {
      mkdirSync(join(bundle, name), { recursive: true });
      writeFileSync(join(bundle, name, 'SKILL.md'), skillMd(name, '# Installed'));
    }
    await importSkill({ source: bundle, skill: 'ebb-log' });
    await importSkill({ source: bundle, skill: 'flow-log' });
    await untilRevertable('ebb-log');
    await untilRevertable('flow-log');
    const importedEbb = await lockedBaseline('ebb-log');
    const importedFlow = await lockedBaseline('flow-log');
    writeFileSync(join(bundle, 'ebb-log', 'SKILL.md'), skillMd('ebb-log', '# Updated'));

    const reimport = (name: string) =>
      send('POST', `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/${name}/reimport`, {});
    const ebb = await reimport('ebb-log');
    const flow = await reimport('flow-log');

    expect(ebb.status, JSON.stringify(ebb.body)).toBe(200);
    expect(flow.status, JSON.stringify(flow.body)).toBe(200);
    expect(ebb.body).toMatchObject({ updated: true });
    expect(flow.body).toMatchObject({ updated: false });
    await pollUntil(
      async () => (await readSkill('ebb-log')).body.includes('# Updated'),
      15_000,
      100,
      'the update to land',
    );
    await pollUntil(
      async () =>
        typeof (await lockedBaseline('ebb-log')) === 'string' &&
        (await lockedBaseline('ebb-log')) !== importedEbb,
      15_000,
      100,
      'the update to record a new install baseline',
    );
    expect(await lockedBaseline('flow-log')).toEqual(importedFlow);
    await untilRevertable('ebb-log');
    await editSkill('ebb-log', '# Edited');
    await editSkill('flow-log', '# Edited');

    await brainSkills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'ebb-log' } });
    await brainSkills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'flow-log' } });

    expect((await readSkill('ebb-log')).body).toContain('# Updated');
    expect((await readSkill('flow-log')).body).toContain('# Installed');
  });

  test('an inline import that replaces an installed skill records the replacing version, which a revert restores', async () => {
    const inline = (heading: string) => ({
      source: 'acme/tools',
      skill: 'pack-log',
      files: [
        { path: 'SKILL.md', text: skillMd('pack-log', heading) },
        { path: 'scripts/run.sh', text: 'echo packed\n' },
      ],
    });
    await importSkill(inline('# First'));
    await untilRevertable('pack-log');
    await importSkill({ ...inline('# Second'), replace: true });
    await pollUntil(
      async () => (await readSkill('pack-log')).body.includes('# Second'),
      15_000,
      100,
      'the replacing import to land',
    );
    await editSkill('pack-log', '# Edited');

    await brainSkills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'pack-log' } });

    const skill = await readSkill('pack-log');
    expect(skill.body).toContain('# Second');
    expect(skill.body).not.toContain('# First');
  });

  test('a renamed import reverts under its new name to the version imported under the old one', async () => {
    await importSkill({ source: sourceSkill('trek-log', '# Installed') });
    await untilRevertable('trek-log');
    const moved = await send('POST', '/v1/brains/local/skills/trek-log/rename', {
      toName: 'trek-notes',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await untilRevertable('trek-notes');
    await editSkill('trek-notes', '# Edited');

    await brainSkills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: 'trek-notes' } });

    const skill = await readSkill('trek-notes');
    expect(skill.body).toContain('# Installed');
    expect(skill.skillMd).toContain('name: trek-notes');
  });

  test('an install version the brain history does not hold lists as not revertable, and a revert answers NO_BASELINE', async () => {
    await importSkill({ source: sourceSkill('ford-log', '# Installed') });
    await untilRevertable('ford-log');
    await server.changeSkillImports((records) => {
      const imported = records['ford-log'];
      if (imported === undefined) throw new Error('ford-log has no import record');
      return { ...records, 'ford-log': { ...imported, baselineRef: 'f'.repeat(40) } };
    });

    expect(await revertable('ford-log')).toBe(false);
    const refused = await send(
      'POST',
      `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/ford-log/revert`,
      {},
    );
    expect(refused).toMatchObject({
      status: 400,
      body: {
        code: 'BAD_REQUEST',
        message: expect.stringContaining('NO_BASELINE'),
      },
    });
  });
});
