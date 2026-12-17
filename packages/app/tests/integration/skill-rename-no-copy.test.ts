import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillBundleContentHash } from '@inkeep/openknowledge-core/skills-catalog';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;
let tmpHome: string;

const HOST_DOTDIR = { claude: '.claude', cursor: '.cursor' } as const;
const editorDir = (editor: keyof typeof HOST_DOTDIR, name: string) =>
  join(server.contentDir, HOST_DOTDIR[editor], 'skills', name);
const editorCopy = (editor: keyof typeof HOST_DOTDIR, name: string) =>
  join(editorDir(editor, name), 'SKILL.md');

interface ListedSkill {
  name: string;
  origin: { source: string } | null;
  symlinkedHosts: string[];
}

async function listSkills(): Promise<ListedSkill[]> {
  const listed = (await (await cliFetch(brainApiUrl(server.port, 'skills'))).json()) as {
    items: ListedSkill[];
  };
  return listed.items;
}

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-skill-rename-home-'));
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('skill rename moves, never copies (PRD-7603)', () => {
  test('rename foo→bar: old name gone everywhere, new name keeps claude+cursor', async () => {
    const created = await cliFetch(brainApiUrl(server.port, 'skills/foo'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '## When\n\nDoing foo.',
        frontmatter: { name: 'foo', description: 'Use when doing foo.' },
      }),
    });
    expect(created.status).toBe(201);

    await server.changeSkillImports((records) => ({
      ...records,
      foo: {
        source: 'https://github.com/acme/skills',
        contentHash: 'upstream-hash',
        localHash: 'pre-rename-local-hash',
        importedAt: '2026-07-29T12:00:00.000Z',
      },
    }));
    for (const editor of ['claude', 'cursor'] as const) {
      mkdirSync(join(server.contentDir, HOST_DOTDIR[editor], 'skills'), { recursive: true });
      symlinkSync(join('..', '..', '.agents', 'skills', 'foo'), editorDir(editor, 'foo'), 'dir');
    }
    expect(existsSync(editorCopy('claude', 'foo'))).toBe(true);
    expect(existsSync(editorCopy('cursor', 'foo'))).toBe(true);
    await pollUntil(
      async () =>
        (await listSkills()).find((skill) => skill.name === 'foo')?.symlinkedHosts.length === 2,
      10_000,
      100,
      'both editor links list on the skill',
    );
    const renamedSkillMd = readFileSync(editorCopy('claude', 'foo'), 'utf-8').replace(
      'name: foo',
      'name: bar',
    );

    const rename = await cliFetch(brainApiUrl(server.port, 'skills/foo/rename'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toName: 'bar' }),
    });
    expect(rename.status).toBe(200);
    const moved = (await rename.json()) as { name: string; path: string };
    expect(moved.name).toBe('bar');

    expect(existsSync(editorCopy('claude', 'foo'))).toBe(false);
    expect(existsSync(editorCopy('cursor', 'foo'))).toBe(false);

    expect(existsSync(editorCopy('claude', 'bar'))).toBe(true);
    expect(existsSync(editorCopy('cursor', 'bar'))).toBe(true);
    for (const editor of ['claude', 'cursor'] as const)
      expect(lstatSync(editorDir(editor, 'bar')).isSymbolicLink()).toBe(true);
    for (const copy of [
      join(server.contentDir, moved.path),
      editorCopy('claude', 'bar'),
      editorCopy('cursor', 'bar'),
    ])
      expect(readFileSync(copy, 'utf-8')).toMatch(/^---\nname: bar\n/);

    const records = await server.readSkillImports();
    expect(records.foo).toBeUndefined();
    expect(records.bar?.source).toBe('https://github.com/acme/skills');
    expect(records.bar?.localHash).toBe(skillBundleContentHash(renamedSkillMd, []));

    const listed = await listSkills();
    const names = listed.map((skill) => skill.name);
    expect(names).toContain('bar');
    expect(names).not.toContain('foo');
    expect(names.filter((n) => n === 'bar')).toHaveLength(1);
    const bar = listed.find((skill) => skill.name === 'bar');
    expect(bar?.origin?.source).toBe('https://github.com/acme/skills');
    expect(bar?.symlinkedHosts).toEqual(expect.arrayContaining(['claude', 'cursor']));
  });
});
