import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { isDocumentListed } from '../brain-listing.test-helper';
import {
  cliFetch,
  createTestServer,
  deviceSkillsRequest,
  fetchSkillsList,
  globalSkills,
  pollUntil,
  type TestServer,
} from './test-harness.ts';
import { createLinkedWorktree } from './worktree-test-harness.ts';

function writeSkill(root: string, rel: string, body: string): void {
  const dir = join(root, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${rel.split('/').pop()}\ndescription: test skill\n---\n\n${body}\n`,
  );
}

describe('in-place skills in the brain skill list', () => {
  let contentDir: string;
  let server: TestServer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-inplace-list-'));
    writeSkill(contentDir, '.claude/skills/foo', '# Same');
    writeSkill(contentDir, '.codex/skills/foo', '# Same');
    writeSkill(contentDir, '.codex/skills/qux', '# Qux');
    server = await createTestServer({ contentDir });
  });
  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${server.port}`;
  const brainSkills = (path = '') => `${base()}/v1/brains/local/skills${path}`;

  test('lists each canonical once at its real editor-dir path with all hosts', async () => {
    const res = await cliFetch(brainSkills());
    expect(res.status).toBe(200);
    const { items: skills } = (await res.json()) as {
      items: Array<{
        name: string;
        path: string;
        hosts: string[];
        description: string | null;
      }>;
    };

    const foos = skills.filter((s) => s.name === 'foo');
    expect(foos).toHaveLength(1);
    expect(foos[0]?.path).toBe('.claude/skills/foo/SKILL.md');
    expect(foos[0]?.hosts).toEqual(['claude', 'codex']);
    expect(foos[0]?.description).toBe('test skill');

    const qux = skills.find((s) => s.name === 'qux');
    expect(qux?.path).toBe('.codex/skills/qux/SKILL.md');
    expect(qux?.hosts).toEqual(['codex']);
  });

  test('a skill reference resolves to the listed skill; an unknown name is a 404', async () => {
    const local = await cliFetch(brainSkills('/foo'));
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({ name: 'foo', path: '.claude/skills/foo/SKILL.md' });
    const none = await cliFetch(brainSkills('/not-installed-anywhere'));
    expect(none.status).toBe(404);
    const bad = await cliFetch(brainSkills('/..%2Fevil'));
    expect(bad.status).toBe(400);
  });

  test('an in-place imported skill carries origin + Modified off the lockfile (R14)', async () => {
    await server.changeSkillImports((records) => ({
      ...records,
      foo: {
        source: 'someone/skill-repo',
        contentHash: 'a'.repeat(64),
        localHash: 'b'.repeat(64),
        importedAt: new Date().toISOString(),
      },
    }));
    const res = await cliFetch(brainSkills());
    const { items: skills } = (await res.json()) as {
      items: Array<{
        name: string;
        origin: { source: string } | null;
        modified: boolean;
        revertable: boolean;
      }>;
    };
    const foo = skills.find((s) => s.name === 'foo');
    expect(foo?.origin?.source).toBe('someone/skill-repo');
    expect(foo?.modified).toBe(true);
    expect(foo?.revertable).toBe(false);
  });

  test("CHOKIDAR backend: a host dir's FIRST skill is admitted without a restart", async () => {
    const gContent = mkdtempSync(join(tmpdir(), 'ok-chokidar-first-'));
    process.env.OK_FILE_WATCHER_BACKEND = 'chokidar';
    let chokidarServer: TestServer | undefined;
    try {
      mkdirSync(join(gContent, '.codex/skills'), { recursive: true });
      writeSkill(gContent, '.claude/skills/seed', '# seed');
      chokidarServer = await createTestServer({ contentDir: gContent });
      const cBase = `http://127.0.0.1:${chokidarServer.port}`;
      writeSkill(gContent, '.codex/skills/first-ever', '# First');
      await expect(
        pollUntil(async () => {
          const res = await cliFetch(`${cBase}/v1/brains/local/skills`);
          if (!res.ok) return false;
          const body = (await res.json()) as { items?: Array<{ name: string }> };
          return (body.items ?? []).some((s) => s.name === 'first-ever');
        }, 20000),
      ).resolves.toBeUndefined();
    } finally {
      delete process.env.OK_FILE_WATCHER_BACKEND;
      await chokidarServer?.cleanup();
      rmSync(gContent, { recursive: true, force: true });
    }
  });

  test('a skill created AFTER boot is admitted as content via the live re-scan', async () => {
    writeSkill(contentDir, '.claude/skills/live-added', '# Born after boot');
    await expect(
      pollUntil(() => isDocumentListed(base(), '.claude/skills/live-added/SKILL.md'), 15000),
    ).resolves.toBeUndefined();
  });

  test('a PRE-EXISTING same-hash copy re-syncs when the canonical is edited (auto-pairing)', async () => {
    const canonicalMd = join(contentDir, '.claude/skills/foo/SKILL.md');
    const copyMd = join(contentDir, '.codex/skills/foo/SKILL.md');
    const { readFileSync: rf, writeFileSync: wf } = await import('node:fs');
    wf(canonicalMd, rf(canonicalMd, 'utf-8').replace('# Same', '# Same EDITED'));
    await pollUntil(() => rf(copyMd, 'utf-8').includes('# Same EDITED'), 15000);
    expect(rf(copyMd, 'utf-8')).toContain('# Same EDITED');
  });

  test('in-place canonicals do not double-list as detected installed skills', async () => {
    const res = await cliFetch(`${base()}/v1/local/detected-skills`);
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: Array<{ name: string }> };
    const detectedNames = items.map((s) => s.name);
    expect(detectedNames).not.toContain('foo');
    expect(detectedNames).not.toContain('qux');
  });
});

