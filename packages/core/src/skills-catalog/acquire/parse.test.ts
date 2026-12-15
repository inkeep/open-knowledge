import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { skillBundleContentHash } from '../bundle-hash.ts';
import { parseSkillDir } from './parse.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ok-skill-hash-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('skillBundleContentHash', () => {
  test('hashes in-memory files exactly as parseSkillDir hashes the same folder', () => {
    const skillMd = '---\nname: demo\ndescription: Demo\n---\n\nBody.\n';
    const binary = new Uint8Array([0, 1, 2, 255, 0, 7]);
    writeFileSync(join(dir, 'SKILL.md'), skillMd);
    mkdirSync(join(dir, 'references'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'references', 'guide.md'), '# Guide\n');
    writeFileSync(join(dir, 'assets', 'blob.bin'), binary);
    writeFileSync(join(dir, 'Zeta.txt'), 'ünïcode text\n');

    const hash = skillBundleContentHash(skillMd, [
      { relPath: 'Zeta.txt', content: null, bytes: new TextEncoder().encode('ünïcode text\n') },
      { relPath: 'references/guide.md', content: '# Guide\n' },
      { relPath: 'assets/blob.bin', content: null, bytes: binary },
    ]);

    expect(hash).toBe(parseSkillDir(dir)?.contentHash);
  });

  test('a changed byte in any file changes the hash', () => {
    const files = [{ relPath: 'notes.md', content: 'a' }];
    expect(skillBundleContentHash('x', files)).not.toBe(
      skillBundleContentHash('x', [{ relPath: 'notes.md', content: 'b' }]),
    );
  });
});
