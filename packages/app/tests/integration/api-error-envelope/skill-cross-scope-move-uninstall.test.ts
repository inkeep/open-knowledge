import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  globalSkills,
  pollUntil,
  type TestServer,
} from '../test-harness';

let server: TestServer;
let tmpHome: string;
const skillsRootIn = (b: string) =>
  existsSync(join(b, '.agents')) ? join(b, '.agents', 'skills') : join(b, '.claude', 'skills');

const EDITORS = ['claude', 'cursor', 'codex'] as const;
const HOST_DOTDIR: Record<(typeof EDITORS)[number], string> = {
  claude: '.claude',
  cursor: '.cursor',
  codex: '.codex',
};

const putSkill = (scope: 'global' | 'project', name: string) =>
  scope === 'global'
    ? globalSkills(server, `/${name}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '## When\n\nLogging a trip.',
          frontmatter: { name, description: 'Use when logging a trip.' },
        }),
      })
    : cliFetch(brainApiUrl(server.port, `skills/${name}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '## When\n\nLogging a trip.',
          frontmatter: { name, description: 'Use when logging a trip.' },
        }),
      });

const delSkill = (scope: 'global' | 'project', name: string) =>
  scope === 'global'
    ? globalSkills(server, `/${name}`, { method: 'DELETE' })
    : cliFetch(brainApiUrl(server.port, `skills/${name}`), { method: 'DELETE' });

const skillSrc = (scope: 'global' | 'project', name: string) =>
  scope === 'global'
    ? join(skillsRootIn(tmpHome), name)
    : join(skillsRootIn(server.contentDir), name);

const projectionDir = (
  scope: 'global' | 'project',
  editor: (typeof EDITORS)[number],
  name: string,
) =>
  scope === 'global'
    ? join(tmpHome, HOST_DOTDIR[editor], 'skills', name)
    : join(server.contentDir, HOST_DOTDIR[editor], 'skills', name);

function copyGlobalProjections(name: string): void {
  for (const editor of EDITORS)
    cpSync(skillSrc('global', name), projectionDir('global', editor, name), { recursive: true });
}

async function linkProjectProjections(name: string): Promise<void> {
  const source = skillSrc('project', name);
  for (const editor of EDITORS) {
    const link = projectionDir('project', editor, name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(relative(dirname(link), source), link, 'dir');
  }
  await pollUntil(
    async () => {
      const res = await cliFetch(brainApiUrl(server.port, `skills/${name}`));
      if (!res.ok) return false;
      const { symlinkedHosts } = (await res.json()) as { symlinkedHosts: string[] };
      return EDITORS.every((editor) => symlinkedHosts.includes(editor));
    },
    10_000,
    100,
    'the brain to list every editor link on the skill',
  );
}

async function moveCrossScope(
  from: 'global' | 'project',
  to: 'global' | 'project',
  name: string,
): Promise<string> {
  const put = await putSkill(to, name);
  expect(put.status).toBe(201);
  const payload = (await put.json()) as { path?: string; skill?: { path: string } };
  expect((await delSkill(from, name)).status).toBe(200);
  return (payload.skill?.path ?? payload.path ?? '').replace(/\/SKILL\.md$/, '');
}

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-xscope-uninstall-home-'));
  mkdirSync(join(tmpHome, '.agents', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('DELETE uninstalls a multi-editor install (the move relies on this)', () => {
  test('project skill: install claude+cursor+codex → DELETE → all projections gone', async () => {
    const N = 'del-project-probe';
    expect((await putSkill('project', N)).status).toBe(201);
    await linkProjectProjections(N);
    for (const e of EDITORS) {
      expect(existsSync(join(projectionDir('project', e, N), 'SKILL.md'))).toBe(true);
    }

    expect((await delSkill('project', N)).status).toBe(200);
    for (const e of EDITORS) {
      expect(lstatSync(projectionDir('project', e, N), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(existsSync(skillSrc('project', N))).toBe(false);
  });

  test('global skill: copies in claude+cursor+codex → DELETE → all projections gone', async () => {
    const N = 'del-global-probe';
    expect((await putSkill('global', N)).status).toBe(201);
    copyGlobalProjections(N);
    for (const e of EDITORS) {
      expect(existsSync(join(projectionDir('global', e, N), 'SKILL.md'))).toBe(true);
    }

    expect((await delSkill('global', N)).status).toBe(200);
    for (const e of EDITORS) {
      expect(lstatSync(projectionDir('global', e, N), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(existsSync(skillSrc('global', N))).toBe(false);
  });
});

describe('cross-scope move removes the SOURCE projections in both directions', () => {
  test('project → global: project claude+cursor+codex projections all removed', async () => {
    const N = 'move-p2g-probe';
    expect((await putSkill('project', N)).status).toBe(201);
    await linkProjectProjections(N);
    for (const e of EDITORS) {
      expect(existsSync(join(projectionDir('project', e, N), 'SKILL.md'))).toBe(true);
    }

    await moveCrossScope('project', 'global', N);

    for (const e of EDITORS) {
      expect(lstatSync(projectionDir('project', e, N), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(existsSync(skillSrc('project', N))).toBe(false);
    expect(existsSync(join(skillSrc('global', N), 'SKILL.md'))).toBe(true);
    for (const e of EDITORS) {
      expect(lstatSync(projectionDir('global', e, N), { throwIfNoEntry: false })).toBeUndefined();
    }
  });

  test('global → project: global claude+cursor+codex projections all removed', async () => {
    const N = 'move-g2p-probe';
    expect((await putSkill('global', N)).status).toBe(201);
    copyGlobalProjections(N);
    for (const e of EDITORS) {
      expect(existsSync(join(projectionDir('global', e, N), 'SKILL.md'))).toBe(true);
    }

    const destPath = await moveCrossScope('global', 'project', N);

    for (const e of EDITORS) {
      expect(lstatSync(projectionDir('global', e, N), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(existsSync(skillSrc('global', N))).toBe(false);
    expect(existsSync(join(server.contentDir, destPath, 'SKILL.md'))).toBe(true);
    for (const e of EDITORS) {
      const dir = projectionDir('project', e, N);
      if (dir === join(server.contentDir, destPath)) continue;
      expect(lstatSync(dir, { throwIfNoEntry: false })).toBeUndefined();
    }
  });
});
