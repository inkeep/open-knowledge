import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  movePathRequest,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

const AGENT_HEADERS = {
  'openknowledge-session-id': 'agent-test',
  'openknowledge-session-name': 'Test Agent',
};

let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;
const skills = () =>
  createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: base(),
    validation: 'except-outputs',
    headers: AGENT_HEADERS,
  }).brains.skills;

const skillMd = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: ${body} skill.\n---\n\n# ${body}\n`;
const at = (...parts: string[]) => join(server.contentDir, ...parts);

function seedPair(name: string) {
  for (const [root, body] of [
    ['.agents/skills', 'Agents'],
    ['.claude/skills', 'Claude'],
  ] as const) {
    mkdirSync(at(root, name, 'references'), { recursive: true });
    writeFileSync(at(root, name, 'SKILL.md'), skillMd(name, body));
    writeFileSync(at(root, name, 'references', 'notes.md'), `${body} notes\n`);
  }
}

async function listedCopies(name: string): Promise<string[]> {
  const all = await skills().list({ brainId: LOCAL_BRAIN_ALIAS });
  return all.items
    .filter((skill) => skill.name === name)
    .flatMap((skill) => [skill.path, ...skill.forks.map((fork) => fork.path)]);
}

function seedAgentsSkill(name: string) {
  mkdirSync(at('.agents/skills', name), { recursive: true });
  writeFileSync(at('.agents/skills', name, 'SKILL.md'), skillMd(name, name));
}

async function seededAndListed(name: string) {
  seedPair(name);
  await pollUntil(
    async () => (await listedCopies(name)).length === 2,
    15_000,
    100,
    `both ${name} skills to list`,
  );
}

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

test('renaming one of two different same-named skills renames the .agents one and reports the other as kept', async () => {
  await seededAndListed('pair-move');

  const moved = await skills().rename({
    brainId: LOCAL_BRAIN_ALIAS,
    name: 'pair-move',
    toName: 'pair-moved',
  });

  expect(moved.warnings).toEqual([
    {
      code: 'skill_copy_kept',
      detail:
        'pair-move still exists in .claude/skills; it was made outside the skills API and was not renamed.',
    },
  ]);
  await pollUntil(
    () =>
      existsSync(at('.agents/skills/pair-moved/references/notes.md')) &&
      !existsSync(at('.agents/skills/pair-move')),
    15_000,
    100,
    'the renamed folder to hold the skill and nothing to remain at its old path',
  );
  expect(readFileSync(at('.agents/skills/pair-moved/SKILL.md'), 'utf8')).toContain('# Agents');
  expect(readFileSync(at('.claude/skills/pair-move/SKILL.md'), 'utf8')).toContain('# Claude');
});

test('renaming a skill that holds a references folder leaves nothing at its old path', async () => {
  mkdirSync(at('.agents/skills/solo-move/references'), { recursive: true });
  writeFileSync(at('.agents/skills/solo-move/SKILL.md'), skillMd('solo-move', 'Solo'));
  writeFileSync(at('.agents/skills/solo-move/references/notes.md'), 'Solo notes\n');
  await pollUntil(
    async () => (await listedCopies('solo-move')).length === 1,
    15_000,
    100,
    'the skill to list',
  );

  await skills().rename({ brainId: LOCAL_BRAIN_ALIAS, name: 'solo-move', toName: 'solo-moved' });

  await pollUntil(
    () =>
      existsSync(at('.agents/skills/solo-moved/references/notes.md')) &&
      !existsSync(at('.agents/skills/solo-move')),
    15_000,
    100,
    'the renamed folder to hold the skill and nothing to remain at its old path',
  );
  expect(readFileSync(at('.agents/skills/solo-moved/SKILL.md'), 'utf8')).toContain('# Solo');
});

test('duplicating one of two different same-named skills copies the .agents one', async () => {
  await seededAndListed('pair-dup');

  await skills().duplicate({
    brainId: LOCAL_BRAIN_ALIAS,
    name: 'pair-dup',
    toName: 'pair-dup-copy',
  });

  await pollUntil(
    async () => existsSync(at('.agents/skills/pair-dup-copy/SKILL.md')),
    15_000,
    100,
    'the duplicate',
  );
  expect(readFileSync(at('.agents/skills/pair-dup-copy/SKILL.md'), 'utf8')).toContain('# Agents');
});

test('renaming a file in one of two different same-named skills renames it in the .agents one', async () => {
  await seededAndListed('pair-file');

  const moved = await movePathRequest(server, {
    kind: 'file',
    fromPath: '.agents/skills/pair-file/references/notes.md',
    toPath: '.agents/skills/pair-file/references/renamed.md',
  });
  expect(moved.status).toBe(200);

  await pollUntil(
    async () => existsSync(at('.agents/skills/pair-file/references/renamed.md')),
    15_000,
    100,
    'the file rename',
  );
  expect(readFileSync(at('.agents/skills/pair-file/references/renamed.md'), 'utf8')).toBe(
    'Agents notes\n',
  );
  expect(existsSync(at('.claude/skills/pair-file/references/notes.md'))).toBe(true);
});

test('renaming a missing skill answers 404 and a taken name 409, changing nothing', async () => {
  seedAgentsSkill('lone-notes');
  seedAgentsSkill('lone-summary');
  await pollUntil(
    async () =>
      (await listedCopies('lone-notes')).length === 1 &&
      (await listedCopies('lone-summary')).length === 1,
    15_000,
    100,
    'both skills to list',
  );
  const statusOf = (name: string, toName: string) =>
    skills()
      .rename({ brainId: LOCAL_BRAIN_ALIAS, name, toName })
      .then(
        () => 200,
        (error: unknown) => classifyPublicApiError(error).status,
      );

  expect(await statusOf('lone-absent', 'lone-new')).toBe(404);
  expect(await statusOf('lone-notes', 'lone-summary')).toBe(409);
  expect(readFileSync(at('.agents/skills/lone-notes/SKILL.md'), 'utf8')).toContain('# lone-notes');
  expect(readFileSync(at('.agents/skills/lone-summary/SKILL.md'), 'utf8')).toContain(
    '# lone-summary',
  );
});
