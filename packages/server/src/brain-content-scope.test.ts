import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { assertBrainContentSubtree } from './brain-content-scope.ts';

test('recursive operations refuse a descendant brain without relying on a file index', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-scope-subtree-'));
  try {
    mkdirSync(join(root, 'public', 'knowledge', '.openknowledge'), { recursive: true });
    writeFileSync(join(root, 'public', 'knowledge', '.openknowledge', 'config.yml'), '');
    expect(() => assertBrainContentSubtree(join(root, 'public'), root)).toThrow(/nested brain/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recursive operations allow folder metadata and do not follow directory links', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-scope-subtree-'));
  try {
    mkdirSync(join(root, 'notes', '.openknowledge'), { recursive: true });
    writeFileSync(join(root, 'notes', '.openknowledge', 'frontmatter.yml'), 'icon: note\n');
    mkdirSync(join(root, 'child', '.openknowledge'), { recursive: true });
    writeFileSync(join(root, 'child', '.openknowledge', 'config.yml'), '');
    symlinkSync(join(root, 'child'), join(root, 'notes', 'alias'), 'junction');
    expect(() => assertBrainContentSubtree(join(root, 'notes'), root)).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
