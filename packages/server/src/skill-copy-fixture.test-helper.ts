import assert from 'node:assert/strict';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { onTestFinished } from 'vitest';

function restoreFixtureDirectories(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isDirectory() || entry.isSymbolicLink()) return;
  chmodSync(path, entry.mode | 0o700);
  for (const name of readdirSync(path)) restoreFixtureDirectories(join(path, name));
}

export function skillCopyFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-readonly-skill-copy-')));
  onTestFinished(() => {
    restoreFixtureDirectories(root);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

export function readonlySkill(
  root: string,
  rel: string,
  name = 'readonly-source',
  body = 'Body.\n',
): string {
  const dir = join(root, rel, name);
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Fixture skill\n---\n\n${body}`,
    {
      mode: 0o444,
    },
  );
  writeFileSync(join(dir, 'references/guide.md'), 'Original reference.\n', { mode: 0o444 });
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o555 });
  chmodSync(join(dir, 'SKILL.md'), 0o444);
  chmodSync(join(dir, 'references/guide.md'), 0o444);
  chmodSync(join(dir, 'run.sh'), 0o555);
  chmodSync(join(dir, 'references'), 0o555);
  chmodSync(dir, 0o555);
  return dir;
}

export function skillHash(dir: string): string {
  const parsed = parseSkillDir(dir);
  assert.ok(parsed);
  return parsed.contentHash;
}
