import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { restrictFilePermissions } from '../../../../test-support/file-permissions.test-helper.ts';

import { checkTargetExists } from './check-target-exists.ts';

describe('checkTargetExists', () => {
  function makeBrain(): string {
    return mkdtempSync(join(tmpdir(), 'ok-check-target-exists-'));
  }

  function cleanup(path: string): void {
    rmSync(path, { recursive: true, force: true });
  }

  describe('doc kind', () => {
    test('returns exists for a regular file at a simple path', () => {
      const brain = makeBrain();
      try {
        writeFileSync(join(brain, 'README.md'), '# hi\n');
        expect(checkTargetExists(brain, 'doc', 'README.md')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });

    test('returns exists for a nested file via slashed path', () => {
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'docs', 'guides'), { recursive: true });
        writeFileSync(join(brain, 'docs', 'guides', 'intro.md'), 'body\n');
        expect(checkTargetExists(brain, 'doc', 'docs/guides/intro.md')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });

    test('returns missing when the file does not exist (ENOENT)', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'doc', 'README.md')).toEqual('missing');
      } finally {
        cleanup(brain);
      }
    });

    test('returns missing when a doc path resolves to a directory', () => {
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'docs'), { recursive: true });
        expect(checkTargetExists(brain, 'doc', 'docs')).toEqual('missing');
      } finally {
        cleanup(brain);
      }
    });

    test('follows symlinks to a real file (returns exists)', () => {
      const brain = makeBrain();
      try {
        writeFileSync(join(brain, 'real.md'), '# real\n');
        symlinkSync(join(brain, 'real.md'), join(brain, 'link.md'));
        expect(checkTargetExists(brain, 'doc', 'link.md')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });
  });

  describe('folder kind', () => {
    test('returns exists for a directory at a simple path', () => {
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'docs'), { recursive: true });
        expect(checkTargetExists(brain, 'folder', 'docs')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });

    test('returns exists for a nested directory via slashed path', () => {
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'docs', 'guides'), { recursive: true });
        expect(checkTargetExists(brain, 'folder', 'docs/guides')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });

    test('returns missing when the directory does not exist (ENOENT)', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'folder', 'docs')).toEqual('missing');
      } finally {
        cleanup(brain);
      }
    });

    test('returns missing when a folder path resolves to a regular file', () => {
      const brain = makeBrain();
      try {
        writeFileSync(join(brain, 'README.md'), '# hi\n');
        expect(checkTargetExists(brain, 'folder', 'README.md')).toEqual('missing');
      } finally {
        cleanup(brain);
      }
    });

    test('follows symlinks to a real directory (returns exists)', () => {
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'real-dir'), { recursive: true });
        symlinkSync(join(brain, 'real-dir'), join(brain, 'link-dir'));
        expect(checkTargetExists(brain, 'folder', 'link-dir')).toEqual('exists');
      } finally {
        cleanup(brain);
      }
    });
  });

  describe('path-shape gate (kind-agnostic)', () => {
    test('returns unreadable for non-absolute projectPath', () => {
      expect(checkTargetExists('relative/path', 'doc', 'README.md')).toEqual('unreadable');
    });

    test('returns unreadable for empty projectPath', () => {
      expect(checkTargetExists('', 'doc', 'README.md')).toEqual('unreadable');
    });

    test('returns unreadable for projectPath containing a NUL byte', () => {
      expect(checkTargetExists('/tmp/a\0b', 'doc', 'README.md')).toEqual('unreadable');
    });

    test('returns unreadable for projectPath that resolves to a different path (`..` escape)', () => {
      expect(checkTargetExists('/tmp/../etc', 'doc', 'passwd')).toEqual('unreadable');
    });

    test('returns unreadable for empty path (doc kind)', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'doc', '')).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('returns unreadable for empty path (folder kind) — content-root is skipped upstream', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'folder', '')).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('returns unreadable for absolute path', () => {
      const brain = makeBrain();
      try {
        writeFileSync(join(brain, 'README.md'), '# hi\n');
        expect(checkTargetExists(brain, 'doc', join(brain, 'README.md'))).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('returns unreadable for path with a NUL byte', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'doc', 'a\0b.md')).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('returns unreadable for path containing a `..` segment', () => {
      const brain = makeBrain();
      try {
        writeFileSync(join(brain, 'README.md'), '# hi\n');
        expect(checkTargetExists(brain, 'doc', 'docs/../README.md')).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('returns unreadable for path that escapes the brain root (`../`)', () => {
      const brain = makeBrain();
      try {
        expect(checkTargetExists(brain, 'doc', '../escape.md')).toEqual('unreadable');
      } finally {
        cleanup(brain);
      }
    });

    test('does not confuse sibling-directory prefix matches with containment', () => {
      const parent = mkdtempSync(join(tmpdir(), 'ok-check-target-exists-parent-'));
      try {
        const brain = join(parent, 'proj');
        const sibling = join(parent, 'proj-evil');
        mkdirSync(brain);
        mkdirSync(sibling);
        writeFileSync(join(sibling, 'file.md'), 'no\n');
        expect(checkTargetExists(brain, 'doc', '../proj-evil/file.md')).toEqual('unreadable');
      } finally {
        cleanup(parent);
      }
    });
  });

  describe('graceful-fail (kind-agnostic)', () => {
    test('returns missing when projectPath itself does not exist', () => {
      const parent = makeBrain();
      try {
        expect(checkTargetExists(join(parent, 'absent', 'proj'), 'doc', 'README.md')).toEqual(
          'missing',
        );
      } finally {
        cleanup(parent);
      }
    });

    test('handles an unreadable directory as unreadable, not missing', (ctx) => {
      ctx.skip(
        process.getuid?.() === 0,
        'root bypasses the directory permission refusal this test induces',
      );
      const brain = makeBrain();
      try {
        mkdirSync(join(brain, 'locked'), { recursive: true });
        writeFileSync(join(brain, 'locked', 'file.md'), '# hi\n');
        const restoreChild =
          process.platform === 'win32'
            ? restrictFilePermissions(join(brain, 'locked', 'file.md'), 0o000, ['ReadAttributes'])
            : () => {};
        try {
          const restoreParent = restrictFilePermissions(join(brain, 'locked'), 0o000, [
            'ReadData',
            'Traverse',
          ]);
          try {
            const result = checkTargetExists(brain, 'doc', 'locked/file.md');
            expect(result).toEqual('unreadable');
          } finally {
            restoreParent();
          }
        } finally {
          restoreChild();
        }
      } finally {
        cleanup(brain);
      }
    });
  });
});
