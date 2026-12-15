import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { resolveDefaultBrainsRoot } from './default-brains-root.ts';

let tmpRoot: string;
let documentsDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'ok-default-brains-root-'));
  documentsDir = join(tmpRoot, 'Documents');
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('resolveDefaultBrainsRoot', () => {
  test('falls back to <documents>/OpenKnowledge on first call', () => {
    const got = resolveDefaultBrainsRoot(null, documentsDir);
    expect(got).toBe(join(documentsDir, 'OpenKnowledge'));
  });

  test('returns the persisted parent when it still exists', () => {
    const persisted = join(tmpRoot, 'Notes');
    mkdirSync(persisted);
    expect(resolveDefaultBrainsRoot(persisted, documentsDir)).toBe(persisted);
  });

  test('falls back when the persisted parent no longer exists', () => {
    const persisted = join(tmpRoot, 'deleted');
    expect(resolveDefaultBrainsRoot(persisted, documentsDir)).toBe(
      join(documentsDir, 'OpenKnowledge'),
    );
  });

  test('absorbs throwing exists-checks', () => {
    const persisted = join(tmpRoot, 'irrelevant');
    const got = resolveDefaultBrainsRoot(persisted, documentsDir, () => {
      throw new Error('boom');
    });
    expect(got).toBe(join(documentsDir, 'OpenKnowledge'));
  });
});
