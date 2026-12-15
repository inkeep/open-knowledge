import { afterEach, expect, test, vi } from 'vitest';
import { consoleRuntimeLoggerFactory, setRuntimeLoggerFactory } from '../../../runtime-logger.ts';
import { brainSkillsSchema } from './schemas.ts';
import {
  BRAIN_SKILLS_CATALOG_WAIT_MS,
  SKILLS_HINT_META_KEY,
  withBrainSkills,
} from './skills-hint.ts';
import { toolResult } from './tool-result.ts';

afterEach(() => {
  vi.useRealTimers();
  setRuntimeLoggerFactory(consoleRuntimeLoggerFactory);
});

test('a catalog read that never settles gives up after the bounded wait and keeps the result', async () => {
  vi.useFakeTimers();
  const result = {
    content: [{ type: 'text' as const, text: '{"stdout":"x"}' }],
    structuredContent: { stdout: 'x' },
  };
  let settled = false;
  const pending = withBrainSkills(
    result,
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    {
      projectId: '66666666-6666-4666-8666-666666666666',
      catalog: {
        listServedSkills: () => new Promise(() => {}),
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
    },
  ).then((hinted) => {
    settled = true;
    return hinted;
  });

  await vi.advanceTimersByTimeAsync(BRAIN_SKILLS_CATALOG_WAIT_MS - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);

  expect(BRAIN_SKILLS_CATALOG_WAIT_MS).toBe(1_000);
  await expect(pending).resolves.toEqual({ result, outcome: 'catalog-error' });
});

test('a catalog read that timed out is not reused, so the next call starts a fresh one', async () => {
  vi.useFakeTimers();
  let reads = 0;
  const source = {
    projectId: '88888888-8888-4888-8888-888888888888',
    catalog: {
      listServedSkills: () => {
        reads += 1;
        return new Promise<never>(() => {});
      },
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
  };
  const result = { content: [], structuredContent: { stdout: 'x' } };
  const attach = { [SKILLS_HINT_META_KEY]: { kind: 'attach' } };

  const first = withBrainSkills(result, attach, source);
  await vi.advanceTimersByTimeAsync(BRAIN_SKILLS_CATALOG_WAIT_MS);
  await expect(first).resolves.toEqual({ result, outcome: 'catalog-error' });
  const second = withBrainSkills(result, attach, source);
  await vi.advanceTimersByTimeAsync(BRAIN_SKILLS_CATALOG_WAIT_MS);
  await expect(second).resolves.toEqual({ result, outcome: 'catalog-error' });

  expect(reads).toBe(2);
});

test('a catalog that fails and a catalog that is late leave different warnings, and the error', async () => {
  const warnings: { name: string; data: unknown; message: string }[] = [];
  const ignore = () => {};
  setRuntimeLoggerFactory((name) => ({
    error: ignore,
    warn: (data, message) => warnings.push({ name, data, message }),
    info: ignore,
    debug: ignore,
  }));
  const result = { content: [], structuredContent: { stdout: 'x' } };
  const attach = { [SKILLS_HINT_META_KEY]: { kind: 'attach' } };
  const source = (listServedSkills: () => Promise<never>) => ({
    projectId: '66666666-6666-4666-8666-666666666666',
    catalog: {
      listServedSkills,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
  });
  const offline = new Error('skill store offline');

  await expect(
    withBrainSkills(
      result,
      attach,
      source(() => Promise.reject(offline)),
    ),
  ).resolves.toEqual({ result, outcome: 'catalog-error' });
  vi.useFakeTimers();
  const late = withBrainSkills(
    result,
    attach,
    source(() => new Promise(() => {})),
  );
  await vi.advanceTimersByTimeAsync(BRAIN_SKILLS_CATALOG_WAIT_MS);
  await expect(late).resolves.toEqual({ result, outcome: 'catalog-error' });

  expect(warnings).toEqual([
    {
      name: 'mcp:brain-skills-hint',
      data: { brainId: '66666666-6666-4666-8666-666666666666', err: offline },
      message: 'project skills hint left out: the skills catalog could not be read',
    },
    {
      name: 'mcp:brain-skills-hint',
      data: {
        brainId: '66666666-6666-4666-8666-666666666666',
        waitMs: BRAIN_SKILLS_CATALOG_WAIT_MS,
      },
      message: 'project skills hint left out: the skills catalog did not answer in time',
    },
  ]);
});

test('concurrent hinted calls on one brain share one catalog read, and a later call reads again', async () => {
  let reads = 0;
  let release: () => void = () => {};
  const catalog = {
    listServedSkills: async () => {
      reads += 1;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      await promise;
      return [
        {
          name: 'tasting',
          path: '.claude/skills/tasting',
          copies: ['.claude/skills/tasting'],
          files: [],
          servable: true as const,
          description: 'Taste.',
          frontmatter: { name: 'tasting', description: 'Taste.' },
        },
      ];
    },
    readServedSkill: async () => undefined,
    readServedSkillFile: async () => undefined,
  };
  const source = { projectId: '77777777-7777-4777-8777-777777777777', catalog };
  const result = { content: [], structuredContent: { stdout: 'x' } };
  const attach = { [SKILLS_HINT_META_KEY]: { kind: 'attach' } };

  const first = withBrainSkills(result, attach, source);
  const second = withBrainSkills(result, attach, source);
  await vi.waitFor(() => expect(reads).toBe(1));
  release();
  expect((await first).outcome).toBe('attached');
  expect((await second).outcome).toBe('attached');
  expect(reads).toBe(1);

  const third = withBrainSkills(result, attach, source);
  await vi.waitFor(() => expect(reads).toBe(2));
  release();
  expect((await third).outcome).toBe('attached');
});

test('an older read that settles late leaves the newer shared read in place for the next call', async () => {
  vi.useFakeTimers();
  const pending: ((skills: never[]) => void)[] = [];
  const source = {
    projectId: '99999999-9999-4999-8999-999999999999',
    catalog: {
      listServedSkills: () =>
        new Promise<never[]>((resolve) => {
          pending.push(resolve);
        }),
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
  };
  const result = { content: [], structuredContent: { stdout: 'x' } };
  const attach = { [SKILLS_HINT_META_KEY]: { kind: 'attach' } };

  const first = withBrainSkills(result, attach, source);
  await vi.advanceTimersByTimeAsync(BRAIN_SKILLS_CATALOG_WAIT_MS);
  await expect(first).resolves.toEqual({ result, outcome: 'catalog-error' });
  const second = withBrainSkills(result, attach, source);
  await vi.advanceTimersByTimeAsync(0);
  expect(pending).toHaveLength(2);
  pending[0]?.([]);
  await vi.advanceTimersByTimeAsync(0);
  const third = withBrainSkills(result, attach, source);
  await vi.advanceTimersByTimeAsync(0);

  expect(pending).toHaveLength(2);
  pending[1]?.([]);
  await expect(second).resolves.toEqual({ result, outcome: 'no-skills' });
  await expect(third).resolves.toEqual({ result, outcome: 'no-skills' });
});

test('an attached hint keeps every image block and refreshes only the JSON mirror of the result', async () => {
  const structuredContent = { stdout: '', filesRead: [{ path: '/brain/img/logo.png' }] };
  const image = { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const caption = { type: 'text' as const, text: 'Image /img/logo.png (image/png, 8 bytes).' };
  const result = {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }, caption, image],
    structuredContent,
  };
  const source = {
    projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    catalog: {
      listServedSkills: async () => [
        {
          name: 'tasting',
          path: '.claude/skills/tasting',
          copies: ['.claude/skills/tasting'],
          files: [],
          servable: true as const,
          description: 'Taste.',
          frontmatter: { name: 'tasting', description: 'Taste.' },
        },
      ],
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
  };

  const hinted = await withBrainSkills(
    result,
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    source,
  );

  expect(hinted.outcome).toBe('attached');
  expect(hinted.result.structuredContent).toMatchObject({
    ...structuredContent,
    brainSkills: { skills: [{ name: 'tasting', path: '.claude/skills/tasting/SKILL.md' }] },
  });
  expect(hinted.result.content).toEqual([
    { type: 'text', text: JSON.stringify(hinted.result.structuredContent) },
    caption,
    image,
  ]);
});

test('an attached hint keeps a read output once, as readable text after the refreshed JSON head', async () => {
  const stdout = `${'say "hi"\tthen \\ go\n'.repeat(3)}`;
  const read = toolResult({ stdout, stderr: '', exitCode: 0, cwd: '/brain', wrote: [] });
  const source = {
    projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    catalog: {
      listServedSkills: async () => [
        {
          name: 'tasting',
          path: '.claude/skills/tasting',
          copies: ['.claude/skills/tasting'],
          files: [],
          servable: true as const,
          description: 'Taste.',
          frontmatter: { name: 'tasting', description: 'Taste.' },
        },
      ],
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
  };

  const hinted = await withBrainSkills(
    read,
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    source,
  );

  expect(hinted.outcome).toBe('attached');
  expect(hinted.result.content).toEqual(toolResult(hinted.result.structuredContent ?? {}).content);
  const text = hinted.result.content[0]?.type === 'text' ? hinted.result.content[0].text : '';
  expect(text.endsWith(`stdout:\n${stdout}`)).toBe(true);
  expect(JSON.parse(text.slice(0, text.indexOf('\n\n')))).toMatchObject({
    brainSkills: { skills: [{ name: 'tasting' }] },
  });
});

test('a hint too small for every skill still names each one, within 1 KB', async () => {
  const long = 'Explains every step of a long procedure in detail. '.repeat(6);
  const names = [
    'openknowledge',
    'architecture-notes',
    'customer-calls',
    'daily-standups',
    'decision-records',
    'release-notes',
  ];
  const skills = names.map((name) => ({
    name,
    path: `.agents/skills/${name}`,
    copies: [],
    files: [],
    servable: true as const,
    description: long,
    frontmatter: {},
  }));
  const hinted = await withBrainSkills(
    { content: [], structuredContent: { stdout: 'x' } },
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    {
      projectId: '99999999-9999-4999-8999-999999999999',
      catalog: {
        listServedSkills: async () => skills,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
    },
  );
  const hint = hinted.result.structuredContent?.brainSkills as {
    skills: { name: string }[];
    more?: string;
  };
  expect(Buffer.byteLength(JSON.stringify(hint), 'utf8')).toBeLessThanOrEqual(1024);
  expect(hint.skills[0]?.name).toBe('openknowledge');
  expect(hint.skills.length).toBeLessThan(names.length);
  for (const name of names)
    expect(hint.skills.some((skill) => skill.name === name) || hint.more?.includes(name)).toBe(
      true,
    );
});

test('a hint whose omitted names alone overflow 1 KB falls back to a bare count', async () => {
  const names = [
    'openknowledge',
    ...Array.from(
      { length: 60 },
      (_, i) => `a-rather-long-brain-skill-name-number-${String(i).padStart(2, '0')}`,
    ),
  ];
  const skills = names.map((name) => ({
    name,
    path: `.agents/skills/${name}`,
    copies: [],
    files: [],
    servable: true as const,
    description: 'Short.',
    frontmatter: {},
  }));
  const hinted = await withBrainSkills(
    { content: [], structuredContent: { stdout: 'x' } },
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    {
      projectId: '99999999-9999-4999-8999-999999999998',
      catalog: {
        listServedSkills: async () => skills,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
    },
  );
  const hint = hinted.result.structuredContent?.brainSkills as {
    skills: { name: string }[];
    more?: string;
  };
  expect(Buffer.byteLength(JSON.stringify(hint), 'utf8')).toBeLessThanOrEqual(1024);
  expect(hint.skills[0]?.name).toBe('openknowledge');
  expect(hint.more?.startsWith(`+${names.length - hint.skills.length} more: `)).toBe(true);
  expect(hint.more).toContain('`skills` with `op.kind: "list"`');
});

test('an attached skills hint says how to read a skill and leaves using one to the user', async () => {
  const catalog = {
    listServedSkills: async () => [
      {
        name: 'tasting',
        path: '.claude/skills/tasting',
        copies: ['.claude/skills/tasting'],
        files: [],
        servable: true as const,
        description: 'Taste.',
        frontmatter: { name: 'tasting', description: 'Taste.' },
      },
    ],
    readServedSkill: async () => undefined,
    readServedSkillFile: async () => undefined,
  };
  const source = { projectId: '88888888-8888-4888-8888-888888888888', catalog };
  const result = { content: [], structuredContent: { stdout: 'x' } };

  const hinted = await withBrainSkills(
    result,
    { [SKILLS_HINT_META_KEY]: { kind: 'attach' } },
    source,
  );

  expect(hinted.outcome).toBe('attached');
  const { read } = brainSkillsSchema.parse(hinted.result.structuredContent?.brainSkills);
  expect(read).toContain('`cat <path>`');
  expect(read).not.toMatch(/\bfollow\b|before acting/i);
});
