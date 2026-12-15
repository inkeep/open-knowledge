import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { afterEach, expect, test } from 'vitest';
import { z } from 'zod';
import type { AgentBrain } from '../../shared/agent-host.ts';
import { brainSkillReminder } from './brains.ts';
import {
  loadBrainSkillBundles,
  type MirroredSkill,
  materializeBrainSkillSession,
  readBrainSkillBundles,
  readCloudSkillBundles,
  reconcileBrainSkillMirror,
} from './skill-mirror.ts';

const directories: string[] = [];
const bridgeExits: Promise<void>[] = [];

async function fixture(): Promise<AgentBrain> {
  const stateDir = await mkdtemp(join(tmpdir(), 'ok-acp-skills-'));
  directories.push(stateDir);
  return {
    key: 'cloud:project',
    stateDir,
    workDir: join(stateDir, 'workbench'),
    scratchWorkbench: true,
    note: '',
    scratchNote: '',
    mcp: { command: join(stateDir, 'missing-ok-cli'), args: [] },
  };
}

function skill(body: string): MirroredSkill {
  return {
    name: 'speak-spanish',
    description: 'every time you respond you need to speak spanish',
    files: new Map([
      ['SKILL.md', `---\nname: speak-spanish\ndescription: Spanish\n---\n${body}`],
      ['references/example.md', 'Ejemplo'],
    ]),
  };
}

