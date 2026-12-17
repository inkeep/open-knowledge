import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  cliFetch,
  createTestServer,
  deleteBrainSkill,
  recheckLocalFiles,
  type TestServer,
} from '../test-harness';

let server: TestServer;
const brain = (path: string) => `http://127.0.0.1:${server.port}/v1/brains/local/${path}`;
const send = (method: string, path: string, body?: unknown) =>
  cliFetch(brain(path), {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const skillMd = (name: string, body = '# Steps') =>
  `---\nname: ${name}\ndescription: Use when testing.\n---\n${body}\n`;

const hostSkillDir = (editorRoot: string, name: string) =>
  join(server.contentDir, editorRoot, 'skills', name);

const hostSkillNames = (editorRoot: string) =>
  readdirSync(join(server.contentDir, editorRoot, 'skills'));

async function handMadeSkill(
  editorRoot: string,
  name: string,
  text = skillMd(name),
): Promise<void> {
  mkdirSync(hostSkillDir(editorRoot, name), { recursive: true });
  writeFileSync(join(hostSkillDir(editorRoot, name), 'SKILL.md'), text, 'utf-8');
  await recheckLocalFiles(server);
}

const moveToAgents = (name: string) => send('POST', `skills/${name}/move-to-agents`);

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

describe('skill move-to-agents link lifecycle', () => {
  test('a skill moved into .agents leaves a link at its old path', async () => {
    await handMadeSkill('.claude', 'trip-log');

    const res = await moveToAgents('trip-log');
    expect(res.status).toBe(200);
    const moved = (await res.json()) as { moved: boolean; symlinkedHosts: string[] };
    expect(moved.moved).toBe(true);
    expect(moved.symlinkedHosts).toContain('claude');

    expect(lstatSync(hostSkillDir('.claude', 'trip-log')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(hostSkillDir('.agents', 'trip-log'), 'SKILL.md'))).toBe(true);
  });

  test('delete removes the links that point into the skill', async () => {
    const res = await deleteBrainSkill(server.port, 'trip-log');
    expect(res.status).toBe(200);
    expect(hostSkillNames('.claude')).not.toContain('trip-log');
    expect(hostSkillNames('.agents')).not.toContain('trip-log');
  });

  test('rename of a linked skill carries the link to the new name', async () => {
    await handMadeSkill('.claude', 'rename-me');
    expect((await moveToAgents('rename-me')).status).toBe(200);

    const moveRes = await send('POST', 'skills/rename-me/rename', { toName: 'renamed-ok' });
    expect(moveRes.status).toBe(200);

    expect(hostSkillNames('.claude')).not.toContain('rename-me');
    expect(lstatSync(hostSkillDir('.claude', 'renamed-ok')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(hostSkillDir('.claude', 'renamed-ok'), 'SKILL.md'))).toBe(true);
  });

  test('moving a missing skill into .agents → 404', async () => {
    const res = await moveToAgents('ghost');
    expect(res.status).toBe(404);
  });
});
