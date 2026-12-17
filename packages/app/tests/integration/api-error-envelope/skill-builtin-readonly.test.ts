import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core';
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
const base = () => `http://127.0.0.1:${server.port}`;
const brain = (path: string) => `${base()}/v1/brains/local/${path}`;
const send = (method: string, path: string, body?: unknown) =>
  cliFetch(brain(path), {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const SKILL_MD = `---
name: openknowledge
description: The OpenKnowledge project skill agents load for this KB.
---

# Open Knowledge

Route reads and writes through the MCP tools.
`;
const REFERENCE_MD = '# Setup\n\nRun `openknowledge init` first.\n';

let builtinSkillMd: string;

beforeAll(async () => {
  server = await createTestServer();
  const dir = join(server.contentDir, '.claude', 'skills', 'openknowledge');
  mkdirSync(join(dir, 'references'), { recursive: true });
  builtinSkillMd = join(dir, 'SKILL.md');
  writeFileSync(builtinSkillMd, SKILL_MD, 'utf-8');
  writeFileSync(join(dir, 'references', 'setup.md'), REFERENCE_MD, 'utf-8');
  await recheckLocalFiles(server);
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('built-in openknowledge skill: read-only surfacing', () => {
  test('GET /v1/brains/local/skills includes it as a managed entry', async () => {
    const res = await send('GET', 'skills');
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as {
      items: {
        name: string;
        managed: boolean;
        hosts: string[];
        description: string | null;
        origin: { source: string; skill: string | null; autoUpdate: boolean | null } | null;
      }[];
    };
    const entry = items.find((s) => s.name === 'openknowledge');
    expect(entry).toBeDefined();
    expect(entry?.managed).toBe(true);
    expect(entry?.hosts).toContain('claude');
    expect(entry?.description).toBe('The OpenKnowledge project skill agents load for this KB.');
    expect(entry?.origin?.source).toBe(OPENKNOWLEDGE_PLUGINS_REPO);
    expect(entry?.origin?.skill).toBe('openknowledge');
    expect(entry?.origin?.autoUpdate).toBe(false);
  });

  test('GET /v1/brains/local/skills/openknowledge serves its body + references from the host dir', async () => {
    const res = await send('GET', 'skills/openknowledge?includeContent=true');
    expect(res.status).toBe(200);
    const skill = (await res.json()) as {
      managed: boolean;
      files: { path: string; text: string | null }[];
    };
    expect(skill.managed).toBe(true);
    expect(skill.files.find((f) => f.path === 'SKILL.md')?.text).toContain(
      'Route reads and writes through the MCP tools.',
    );
    expect(skill.files.find((f) => f.path === 'references/setup.md')?.text).toContain(
      'Run `openknowledge init` first.',
    );
  });

  test.each([
    ['SKILL.md', '.claude/skills/openknowledge/SKILL', '# Open Knowledge'],
    ['a reference', '.claude/skills/openknowledge/references/setup', '# Setup'],
  ])('GET documents/content serves %s', async (_label, documentPath, text) => {
    const res = await send(
      'GET',
      `documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { content: string }).content).toContain(text);
  });

  const expectReserved = async (res: Response) => {
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('RESERVED_DOCUMENT_NAME');
  };

  test('PUT /v1/brains/local/skills/openknowledge is refused', async () => {
    const res = await send('PUT', 'skills/openknowledge', {
      body: 'hijacked',
      frontmatter: { name: 'openknowledge', description: 'hijacked' },
    });
    await expectReserved(res);
  });

  test('rename TO a runtime name is refused (squat guard); rename FROM is an ordinary fork-away', async () => {
    const created = await send('PUT', 'skills/authored', {
      body: '# Authored\n',
      frontmatter: { name: 'authored', description: 'A skill the author wrote.' },
    });
    expect(created.status).toBe(201);
    const squat = await send('POST', 'skills/authored/rename', { toName: 'openknowledge' });
    expect([400, 409]).toContain(squat.status);

    const away = await send('POST', 'skills/openknowledge/rename', { toName: 'my-own-guide' });
    expect(away.status).toBe(200);
    const restored = await send('POST', 'skills/my-own-guide/rename', { toName: 'openknowledge' });
    expect([400, 409]).toContain(restored.status);
  });

  test('writing a reference of it through the document route is refused', async () => {
    const res = await send('POST', 'documents', {
      path: '.claude/skills/openknowledge/references/evil.md',
      content: 'x',
    });
    await expectReserved(res);
  });

  test('DELETE succeeds — lifecycle is ordinary (content is what is protected)', async () => {
    const res = await deleteBrainSkill(server.port, 'my-own-guide');
    expect(res.status).toBe(200);
  });
});
