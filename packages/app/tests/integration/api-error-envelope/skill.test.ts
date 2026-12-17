import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  brainSkillFolderId,
  cliFetch,
  createTestServer,
  globalSkills,
  type TestServer,
} from '../test-harness';

let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;

const brainSkills = (path = '') => `${base()}/v1/brains/local/skills${path}`;

const putBrainSkill = (name: string, body: Record<string, unknown>) =>
  cliFetch(brainSkills(`/${name}`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

describe('skill CRUD lifecycle', () => {
  test('PUT happy path → 201 with the skill itself', async () => {
    const res = await putBrainSkill('trip-log', {
      body: '# Steps\n\nLog the trip.',
      frontmatter: { name: 'trip-log', description: 'Use when logging a fishing trip.' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { name: string; path: string };
    expect(body).not.toHaveProperty('created');
    expect(body.name).toBe('trip-log');
    expect(body.path).toMatch(/\/trip-log\/SKILL\.md$/);
    expect(body.path).not.toContain('.openknowledge/skills');
  });

  test('re-PUT the same skill → 200 (overwrite)', async () => {
    const res = await putBrainSkill('trip-log', {
      body: '# Steps v2',
      frontmatter: { name: 'trip-log', description: 'Use when logging a fishing trip.' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'trip-log' });
  });

  test('PUT with an XML tag in description → 400', async () => {
    const res = await putBrainSkill('bad-desc', {
      body: 'x',
      frontmatter: { name: 'bad-desc', description: 'Use when <folder> appears.' },
    });
    expect(res.status).toBe(400);
  });

  test('PUT with frontmatter.name ≠ the name in the path → 400', async () => {
    const res = await putBrainSkill('trip-log', {
      body: 'x',
      frontmatter: { name: 'other', description: 'mismatch' },
    });
    expect(res.status).toBe(400);
  });

  test('PUT a Global skill → 200', async () => {
    const res = await globalSkills(server, '/mine', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: 'x',
        frontmatter: { name: 'mine', description: 'global scope' },
      }),
    });
    expect(res.status).toBe(201);
  });

  test('GET one returns the skill with its files', async () => {
    const res = await cliFetch(brainSkills('/trip-log?includeContent=true'));
    expect(res.status).toBe(200);
    const skill = (await res.json()) as {
      name: string;
      description: string;
      files: Array<{ path: string; text: string }>;
    };
    expect(skill.name).toBe('trip-log');
    expect(skill.description).toBe('Use when logging a fishing trip.');
    expect(skill.files[0]?.path).toBe('SKILL.md');
    expect(skill.files[0]?.text).toContain('# Steps v2');
  });

  test('GET the list includes the written skill', async () => {
    const res = await cliFetch(brainSkills());
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: Array<{ name: string; hosts: string[] }> };
    const entry = items.find((s) => s.name === 'trip-log');
    expect(entry).toBeDefined();
    expect(entry?.hosts.length ?? 0).toBeGreaterThan(0);
  });

  test('POST rename keeps SKILL.md name in sync with the new directory', async () => {
    const res = await cliFetch(brainSkills('/trip-log/rename'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toName: 'voyage-log' }),
    });
    expect(res.status).toBe(200);

    const get = await cliFetch(brainSkills('/voyage-log?includeContent=true'));
    expect(get.status).toBe(200);
    const got = (await get.json()) as { files: Array<{ text: string }> };
    expect(got.files[0]?.text).toContain('name: voyage-log');

    const old = await cliFetch(brainSkills('/trip-log'));
    expect(old.status).toBe(404);
  });

  test('DELETE happy path (existed=true, then false on a resend)', async () => {
    const folderId = await brainSkillFolderId(server.port, 'voyage-log');
    const first = await cliFetch(brainSkills(`/voyage-log?folderId=${folderId}`), {
      method: 'DELETE',
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ existed: true });

    const second = await cliFetch(brainSkills(`/voyage-log?folderId=${folderId}`), {
      method: 'DELETE',
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ existed: false });
  });

  test('GET on a missing skill → 404 NOT_FOUND', async () => {
    const res = await cliFetch(brainSkills('/ghost'));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
  });
});