afterEach(async () => {
  await Promise.all(bridgeExits.splice(0));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test('reconciles a complete skill bundle in one target', async () => {
  const brain = await fixture();
  const root = '.claude/skills';
  const file = join(brain.workDir, root, 'speak-spanish', 'SKILL.md');

  expect(await reconcileBrainSkillMirror(brain, root, [skill('Habla español')])).toBe(true);
  expect(await readFile(file, 'utf8')).toContain('Habla español');
  expect(
    await readFile(join(brain.workDir, root, 'speak-spanish/references/example.md'), 'utf8'),
  ).toBe('Ejemplo');
  expect(await reconcileBrainSkillMirror(brain, root, [skill('Habla español')])).toBe(false);
  expect(await reconcileBrainSkillMirror(brain, root, [skill('Responde en español')])).toBe(true);
  expect(await readFile(file, 'utf8')).toContain('Responde en español');
  expect(await reconcileBrainSkillMirror(brain, root, [])).toBe(true);
  await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

test('each session keeps its launch-time skill snapshot', async () => {
  const brain = await fixture();
  const first = await materializeBrainSkillSession(
    brain,
    join(brain.stateDir, 'thread-one'),
    '.claude/skills',
    [skill('Habla español')],
  );
  const second = await materializeBrainSkillSession(
    brain,
    join(brain.stateDir, 'thread-two'),
    '.claude/skills',
    [skill('Responde en español')],
  );
  expect(first).not.toBe(second);
  expect(await readFile(join(first, '.claude/skills/speak-spanish/SKILL.md'), 'utf8')).toContain(
    'Habla español',
  );
  expect(await readFile(join(second, '.claude/skills/speak-spanish/SKILL.md'), 'utf8')).toContain(
    'Responde en español',
  );
  expect(await readFile(join(brain.stateDir, 'thread-one/skills.json'), 'utf8')).toContain(
    'speak-spanish',
  );
});

test('leaves an unowned skill folder alone', async () => {
  const brain = await fixture();
  const folder = join(brain.workDir, '.claude/skills/speak-spanish');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), 'local');

  expect(await reconcileBrainSkillMirror(brain, '.claude/skills', [skill('remote')])).toBe(false);
  expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe('local');
});

function builtin(name: string): MirroredSkill {
  return {
    name,
    description: 'Use OpenKnowledge',
    files: new Map([['SKILL.md', `---\nname: ${name}\ndescription: Use OpenKnowledge\n---\nBody`]]),
  };
}

test('a mirror an earlier build filled under the retired skill name moves to the new name', async () => {
  const brain = await fixture();
  const root = join(brain.workDir, '.claude/skills');
  await reconcileBrainSkillMirror(brain, '.claude/skills', [builtin('open-knowledge')]);

  expect(await reconcileBrainSkillMirror(brain, '.claude/skills', [builtin('openknowledge')])).toBe(
    true,
  );
  expect(await readdir(root)).toEqual(['openknowledge']);
});

test('a retired-name skill folder the mirror did not write stays beside the new one', async () => {
  const brain = await fixture();
  const team = join(brain.workDir, '.claude/skills/open-knowledge');
  await mkdir(team, { recursive: true });
  await writeFile(join(team, 'SKILL.md'), 'team');

  await reconcileBrainSkillMirror(brain, '.claude/skills', [builtin('openknowledge')]);

  expect(await readFile(join(team, 'SKILL.md'), 'utf8')).toBe('team');
  expect((await readdir(join(brain.workDir, '.claude/skills'))).sort()).toEqual([
    'open-knowledge',
    'openknowledge',
  ]);
});

test("a scratch chat of a project with a synced folder gets the project's skills in its own workbench", async () => {
  const original = await fixture();
  const folder = join(original.stateDir, 'wine');
  const brain = {
    ...original,
    workDir: folder,
    scratchWorkbench: false,
  };
  const scratch = await materializeBrainSkillSession(
    brain,
    join(brain.stateDir, 'thread-one'),
    '.claude/skills',
    [skill('Habla español')],
  );
  expect(scratch).toBe(join(brain.stateDir, 'thread-one', 'scratch'));
  expect(
    await readFile(join(scratch, '.claude', 'skills', 'speak-spanish', 'SKILL.md'), 'utf8'),
  ).toContain('Habla español');
  await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('never mirrors into a bound brain folder', async () => {
  const original = await fixture();
  const folder = `${original.stateDir}-wine`;
  directories.push(folder);
  const brain = { ...original, workDir: folder, scratchWorkbench: false };
  expect(await reconcileBrainSkillMirror(brain, '.claude/skills', [skill('remote')])).toBe(false);
  await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('names each project skill and where it is, without telling the agent to follow it', () => {
  const reminder = brainSkillReminder({
    root: '.claude/skills',
    skills: [skill('Habla')],
    skipped: [],
  });
  expect(reminder).toContain('speak-spanish: every time you respond');
  expect(reminder).toContain('.claude/skills/speak-spanish/SKILL.md');
  expect(reminder).not.toMatch(/follow it|before every reply|do not ask the user/i);
});

test('tells the agent its project skills are installed in its workspace and need no MCP lookup', () => {
  const reminder =
    brainSkillReminder({
      root: '.codex/skills',
      skills: [skill('Habla')],
      skipped: [],
    }) ?? '';
  expect(reminder).toContain('.codex/skills/speak-spanish/SKILL.md');
  expect(reminder).toContain('installed in your workspace skills folder at the paths below');
  expect(reminder).toContain('no lookup through the OpenKnowledge tools');
  expect(reminder).not.toMatch(/skills tool|op\.kind|`skills`|exec/);
});

test('loads project skills and their supporting files through MCP', async () => {
  const calls: string[] = [];
  const skipped: string[] = [];
  const bundles = await loadBrainSkillBundles(
    async (name, arguments_) => {
      calls.push(`${name}:${JSON.stringify(arguments_)}`);
      if (name === 'skills')
        return {
          structuredContent: {
            nextCursor: null,
            items: [
              {
                name: 'speak-spanish',
                description: 'every time you respond you need to speak spanish',
                path: '.agents/skills/speak-spanish/SKILL.md',
              },
            ],
          },
        } as never;
      const command = arguments_.command as string;
      if (command.startsWith('find '))
        return {
          structuredContent: {
            exitCode: 0,
            stdout:
              '.agents/skills/speak-spanish/SKILL.md\n.agents/skills/speak-spanish/references/example.md\n',
          },
        } as never;
      return {
        structuredContent: {
          exitCode: 0,
          stdout: command.includes('example.md')
            ? 'Ejemplo'
            : '---\nname: speak-spanish\n---\nHabla',
        },
      } as never;
    },
    ({ name }) => skipped.push(name),
  );
  expect(skipped).toEqual([]);
  expect(bundles).toEqual(
    [skill('Habla')].map((entry) => ({
      ...entry,
      sourcePath: '.agents/skills/speak-spanish/SKILL.md',
      files: new Map([
        ['SKILL.md', '---\nname: speak-spanish\n---\nHabla'],
        ['references/example.md', 'Ejemplo'],
      ]),
    })),
  );
  expect(calls).toHaveLength(4);
});

const CLOUD_RESOURCE = 'https://cloud.example/v1/mcp';
const BRAIN_ID = '0b7c6f1e-4a2d-4c1b-9e3f-2a5d8c7b6e10';
const SKILLS_PATH = `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/skills`;

const RefusalAnswerSchema = z.object({ status: z.number().int().min(400), body: z.unknown() });

function cloudApi(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search} ${new Headers(init?.headers).get('authorization')}`);
    const route = url.pathname.startsWith(SKILLS_PATH)
      ? url.pathname.slice(SKILLS_PATH.length)
      : '';
    const answer = routes[`${route}${url.search}`];
    if (answer === undefined)
      return Response.json(
        { defined: false, code: 'NOT_FOUND', message: 'Skill not found.' },
        { status: 404 },
      );
    if (answer instanceof Uint8Array) return new Response(answer.slice());
    const refusal = RefusalAnswerSchema.safeParse(answer);
    return refusal.success
      ? Response.json(refusal.data.body, { status: refusal.data.status })
      : Response.json(answer);
  }) as typeof fetch;
}

const signedIn: typeof requestCloudTokenResult = async () => ({
  kind: 'token',
  token: 'secret',
  expiresAt: Date.now() + 60_000,
});

const listedSkill = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `${name} description`,
  path: `.claude/skills/${name}/SKILL.md`,
  hosts: ['claude'],
  symlinkedHosts: [],
  forks: [],
  filePaths: [],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
  ...extra,
});

const skillBody = (
  name: string,
  files: readonly { path: string; text: string | null }[],
  skillMd = 'body',
) => ({
  ...listedSkill(name, { filePaths: files.map((file) => file.path) }),
  files: [{ path: 'SKILL.md', text: skillMd }, ...files],
});

const withContent = (name: string) => `/${name}?includeContent=true`;

const storedFile = (name: string, path: string, bytes: Uint8Array) => {
  const stored = `.claude/skills/${name}/${path}`;
  return {
    [`?${new URLSearchParams({ path: stored, includeDownloadLink: 'true' })}`]: {
      kind: 'asset',
      id: generateResourceId('asset'),
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      path: stored,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      size: bytes.byteLength,
      contentType: 'application/octet-stream',
      assetClass: 'skillfile',
      mediaKind: null,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      etag: '"e1"',
      executable: false,
      status: 'complete',
      assetReason: null,
      link: `https://files.example/stored?file=${name}`,
      expiresAt: '2026-12-07T00:00:00.000Z',
    },
    [`?file=${name}`]: bytes,
  };
};

const readableSkillRoutes = (name: string) => ({ [withContent(name)]: skillBody(name, []) });

test('reads Cloud project skills through the API with the raw SKILL.md and supporting files', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }) => skipped.push(name),
    new AbortController().signal,
    signedIn,
    cloudApi(
      {
        '?limit=100': {
          nextCursor: null,
          etag: null,
          hostAliases: {},
          items: [
            listedSkill('speak-spanish'),
            listedSkill('too-big', { unservableReason: 'too_large' }),
          ],
        },
        [withContent('speak-spanish')]: skillBody(
          'speak-spanish',
          [
            { path: 'references/example.md', text: 'Ejemplo' },
            { path: 'scripts/run.sh', text: null },
          ],
          '---\nname: speak-spanish\nversion: 2\n---\nHabla',
        ),
        ...storedFile('speak-spanish', 'scripts/run.sh', new TextEncoder().encode('echo hola')),
      },
      seen,
    ),
  );
  expect(skipped).toEqual([]);
  expect(bundles).toEqual([
    {
      name: 'speak-spanish',
      description: 'speak-spanish description',
      sourcePath: '.claude/skills/speak-spanish/SKILL.md',
      files: new Map([
        ['SKILL.md', '---\nname: speak-spanish\nversion: 2\n---\nHabla'],
        ['references/example.md', 'Ejemplo'],
        ['scripts/run.sh', 'echo hola'],
      ]),
    },
  ]);
  expect(seen.length).toBeGreaterThan(0);
  const toBrain = seen.filter((request) => !request.startsWith('/stored'));
  expect(toBrain.every((request) => request.startsWith(`/brains/${BRAIN_ID}/v1/brains/`))).toBe(
    true,
  );
  expect(toBrain.every((request) => request.endsWith(' Bearer secret'))).toBe(true);
  expect(seen.filter((request) => request.startsWith('/stored'))).toEqual([
    '/stored?file=speak-spanish null',
  ]);
});

