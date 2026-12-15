import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import type { ExecCallDeps } from '../../bash/exec-call.ts';
import { createSkillCatalog } from '../../skills-served/catalog.ts';
import type { HistoryStore } from '../../storage/providers.ts';
import { createBrainMcpFetch } from './server.ts';
import { brainCaller } from './shared/caller.ts';

const brainId = '12345678-1234-4234-8234-123456789012';
const skill = '---\nname: pdf\ndescription: Fill PDF forms.\n---\n\n# PDF\n';
const openKnowledgeSkill =
  '---\nname: openknowledge\ndescription: Work in this OpenKnowledge project.\nmetadata:\n  openknowledge-version: "1.0.0"\n---\n\n# OK\n';

async function rpc(store: ReturnType<typeof memoryStore>, method: string, params: unknown) {
  const body = { jsonrpc: '2.0', id: 1, method, params };
  const response = await createBrainMcpFetch()(
    new Request('https://project-skills-test.invalid/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    }),
    body,
    {
      exec: { store } as unknown as ExecCallDeps,
      caller: brainCaller('principal-skills-test', {}),
      history: {} as HistoryStore,
      version: '0.0.0',
      skills: { projectId: brainId, catalog: createSkillCatalog(store) },
    },
  );
  const text = await response.text();
  return JSON.parse(text.startsWith('event:') ? text.slice(text.indexOf('data: ') + 6) : text);
}

test('a skill file that cannot be read fails the listing and the get instead of returning a partial manifest', async () => {
  const files = {
    '.claude/skills/pdf/SKILL.md': skill,
    '.claude/skills/pdf/notes.md': 'notes\n',
  };
  const uri = `skill://${brainId}/.claude/skills/pdf/SKILL.md`;

  const healthy = memoryStore(files);
  expect((await rpc(healthy, 'skills/list', {})).result.skills).toEqual([
    expect.objectContaining({
      uri,
      resources: [
        expect.objectContaining({ uri, size: Buffer.byteLength(skill) }),
        expect.objectContaining({ uri: `skill://${brainId}/.claude/skills/pdf/notes.md` }),
      ],
    }),
  ]);

  const faulty = memoryStore(files, [], { failingReads: ['.claude/skills/pdf/notes.md'] });
  const listed = await rpc(faulty, 'skills/list', {});
  expect(listed.result).toBeUndefined();
  expect(listed.error.code).toBe(-32603);
  const got = await rpc(faulty, 'skills/get', { uri });
  expect(got.result).toBeUndefined();
  expect(got.error.code).toBe(-32603);
});

test('resources list each servable SKILL.md once and read every manifest file byte for byte', async () => {
  const fixtures = {
    'bom.md': '﻿BOM first\n',
    'crlf.md': 'line one\r\nline two\r\n',
    'no-newline.md': 'no trailing newline',
    'accents.md': 'résumé naïve café\n',
    'astral.txt': 'rocket \u{1F680} launch\n',
  };
  const store = memoryStore({
    '.claude/skills/pdf/SKILL.md': skill,
    ...Object.fromEntries(
      Object.entries(fixtures).map(([name, text]) => [`.claude/skills/pdf/${name}`, text]),
    ),
    '.claude/skills/mismatch/SKILL.md': '---\nname: other\ndescription: Wrong folder.\n---\n',
    '.claude/skills/openknowledge/SKILL.md': openKnowledgeSkill,
    'notes/page.md': 'not a skill\n',
    '.openknowledge/skills/pdf/SKILL.md': skill,
  });
  const base = `skill://${brainId}`;

  expect((await rpc(store, 'resources/list', {})).result.resources).toEqual(
    expect.arrayContaining([
      {
        uri: `${base}/.claude/skills/pdf/SKILL.md`,
        name: 'pdf',
        description: 'Fill PDF forms.',
        mimeType: 'text/markdown',
      },
      {
        uri: `${base}/.claude/skills/openknowledge/SKILL.md`,
        name: 'openknowledge',
        description: 'Work in this OpenKnowledge project.',
        mimeType: 'text/markdown',
      },
    ]),
  );
  expect((await rpc(store, 'resources/list', {})).result.resources).toHaveLength(2);
  expect((await rpc(store, 'resources/templates/list', {})).result.resourceTemplates).toEqual([
    expect.objectContaining({ uriTemplate: 'skill://{brain}/{+path}' }),
  ]);

  const entry = (await rpc(store, 'skills/list', {})).result.skills.find(
    (listed: { name: string }) => listed.name === 'pdf',
  );
  expect(entry.resources).toHaveLength(6);
  for (const file of entry.resources) {
    const read = await rpc(store, 'resources/read', { uri: file.uri });
    const [content] = read.result.contents;
    expect(content).toEqual({ uri: file.uri, mimeType: file.mimeType, text: expect.any(String) });
    expect(`sha256:${createHash('sha256').update(content.text, 'utf8').digest('hex')}`).toBe(
      file.digest,
    );
    expect(Buffer.byteLength(content.text, 'utf8')).toBe(file.size);
  }
  for (const [name, text] of Object.entries(fixtures)) {
    const read = await rpc(store, 'resources/read', { uri: `${base}/.claude/skills/pdf/${name}` });
    expect(read.result.contents[0].text).toBe(text);
  }
  expect(
    (await rpc(store, 'resources/read', { uri: `${base}/.claude/skills/pdf/astral.txt` })).result
      .contents[0].mimeType,
  ).toBe('text/plain');
  expect(
    (await rpc(store, 'resources/read', { uri: `${base}/.claude/skills/openknowledge/SKILL.md` }))
      .result.contents[0].text,
  ).toBe(openKnowledgeSkill);

  for (const uri of [
    `skill://87654321-1234-4234-8234-123456789012/.claude/skills/pdf/SKILL.md`,
    `${base}/.claude/skills/other/../pdf/SKILL.md`,
    `${base}/.openknowledge/skills/pdf/SKILL.md`,
    `${base}/notes/page.md`,
    `${base}/.claude/skills/mismatch/SKILL.md`,
    `${base}/.claude/skills/pdf/missing.md`,
  ]) {
    const refused = await rpc(store, 'resources/read', { uri });
    expect(refused.result, uri).toBeUndefined();
    expect(refused.error.code, uri).toBe(-32602);
  }
});
