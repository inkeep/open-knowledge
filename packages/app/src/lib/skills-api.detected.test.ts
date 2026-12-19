import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import { fetchDetectedSkillPreview, resolveGlobalSkillFork } from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

function homeWith(files: Readonly<Record<string, string>>): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-detected-preview-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), text);
  }
  return home;
}

test('the preview of a detected Global skill is read file by file from the detected read', async () => {
  const install = '.claude/plugins/cache/team/eng/1.0.0';
  const home = homeWith({
    [`${install}/skills/review/SKILL.md`]: skillMd('review', 'Reviews code'),
    [`${install}/skills/review/references/guide.md`]: 'Guide\n',
    [`${install}/.claude-plugin/plugin.json`]: JSON.stringify({ name: 'eng', version: '1.0.0' }),
  });
  writeFileSync(
    join(home, '.claude/plugins/installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'eng@team': [{ scope: 'user', installPath: join(home, install), version: '1.0.0' }],
      },
    }),
  );
  const endpoint = serveDeviceSkillsFrom(home);

  expect(
    await fetchDetectedSkillPreview({
      scope: 'global',
      source: join(home, install, 'skills/review'),
    }),
  ).toEqual({
    ok: true,
    name: 'review',
    description: 'Reviews code',
    skillMd: skillMd('review', 'Reviews code'),
    files: [{ relPath: 'references/guide.md', content: 'Guide\n' }],
    plugin: {
      provider: 'claude',
      plugin: 'eng',
      version: null,
      marketplace: 'team',
      repositoryUrl: null,
    },
  });
  expect(endpoint.skillRequests).toEqual([
    'GET /v1/local/device/detected-skills',
    'GET /v1/local/device/detected-skills/files',
    'GET /v1/local/device/detected-skills/files',
  ]);

  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: join(home, '.claude') }),
  ).toEqual({ ok: false, error: 'This skill is no longer detected.' });
});

test('the other copy of a forked Global skill is previewed with its own text and settled by resolve', async () => {
  const home = homeWith({
    '.agents/skills/shared/SKILL.md': skillMd('shared', 'The agents copy'),
    '.codex/skills/shared/SKILL.md': skillMd('shared', 'The Codex copy'),
  });
  serveDeviceSkillsFrom(home);

  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: '.codex/skills/shared/SKILL.md' }),
  ).toEqual({
    ok: true,
    name: 'shared',
    description: 'The Codex copy',
    skillMd: skillMd('shared', 'The Codex copy'),
    files: [],
  });

  expect(await resolveGlobalSkillFork({ name: 'shared', keep: 'not-a-tool' })).toMatchObject({
    ok: false,
  });
  expect(readFileSync(join(home, '.agents/skills/shared/SKILL.md'), 'utf-8')).toBe(
    skillMd('shared', 'The agents copy'),
  );

  expect(await resolveGlobalSkillFork({ name: 'shared', keep: 'codex' })).toEqual({
    ok: true,
    warnings: [],
  });
  expect(readFileSync(join(home, '.agents/skills/shared/SKILL.md'), 'utf-8')).toBe(
    skillMd('shared', 'The Codex copy'),
  );
  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: '.codex/skills/shared/SKILL.md' }),
  ).toEqual({ ok: false, error: 'This skill is no longer detected.' });
});
