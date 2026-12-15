import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMachineSkillSyncedTexts } from './machine-skill-synced-texts.ts';

const readFaults = vi.hoisted(() => ({ failing: '' }));
vi.mock('./fs-traced.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs-traced.ts')>();
  return {
    ...actual,
    tracedReadObservedSync: (path: string) => {
      if (path === readFaults.failing) {
        throw Object.assign(new Error('Resource busy'), { code: 'EBUSY' });
      }
      return actual.tracedReadObservedSync(path);
    },
  };
});

const realpathFaults = vi.hoisted(() => ({ failing: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: (path: string) => {
      if (path === realpathFaults.failing) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return actual.realpathSync(path);
    },
  };
});

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-synced-')));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function skill(name: string): string {
  const dir = join(root, 'skills', name);
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `# ${name}\n`);
  writeFileSync(join(dir, 'references', 'notes.md'), '# Notes\n');
  return dir;
}

describe('the text the machine last wrote or first read of a global skill file', () => {
  test('is found under every name of the file', () => {
    const dir = skill('alpha');
    const link = join(root, 'linked');
    symlinkSync(dir, link, 'dir');
    const synced = createMachineSkillSyncedTexts();

    synced.wrote(join(link, 'SKILL.md'), '# alpha\n');

    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBe('# alpha\n');
  });

  test('is set by the first read only, and only for UTF-8 text', () => {
    const dir = skill('alpha');
    const synced = createMachineSkillSyncedTexts();

    synced.read(join(dir, 'references', 'notes.md'), Buffer.from([0xff, 0x0a]));
    synced.read(join(dir, 'SKILL.md'), Buffer.from('first\n'));
    synced.read(join(dir, 'SKILL.md'), Buffer.from('second\n'));

    expect(synced.baseFor(join(dir, 'references', 'notes.md'))).toBeUndefined();
    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBe('first\n');
  });

  test('is replaced for every file of a skill the machine wrote whole, and dropped for files it no longer has', () => {
    const dir = skill('alpha');
    const synced = createMachineSkillSyncedTexts();
    synced.wrote(join(dir, 'references', 'notes.md'), 'stale\n');
    writeFileSync(join(dir, 'references', 'gone.md'), 'gone\n');
    synced.wrote(join(dir, 'references', 'gone.md'), 'gone\n');
    expect(synced.baseFor(join(dir, 'references', 'gone.md'))).toBe('gone\n');
    rmSync(join(dir, 'references', 'gone.md'));

    synced.wroteSkill(dir);

    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBe('# alpha\n');
    expect(synced.baseFor(join(dir, 'references', 'notes.md'))).toBe('# Notes\n');
    writeFileSync(join(dir, 'references', 'gone.md'), 'back\n');
    expect(synced.baseFor(join(dir, 'references', 'gone.md'))).toBeUndefined();
  });

  test('is forgotten for a deleted folder, but kept when only a link to it is removed', () => {
    const alpha = skill('alpha');
    const beta = skill('beta');
    const link = join(root, 'linked');
    symlinkSync(alpha, link, 'dir');
    const synced = createMachineSkillSyncedTexts();
    synced.wrote(join(alpha, 'SKILL.md'), '# alpha\n');
    synced.wrote(join(beta, 'references', 'notes.md'), '# Notes\n');

    synced.forgetting(link)();
    synced.forgetting(beta)();

    expect(synced.baseFor(join(alpha, 'SKILL.md'))).toBe('# alpha\n');
    expect(synced.baseFor(join(beta, 'references', 'notes.md'))).toBeUndefined();
  });

  test('is forgotten only for a path that cannot be resolved, not for other skills', () => {
    const alpha = skill('alpha');
    const beta = skill('beta');
    const synced = createMachineSkillSyncedTexts();
    synced.wrote(join(alpha, 'SKILL.md'), '# alpha\n');
    synced.wrote(join(beta, 'SKILL.md'), '# beta\n');
    realpathFaults.failing = join(beta, 'SKILL.md');

    synced.wrote(join(beta, 'SKILL.md'), '# beta, again\n');

    realpathFaults.failing = '';
    expect(synced.baseFor(join(alpha, 'SKILL.md'))).toBe('# alpha\n');
    expect(synced.baseFor(join(beta, 'SKILL.md'))).toBeUndefined();
  });

  test('is forgotten after a rewrite only for the files whose bytes changed', () => {
    const dir = skill('alpha');
    writeFileSync(join(dir, 'references', 'gone.md'), '# Gone\n');
    const synced = createMachineSkillSyncedTexts();
    synced.wroteSkill(dir);

    const forget = synced.forgettingRewritten(dir);
    writeFileSync(join(dir, 'SKILL.md'), '# alpha, rewritten\n');
    writeFileSync(join(dir, 'references', 'notes.md'), '# Notes\n');
    rmSync(join(dir, 'references', 'gone.md'));
    forget();

    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBeUndefined();
    expect(synced.baseFor(join(dir, 'references', 'notes.md'))).toBe('# Notes\n');
    writeFileSync(join(dir, 'references', 'gone.md'), '# Gone, back\n');
    expect(synced.baseFor(join(dir, 'references', 'gone.md'))).toBeUndefined();
  });

  test('is kept after a rewrite when the file could not be read afterwards, since nothing shows it changed', () => {
    const dir = skill('alpha');
    const synced = createMachineSkillSyncedTexts();
    synced.wrote(join(dir, 'SKILL.md'), '# alpha\n');

    const forget = synced.forgettingRewritten(dir);
    readFaults.failing = join(dir, 'SKILL.md');
    forget();
    readFaults.failing = '';

    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBe('# alpha\n');
  });

  test('is kept after a rewrite when the file could not be read before it, since nothing shows it changed', () => {
    const dir = skill('alpha');
    const synced = createMachineSkillSyncedTexts();
    synced.wrote(join(dir, 'SKILL.md'), '# alpha\n');

    readFaults.failing = join(dir, 'SKILL.md');
    const forget = synced.forgettingRewritten(dir);
    readFaults.failing = '';
    forget();

    expect(synced.baseFor(join(dir, 'SKILL.md'))).toBe('# alpha\n');
  });
});