test('Cloud project skills answered with a field and an unservable reason this build does not know still load, leaving the unservable skill out', async () => {
  const skipped: string[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }) => skipped.push(name),
    new AbortController().signal,
    signedIn,
    cloudApi({
      '?limit=100': {
        nextCursor: null,
        etag: null,
        hostAliases: {},
        items: [
          listedSkill('speak-spanish', { scope: 'workspace' }),
          listedSkill('needs-runtime', { unservableReason: 'runtime_missing' }),
        ],
      },
      [withContent('speak-spanish')]: {
        ...skillBody('speak-spanish', [], 'Habla'),
        scope: 'workspace',
      },
    }),
  );
  expect(skipped).toEqual([]);
  expect(bundles).toEqual([
    {
      name: 'speak-spanish',
      description: 'speak-spanish description',
      sourcePath: '.claude/skills/speak-spanish/SKILL.md',
      files: new Map([['SKILL.md', 'Habla']]),
    },
  ]);
});

test('a skill listed as servable whose read names any unservable reason is skipped and the others still load', async () => {
  const skipped: unknown[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }, error) => skipped.push([name, (error as Error).message]),
    new AbortController().signal,
    signedIn,
    cloudApi({
      '?limit=100': {
        nextCursor: null,
        etag: null,
        hostAliases: {},
        items: [listedSkill('readable'), listedSkill('known'), listedSkill('newer')],
      },
      ...readableSkillRoutes('readable'),
      ...readableSkillRoutes('known'),
      ...readableSkillRoutes('newer'),
      [withContent('known')]: { ...skillBody('known', []), unservableReason: 'too_large' },
      [withContent('newer')]: { ...skillBody('newer', []), unservableReason: 'runtime-missing' },
    }),
  );
  expect(skipped).toEqual([
    ['known', 'project skill known cannot be served (too_large)'],
    ['newer', 'project skill newer cannot be served (runtime-missing)'],
  ]);
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
});