describe('in-place skill install fan-out (R13 inversion)', () => {
  let contentDir: string;
  let server: TestServer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-inplace-install-'));
    writeSkill(contentDir, '.claude/skills/fanout', '# Canonical');
    server = await createTestServer({ contentDir });
  });
  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${server.port}`;
  const moveToAgents = () =>
    cliFetch(`${base()}/v1/brains/local/skills/fanout/move-to-agents`, { method: 'POST' });

  test('DELETE is total: a legacy store resident dies with the native canonical', async () => {
    const gContent = mkdtempSync(join(tmpdir(), 'ok-total-del-gc-'));
    const home = mkdtempSync(join(tmpdir(), 'ok-total-del-home-'));
    writeSkill(home, '.claude/skills/zombie', '# Native');
    writeSkill(home, '.openknowledge/skills/zombie', '# Store resident');
    const gServer = await createTestServer({ contentDir: gContent, configHomedirOverride: home });
    try {
      const del = await globalSkills(gServer, '/zombie', { method: 'DELETE' });
      expect(del.status).toBe(200);
      expect(existsSync(join(home, '.claude/skills/zombie'))).toBe(false);
      expect(existsSync(join(home, '.openknowledge/skills/zombie'))).toBe(false);
    } finally {
      await gServer.cleanup();
      rmSync(gContent, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a global move into .agents creates that root when it does not exist yet, and no other', async () => {
    const gContent = mkdtempSync(join(tmpdir(), 'ok-global-explicit-target-content-'));
    const home = mkdtempSync(join(tmpdir(), 'ok-global-explicit-target-home-'));
    writeSkill(home, '.codex/skills/globby', '# Native global');
    const gServer = await createTestServer({
      contentDir: gContent,
      configHomedirOverride: home,
    });
    try {
      rmSync(join(home, '.claude'), { recursive: true, force: true });
      rmSync(join(home, '.agents'), { recursive: true, force: true });
      const res = await globalSkills(gServer, '/globby/move-to-agents', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(existsSync(join(home, '.agents/skills/globby/SKILL.md'))).toBe(true);
      expect(existsSync(join(home, '.claude'))).toBe(false);
    } finally {
      await gServer.cleanup();
      rmSync(gContent, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a skill in an editor folder moves into the .agents hub and leaves a link behind', async () => {
    const res = await moveToAgents();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      path: '.agents/skills/fanout/SKILL.md',
      moved: true,
      symlinkedHosts: ['claude'],
    });
    expect(readFileSync(join(contentDir, '.agents/skills/fanout/SKILL.md'), 'utf-8')).toContain(
      '# Canonical',
    );
    expect(lstatSync(join(contentDir, '.claude/skills/fanout')).isSymbolicLink()).toBe(true);
  });

  test('a same-name FORK in another editor is never clobbered', async () => {
    writeSkill(contentDir, '.codex/skills/fanout', '# A DIFFERENT skill');

    const res = await moveToAgents();

    expect(res.status).toBe(200);
    expect(lstatSync(join(contentDir, '.codex/skills/fanout')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(contentDir, '.codex/skills/fanout/SKILL.md'), 'utf-8')).toContain(
      '# A DIFFERENT skill',
    );
  });
});

describe('GLOBAL in-place skills (R12) — native user-dir skills are first-class', () => {
  let contentDir: string;
  let tmpHome: string;
  let server: TestServer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-inplace-glist-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'ok-inplace-ghome-'));
    writeSkill(tmpHome, '.claude/skills/globby', '# Native global');
    server = await createTestServer({ contentDir, configHomedirOverride: tmpHome });
  });
  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  test('lists as a global entry at its real ~-relative path, and reads resolve it', async () => {
    const listRes = await fetchSkillsList(server);
    expect(listRes.status).toBe(200);
    const { skills } = (await listRes.json()) as {
      skills: Array<{ name: string; scope: string; path: string; hosts: string[] }>;
    };
    const globby = skills.find((s) => s.name === 'globby');
    expect(globby?.scope).toBe('global');
    expect(globby?.path).toBe('.claude/skills/globby/SKILL.md');
    expect(globby?.hosts).toEqual(['claude']);

    const getRes = await globalSkills(server, '/globby?includeContent=true');
    expect(getRes.status).toBe(200);
    const detail = (await getRes.json()) as { files: Array<{ path: string; text: string }> };
    expect(detail.files.find((file) => file.path === 'SKILL.md')?.text).toContain(
      '# Native global',
    );

    const detectedRes = await deviceSkillsRequest(server, '/detected-skills');
    expect(detectedRes.status).toBe(200);
    const detected = (await detectedRes.json()) as { items: Array<{ name: string }> };
    expect(detected.items.map((s) => s.name)).not.toContain('globby');
  });
});

describe('GLOBAL provenance + reimport (store retirement, part 2)', () => {
  let contentDir: string;
  let tmpHome: string;
  let upstreamDir: string;
  let server: TestServer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-greimport-c-'));
    tmpHome = mkdtempSync(join(tmpdir(), 'ok-greimport-h-'));
    upstreamDir = mkdtempSync(join(tmpdir(), 'ok-greimport-up-'));
    writeSkill(tmpHome, '.claude/skills/glosk', '# Seeded v1');
    writeSkill(upstreamDir, 'glosk', '# Upstream v2 — changed');
    const { mkdirSync: mkd } = await import('node:fs');
    mkd(join(tmpHome, '.openknowledge'), { recursive: true });
    writeFileSync(
      join(tmpHome, '.openknowledge', 'skills-lock.json'),
      JSON.stringify({
        schema: 1,
        skills: {
          glosk: {
            source: join(upstreamDir, 'glosk'),
            contentHash: 'stale-hash-forces-update',
            importedAt: new Date().toISOString(),
          },
        },
      }),
    );
    server = await createTestServer({ contentDir, configHomedirOverride: tmpHome });
  });
  afterEach(async () => {
    await server.cleanup();
    rmSync(contentDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
    rmSync(upstreamDir, { recursive: true, force: true });
  });

  test('global entries surface origin from ~/.openknowledge/skills-lock.json', async () => {
    const list = (await (await fetchSkillsList(server)).json()) as {
      skills: Array<{ name: string; scope: string; origin?: { source: string } }>;
    };
    const entry = list.skills.find((s) => s.scope === 'global' && s.name === 'glosk');
    expect(entry?.origin?.source).toContain(upstreamDir);
  });
});

describe('outsideBrain stamp on /v1/local/detected-skills', () => {
  let server: TestServer | undefined;
  const trash: string[] = [];

  type Detected = { items: Array<{ name: string; outsideBrain: boolean }> };
  const fetchDetected = async (): Promise<Detected> => {
    const res = await cliFetch(
      `http://127.0.0.1:${(server as TestServer).port}/v1/local/detected-skills`,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Detected;
  };

  afterEach(async () => {
    await server?.cleanup();
    server = undefined;
    for (const d of trash.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('flags a project skill that lives in the parent checkout of a linked worktree', async () => {
    const wt = createLinkedWorktree({ prefix: 'ok-outside-wt', seedOkScaffold: true });
    trash.push(wt.repoRoot, wt.worktreePath);
    writeSkill(wt.repoRoot, '.claude/skills/fromparent', '# From the parent checkout');

    server = await createTestServer({ contentDir: wt.worktreePath });

    const found = (await fetchDetected()).items.find((s) => s.name === 'fromparent');
    expect(found).toBeDefined();
    expect(found?.outsideBrain).toBe(true);
  });
});
