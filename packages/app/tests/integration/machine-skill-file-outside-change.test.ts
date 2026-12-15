import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { callDeviceSkills } from '@/lib/brain-api-fetch';
import { serveDeviceSkillsFrom } from '@/lib/device-skills-home.test-helper';

const BASE = '---\nname: alpha\ndescription: First.\n---\n# Alpha\n\nOne.\n\nTwo.\n\nThree.\n';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('a global skill file saved from the app', () => {
  test('a save that started before an outside change is refused instead of overwriting it', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-skill-file-home-')));
    homes.push(home);
    const skill = join(home, '.claude/skills/alpha/SKILL.md');
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, BASE);
    serveDeviceSkillsFrom(home);
    const outside = BASE.replace('Three.', 'Three, outside.');
    writeFileSync(skill, outside);
    const save = (base: string) =>
      callDeviceSkills('filePut', {
        body: {
          name: 'alpha',
          path: 'SKILL.md',
          base,
          content: base.replace('One.', 'One, here.'),
        },
      });

    const refused = await save(BASE);

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      type: 'urn:openknowledge:error:concurrent-operation',
    });
    expect(readFileSync(skill, 'utf-8')).toBe(outside);

    const saved = await save(outside);

    expect(saved.status).toBe(200);
    expect(readFileSync(skill, 'utf-8')).toBe(
      BASE.replace('One.', 'One, here.').replace('Three.', 'Three, outside.'),
    );
  });
});