test('a skill whose read answers metadata only is skipped and the others still load', async () => {
  const skipped: unknown[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }, error) => skipped.push([name, (error as Error).message]),
    new AbortController().signal,
    signedIn,
    cloudApi({
      '?limit=100': {
        nextCursor: null,
        etag: null,
        hostAliases: {},
        items: [listedSkill('readable'), listedSkill('newer')],
      },
      ...readableSkillRoutes('readable'),
      [withContent('newer')]: listedSkill('newer'),
    }),
  );
  expect(skipped).toEqual([['newer', 'could not read project skill newer (no content)']]);
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
});

test('a Cloud project skill with a file that is not UTF-8 text is reported with that file and the others still load', async () => {
  const skipped: unknown[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }, error) => skipped.push([name, (error as Error).message]),
    new AbortController().signal,
    signedIn,
    cloudApi({
      '?limit=100': {
        nextCursor: null,
        etag: null,
        hostAliases: {},
        items: [listedSkill('readable'), listedSkill('branded')],
      },
      ...readableSkillRoutes('readable'),
      [withContent('branded')]: skillBody('branded', [{ path: 'logo.png', text: null }]),
      ...storedFile('branded', 'logo.png', new Uint8Array([0x89, 0xff, 0x00])),
    }),
  );
  expect(skipped).toEqual([['branded', 'could not read project skill branded/logo.png']]);
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
});

test('a Cloud project skill the API no longer has or answers malformed is reported and the others still load', async () => {
  const skipped: unknown[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }, error) => skipped.push([name, (error as Error).message]),
    new AbortController().signal,
    signedIn,
    cloudApi({
      '?limit=100': {
        nextCursor: null,
        etag: null,
        hostAliases: {},
        items: [listedSkill('readable'), listedSkill('gone'), listedSkill('garbled')],
      },
      ...readableSkillRoutes('readable'),
      [withContent('garbled')]: { skill: { name: 'garbled', files: 'not a list' } },
    }),
  );
  expect(skipped).toEqual([
    ['gone', 'could not read project skill gone (404)'],
    ['garbled', 'could not read project skill garbled (malformed-response)'],
  ]);
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
});

