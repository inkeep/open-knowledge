import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { pinBundledSkillsDir } from './bundled-skills-dir.ts';

describe('pinBundledSkillsDir', () => {
  test('a packaged app reads skills from its own bundle', () => {
    const env: NodeJS.ProcessEnv = {};
    const resourcesPath = resolve('/Apps/OpenKnowledge Beta.app/Contents/Resources');
    pinBundledSkillsDir(resourcesPath, true, env);
    expect(env.OK_BUNDLED_SKILLS_DIR).toBe(join(resourcesPath, 'cli', 'dist', 'assets', 'skills'));
  });

  test('an unpackaged run is left alone', () => {
    const env: NodeJS.ProcessEnv = {};
    pinBundledSkillsDir('/r', false, env);
    expect(env.OK_BUNDLED_SKILLS_DIR).toBeUndefined();
  });
});
