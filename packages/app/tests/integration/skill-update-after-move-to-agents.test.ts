import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  recheckLocalFiles,
  type TestServer,
} from './test-harness.ts';

const AGENT_HEADERS = {
  'openknowledge-session-id': 'agent-test',
  'openknowledge-session-name': 'Test Agent',
};
const NAME = 'tide-log';

let srcRoot: string;
let server: TestServer;
const base = () => `http://127.0.0.1:${server.port}`;
const skills = () =>
  createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: base(),
    validation: 'except-outputs',
    headers: AGENT_HEADERS,
  }).brains.skills;

const skillMd = (heading: string) =>
  `---\nname: ${NAME}\ndescription: Use when logging tides.\n---\n\n${heading}\n`;

async function send(method: string, path: string, body: unknown) {
  const res = await cliFetch(`${base()}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...AGENT_HEADERS },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function listed() {
  const all = await skills().list({ brainId: LOCAL_BRAIN_ALIAS });
  return all.items.filter((skill) => skill.name === NAME);
}

const agentsMd = () => join(server.contentDir, '.agents/skills', NAME, 'SKILL.md');
const claudeDir = () => join(server.contentDir, '.claude/skills', NAME);

beforeAll(async () => {
  srcRoot = mkdtempSync(join(tmpdir(), 'ok-update-after-move-src-'));
  server = await createTestServer();
  mkdirSync(join(server.contentDir, '.claude'), { recursive: true });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(srcRoot, { recursive: true, force: true });
});

test('an imported skill whose identical .claude copy became a link still updates and reverts in its .agents folder, leaving the link', async () => {
  const source = join(srcRoot, NAME);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), skillMd('# Installed'));
  const imported = await send('POST', `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/import`, { source });
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  expect(lstatSync(join(server.contentDir, '.agents/skills', NAME)).isDirectory()).toBe(true);
  mkdirSync(claudeDir(), { recursive: true });
  writeFileSync(join(claudeDir(), 'SKILL.md'), readFileSync(agentsMd(), 'utf8'));

  await recheckLocalFiles(server);
  await skills().moveToAgents({ brainId: LOCAL_BRAIN_ALIAS, name: NAME });
  await pollUntil(async () => lstatSync(claudeDir()).isSymbolicLink(), 15_000, 100, 'the link');
  await pollUntil(
    async () => (await listed()).some((skill) => skill.origin !== null),
    15_000,
    100,
    'the moved skill to list with its origin',
  );
  expect(await listed()).toEqual([
    expect.objectContaining({ origin: expect.objectContaining({ source }) }),
  ]);

  const check = () => skills().upstream.get({ brainId: LOCAL_BRAIN_ALIAS, name: NAME });
  expect(await check()).toMatchObject({ updateAvailable: false });
  writeFileSync(join(source, 'SKILL.md'), skillMd('# Updated'));
  expect(await check()).toMatchObject({ updateAvailable: true });

  await skills().reimport({ params: { brainId: LOCAL_BRAIN_ALIAS, name: NAME } });
  await pollUntil(
    async () => readFileSync(agentsMd(), 'utf8').includes('# Updated'),
    15_000,
    100,
    'the update to land in .agents',
  );
  expect(lstatSync(claudeDir()).isSymbolicLink()).toBe(true);
  expect(realpathSync(claudeDir())).toBe(
    realpathSync(join(server.contentDir, '.agents/skills', NAME)),
  );
  expect(readdirSync(join(server.contentDir, '.claude/skills'))).toEqual([NAME]);
  expect(await check()).toMatchObject({ updateAvailable: false });
  expect((await listed()).length).toBe(1);

  const edited = await send('PUT', `/v1/brains/${LOCAL_BRAIN_ALIAS}/skills/${NAME}`, {
    body: '# Edited\n',
    frontmatter: { name: NAME, description: 'Use when logging tides.' },
  });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  await pollUntil(
    async () => readFileSync(agentsMd(), 'utf8').includes('# Edited'),
    15_000,
    100,
    'the edit to land in .agents',
  );
  await pollUntil(
    async () => (await listed())[0]?.revertable === true,
    15_000,
    100,
    'the moved skill to list as revertable',
  );
  await skills().revert({ params: { brainId: LOCAL_BRAIN_ALIAS, name: NAME } });
  await pollUntil(
    async () => readFileSync(agentsMd(), 'utf8').includes('# Updated'),
    15_000,
    100,
    'the revert to land in .agents',
  );
  expect(lstatSync(claudeDir()).isSymbolicLink()).toBe(true);
});