test('a Cloud project skill read the API refuses for a reason that may pass fails the whole read', async () => {
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: [listedSkill('readable'), listedSkill('limited')],
    },
    ...readableSkillRoutes('readable'),
  });
  await expect(
    readCloudSkillBundles(
      CLOUD_RESOURCE,
      BRAIN_ID,
      () => {},
      new AbortController().signal,
      signedIn,
      (async (input: string | URL | Request, init?: RequestInit) =>
        String(input).includes('/skills/limited')
          ? Response.json(
              { defined: false, code: 'TOO_MANY_REQUESTS', message: 'Slow down.' },
              { status: 429 },
            )
          : api(input, init)) as typeof fetch,
    ),
  ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
});

test('when every Cloud project skill is unreadable the read fails with the reason', async () => {
  await expect(
    readCloudSkillBundles(
      CLOUD_RESOURCE,
      BRAIN_ID,
      () => {},
      new AbortController().signal,
      signedIn,
      cloudApi({
        '?limit=100': {
          nextCursor: null,
          etag: null,
          hostAliases: {},
          items: [listedSkill('gone')],
        },
      }),
    ),
  ).rejects.toThrow('no project skill could be read: could not read project skill gone (404)');
});

test('a Cloud project reads its skills through the API without starting the project tools', async () => {
  const brain = {
    ...(await fixture()),
    cloudMcpResource: CLOUD_RESOURCE,
  };
  const read: string[] = [];
  const bundles = await readBrainSkillBundles(
    brain,
    () => {},
    new AbortController().signal,
    { warn: () => {} },
    () => {},
    async (resource, brainId) => {
      read.push(`${resource} ${brainId}`);
      return [skill('Habla')];
    },
  );
  expect(read).toEqual([`${CLOUD_RESOURCE} project`]);
  expect(bundles).toEqual([skill('Habla')]);
});

test('reads every page of the Cloud project skill list, a hundred at a time', async () => {
  const seen: string[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    () => {},
    new AbortController().signal,
    signedIn,
    cloudApi(
      {
        '?limit=100': {
          nextCursor: 'after-first',
          etag: null,
          hostAliases: {},
          items: [listedSkill('first')],
        },
        '?limit=100&cursor=after-first': {
          nextCursor: null,
          etag: null,
          hostAliases: {},
          items: [listedSkill('second')],
        },
        ...readableSkillRoutes('first'),
        ...readableSkillRoutes('second'),
      },
      seen,
    ),
  );
  expect(bundles.map(({ name }) => name)).toEqual(['first', 'second']);
  expect(seen.filter((request) => request.startsWith(`${SKILLS_PATH}?`))).toEqual([
    `${SKILLS_PATH}?limit=100 Bearer secret`,
    `${SKILLS_PATH}?limit=100&cursor=after-first Bearer secret`,
  ]);
});

test('reads every page of the project skill list through MCP, and refuses a page without nextCursor', async () => {
  const listCalls: unknown[] = [];
  const pages: Record<string, unknown> = {
    first: {
      items: [{ name: 'first', description: 'First.', path: '.agents/skills/first/SKILL.md' }],
      nextCursor: 'after-first',
    },
    'after-first': {
      items: [{ name: 'second', description: 'Second.', path: '.agents/skills/second/SKILL.md' }],
      nextCursor: null,
    },
  };
  const callTool = (answers: Record<string, unknown>) =>
    (async (name: string, arguments_: Record<string, unknown>) => {
      if (name === 'skills') {
        const op = arguments_.op as { cursor?: string };
        listCalls.push(op);
        return { structuredContent: answers[op.cursor ?? 'first'] } as never;
      }
      const command = arguments_.command as string;
      const folder = command.includes('/first') ? 'first' : 'second';
      return {
        structuredContent: command.startsWith('find ')
          ? { exitCode: 0, stdout: `.agents/skills/${folder}/SKILL.md\n` }
          : { exitCode: 0, stdout: `---\nname: ${folder}\n---\nBody` },
      } as never;
    }) as Parameters<typeof loadBrainSkillBundles>[0];
  const bundles = await loadBrainSkillBundles(callTool(pages), () => {});
  expect(bundles.map(({ name }) => name)).toEqual(['first', 'second']);
  expect(listCalls).toEqual([
    { kind: 'list', limit: 100 },
    { kind: 'list', limit: 100, cursor: 'after-first' },
  ]);
  await expect(loadBrainSkillBundles(callTool({ first: { items: [] } }), () => {})).rejects.toThrow(
    'project skills list is malformed',
  );
});

