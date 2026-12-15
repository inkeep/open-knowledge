import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { connectSystemDoc } from './cc1-files-signals.test-helper';
import {
  createTestServer,
  fetchSkillsList,
  movePathRequest,
  pollUntil,
  type TestServer,
  waitForSync,
} from './test-harness.ts';

const SKILL_DIR = '.claude/skills/release-notes';

let contentDir: string;
let server: TestServer;

beforeEach(async () => {
  contentDir = mkdtempSync(join(tmpdir(), 'ok-skill-md-rename-'));
  mkdirSync(join(contentDir, SKILL_DIR, 'references'), { recursive: true });
  writeFileSync(
    join(contentDir, SKILL_DIR, 'SKILL.md'),
    '---\nname: release-notes\ndescription: Write release notes\n---\n\n# Release notes\n',
  );
  writeFileSync(join(contentDir, SKILL_DIR, 'references/checklist.md'), '# Checklist\n');
  server = await createTestServer({ contentDir });
});

afterEach(async () => {
  await server.cleanup();
  rmSync(contentDir, { recursive: true, force: true });
});

async function listedSkillNames(): Promise<string[]> {
  const res = await fetchSkillsList(server);
  expect(res.status).toBe(200);
  const { skills } = (await res.json()) as { skills: { name: string }[] };
  return skills.map((skill) => skill.name);
}

test('renaming SKILL.md through the file rename path tells clients the files changed and the skill leaves the list', async () => {
  const signals = connectSystemDoc(server.port);
  try {
    await waitForSync(signals.provider);
    expect(await listedSkillNames()).toContain('release-notes');
    const before = signals.signals.length;

    const moved = await movePathRequest(server, {
      kind: 'file',
      fromPath: `${SKILL_DIR}/SKILL.md`,
      toPath: `${SKILL_DIR}/NOTES.md`,
    });
    expect(moved.status).toBe(200);

    await pollUntil(
      () =>
        signals.signals.slice(before).some((signal) => signal.dirs?.includes(SKILL_DIR) === true),
      5000,
      20,
      'a files signal for the skill folder after the rename',
    );
    expect(await listedSkillNames()).not.toContain('release-notes');
    expect(existsSync(join(contentDir, SKILL_DIR, 'NOTES.md'))).toBe(true);
    expect(existsSync(join(contentDir, SKILL_DIR, 'references/checklist.md'))).toBe(true);
  } finally {
    signals.destroy();
  }
});
