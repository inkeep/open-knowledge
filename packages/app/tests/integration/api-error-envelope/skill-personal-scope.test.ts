import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillsListSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  cliFetch,
  createTestServer,
  fetchDocumentLookup,
  fetchSkillsList,
  globalSkills,
  type TestServer,
} from '../test-harness';

let server: TestServer;
let tmpHome: string;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-personal-home-'));
  mkdirSync(join(tmpHome, '.agents', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('global-scope skills', () => {
  test('PUT global → authors in-place under <home>/.agents/skills/', async () => {
    const res = await globalSkills(server, '/daily-standup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '## When\n\nEvery morning.',
        frontmatter: { name: 'daily-standup', description: 'Use when writing a standup update.' },
      }),
    });
    expect(res.status).toBe(201);
    expect(existsSync(join(tmpHome, '.agents', 'skills', 'daily-standup', 'SKILL.md'))).toBe(true);
  });

  test('GET global returns the payload', async () => {
    const res = await globalSkills(server, '/daily-standup?includeContent=true');
    expect(res.status).toBe(200);
    const skill = (await res.json()) as { files: Array<{ path: string; text: string }> };
    expect(skill).toMatchObject({
      name: 'daily-standup',
      path: '.agents/skills/daily-standup/SKILL.md',
      description: 'Use when writing a standup update.',
    });
    expect(skill.files[0]?.path).toBe('SKILL.md');
    expect(skill.files[0]?.text).toContain('Every morning.');
  });

  test('the merged list shows the global skill with scope=global', async () => {
    const url = `http://127.0.0.1:${server.port}/v1/brains/local/skills/project-only`;
    const created = await cliFetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        frontmatter: { name: 'project-only', description: 'A project skill.' },
        body: '',
      }),
    });
    expect(created.status).toBe(201);
    const res = await fetchSkillsList(server);
    const parsed = SkillsListSuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const personal = parsed.data.skills.find((s) => s.name === 'daily-standup');
      const brain = parsed.data.skills.find((s) => s.name === 'project-only');
      expect(personal?.scope).toBe('global');
      expect(brain?.scope).toBe('project');
      expect(personal?.installed).toBe(true);
      expect(personal?.hosts).toEqual(['agents']);
    }
  });

  test('global history is not served (unversioned): the managed name yields no document ID', async () => {
    const res = await fetchDocumentLookup(server.port, '__skill__/global/daily-standup.md');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('RESERVED_DOCUMENT_NAME');
  });

  test('list shows a tool folder that holds a copy of the global skill', async () => {
    cpSync(
      join(tmpHome, '.agents', 'skills', 'daily-standup'),
      join(tmpHome, '.claude', 'skills', 'daily-standup'),
      { recursive: true },
    );
    const res = await fetchSkillsList(server);
    const parsed = SkillsListSuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const personal = parsed.data.skills.find((s) => s.name === 'daily-standup');
      expect(personal?.installed).toBe(true);
      expect(personal?.hosts).toContain('claude');
    }
  });

  test('DELETE global removes the source + its global projection', async () => {
    const res = await globalSkills(server, '/daily-standup', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(existsSync(join(tmpHome, '.agents', 'skills', 'daily-standup'))).toBe(false);
    expect(existsSync(join(tmpHome, '.claude', 'skills', 'daily-standup'))).toBe(false);
  });
});