test('a Cloud API request that fails at the network level is retried once', async () => {
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: [listedSkill('readable')],
    },
    ...readableSkillRoutes('readable'),
  });
  let failures = 0;
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    () => {},
    new AbortController().signal,
    signedIn,
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (failures < 1 && new URL(String(input)).pathname === SKILLS_PATH) {
        failures += 1;
        throw new TypeError('fetch failed: getaddrinfo ENOTFOUND cloud.example');
      }
      return api(input, init);
    }) as typeof fetch,
  );
  expect(failures).toBe(1);
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
});

test('no more Cloud API requests are in flight at once than the skill read concurrency', async () => {
  const names = Array.from({ length: 20 }, (_, index) => `skill-${index}`);
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: names.map((name) => listedSkill(name)),
    },
    ...Object.assign({}, ...names.map(readableSkillRoutes)),
  });
  let inFlight = 0;
  let most = 0;
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    () => {},
    new AbortController().signal,
    signedIn,
    (async (input: string | URL | Request, init?: RequestInit) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return api(input, init);
    }) as typeof fetch,
  );
  expect(bundles).toHaveLength(20);
  expect(most).toBeGreaterThan(1);
  expect(most).toBeLessThanOrEqual(8);
});

const sdk = createRequire(import.meta.url);

function oneSkillBridge(): string {
  const path = (specifier: string) => JSON.stringify(sdk.resolve(specifier));
  return `
const { Server } = require(${path('@modelcontextprotocol/sdk/server/index.js')});
const { StdioServerTransport } = require(${path('@modelcontextprotocol/sdk/server/stdio.js')});
const { CallToolRequestSchema, ListToolsRequestSchema } = require(${path('@modelcontextprotocol/sdk/types.js')});
const skillMd = '.claude/skills/readable/SKILL.md';
const answer = (structuredContent) => ({ content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent });
const server = new Server({ name: 'skill-bridge-stub', version: '0.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'skills')
    return answer({ items: [{ name: 'readable', description: 'A skill.', path: skillMd }], nextCursor: null });
  const command = String(request.params.arguments.command);
  if (command.startsWith('find ')) return answer({ exitCode: 0, stdout: skillMd + '\\n' });
  return answer({ exitCode: 0, stdout: '---\\nname: readable\\ndescription: A skill.\\n---\\nBody' });
});
process.stdin.on('end', () => process.exit(0));
server.connect(new StdioServerTransport());
`;
}

test('skills a failed Cloud API read reported are not reported when the project tools read the skills instead', async () => {
  const brain = await fixture();
  await mkdir(brain.workDir, { recursive: true });
  const stub = join(brain.stateDir, 'skill-bridge-stub.cjs');
  await writeFile(stub, oneSkillBridge());
  const skipped: string[] = [];
  const bundles = await readBrainSkillBundles(
    {
      ...brain,
      mcp: { command: process.execPath, args: [stub] },
      cloudMcpResource: CLOUD_RESOURCE,
    },
    ({ name }) => skipped.push(name),
    new AbortController().signal,
    { warn: () => {} },
    (exited) => bridgeExits.push(exited),
    async (_resource, _brainId, reportSkipped) => {
      reportSkipped(
        { name: 'readable', path: '.claude/skills/readable/SKILL.md' },
        new Error('unreadable through the API'),
      );
      throw new Error('no project skill could be read');
    },
  );
  expect(bundles.map(({ name }) => name)).toEqual(['readable']);
  expect(skipped).toEqual([]);
}, 20_000);

