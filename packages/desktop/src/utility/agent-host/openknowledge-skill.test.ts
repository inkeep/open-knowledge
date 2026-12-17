import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS, OK_CHANNEL_ENV } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { readsGlobalSkill } from './skill-roots.ts';

test.each(['stable', 'oss'] as const)(
  '%s ignores a global discovery directory aliased to the other edition',
  (channel) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-skill-edition-'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    vi.stubEnv(OK_CHANNEL_ENV, channel);
    const root = join(home, '.agents', 'skills');
    const other = DESKTOP_PRODUCTS[channel === 'oss' ? 'stable' : 'oss'].discoverySkillDirName;
    const source = join(root, other);
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, 'SKILL.md'),
      `---\nname: ${other}\ndescription: Discovery\nmetadata:\n  openknowledge-channel: cloud\n---\n`,
    );
    symlinkSync(source, join(root, DESKTOP_PRODUCTS[channel].discoverySkillDirName), 'junction');
    expect(readsGlobalSkill('codex', home)).toBe(false);
  },
);