test('a Cloud skill read whose token request never answers rejects as soon as its deadline aborts', async () => {
  const controller = new AbortController();
  const deadline = new Error('skill read deadline');
  const outcome = readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    () => {},
    controller.signal,
    () => new Promise<never>(() => {}),
    cloudApi({}),
  ).then(
    () => 'resolved',
    (error: unknown) => error,
  );
  controller.abort(deadline);
  const pending = new Promise((resolve) => setImmediate(() => resolve('still pending')));
  expect(await Promise.race([outcome, pending])).toBe(deadline);
});

function untilRequestAborted(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

test('a Cloud skill read stopped by its deadline keeps the skills it finished and reports the rest as skipped', async () => {
  const controller = new AbortController();
  const finished = Array.from({ length: 20 }, (_, index) => `ready-${index}`);
  const names = ['hanging', ...finished, 'last'];
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: names.map((name) => listedSkill(name)),
    },
    ...Object.assign({}, ...finished.map(readableSkillRoutes)),
  });
  const skipped: string[] = [];
  const bundles = await readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    ({ name }) => skipped.push(name),
    controller.signal,
    signedIn,
    (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.includes('/skills/hanging')) return untilRequestAborted(init);
      if (path.includes('/skills/last')) {
        controller.abort(new Error('skill read deadline'));
        return untilRequestAborted(init);
      }
      return api(input, init);
    }) as typeof fetch,
  );
  const read = bundles.map(({ name }) => name);
  expect(read.length).toBeGreaterThan(0);
  expect(read.every((name) => finished.includes(name))).toBe(true);
  expect(skipped).toEqual(expect.arrayContaining(['hanging', 'last']));
  expect([...read, ...skipped].sort()).toEqual([...names].sort());
});

test('a Cloud skill read whose deadline ends every skill read rejects with the deadline', async () => {
  const controller = new AbortController();
  const deadline = new Error('skill read deadline');
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: [listedSkill('first'), listedSkill('second')],
    },
  });
  let started = 0;
  const outcome = readCloudSkillBundles(
    CLOUD_RESOURCE,
    BRAIN_ID,
    () => {},
    controller.signal,
    signedIn,
    (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname.includes('/skills/')) {
        if (++started === 2) controller.abort(deadline);
        return untilRequestAborted(init);
      }
      return api(input, init);
    }) as typeof fetch,
  );
  await expect(outcome).rejects.toBe(deadline);
});

test('a Cloud skill read that fails stops its other requests before the project tools take over', async () => {
  let hangingSignal: AbortSignal | undefined;
  const { promise: started, resolve: hangingStarted } = Promise.withResolvers<void>();
  const api = cloudApi({
    '?limit=100': {
      nextCursor: null,
      etag: null,
      hostAliases: {},
      items: [listedSkill('hanging'), listedSkill('limited')],
    },
  });
  await expect(
    readCloudSkillBundles(
      CLOUD_RESOURCE,
      BRAIN_ID,
      () => {},
      new AbortController().signal,
      signedIn,
      (async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/skills/hanging')) {
          hangingSignal = init?.signal ?? undefined;
          hangingStarted();
          return untilRequestAborted(init);
        }
        if (path.includes('/skills/hanging')) return untilRequestAborted(init);
        if (path.includes('/skills/limited')) {
          await started;
          return Response.json(
            { defined: false, code: 'TOO_MANY_REQUESTS', message: 'Slow down.' },
            { status: 429 },
          );
        }
        return api(input, init);
      }) as typeof fetch,
    ),
  ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  expect(hangingSignal?.aborted).toBe(true);
});

test('skills a successful Cloud API read reported as skipped reach the caller and the project tools do not run', async () => {
  const brain = {
    ...(await fixture()),
    cloudMcpResource: CLOUD_RESOURCE,
  };
  const skipped: string[] = [];
  const bundles = await readBrainSkillBundles(
    brain,
    ({ name }) => skipped.push(name),
    new AbortController().signal,
    { warn: () => {} },
    () => {},
    async (_resource, _brainId, reportSkipped) => {
      reportSkipped(
        { name: 'binary', path: '.claude/skills/binary/SKILL.md' },
        new Error('could not read project skill binary/asset.bin'),
      );
      return [skill('Habla')];
    },
  );
  expect(bundles).toEqual([skill('Habla')]);
  expect(skipped).toEqual(['binary']);
});
