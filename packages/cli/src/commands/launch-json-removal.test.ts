import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { removeOwnLaunchEntry } from './launch-json-removal.ts';
import { LAUNCH_CONFIG_NAME } from './mcp-config-write.ts';

function brain(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-launch-'));
  mkdirSync(join(dir, '.claude'), { recursive: true });
  return dir;
}

function writeLaunch(brainRoot: string, value: unknown): string {
  const p = join(brainRoot, '.claude', 'launch.json');
  writeFileSync(p, JSON.stringify(value, null, 2));
  return p;
}

describe('removeOwnLaunchEntry', () => {
  test('surgically removes OK’s entry, preserving a user’s other configuration', () => {
    const dir = brain();
    try {
      const p = writeLaunch(dir, {
        version: '0.2.0',
        configurations: [
          { name: 'My App', type: 'node', request: 'launch' },
          {
            name: LAUNCH_CONFIG_NAME,
            runtimeExecutable: '/bin/sh',
            runtimeArgs: ['-l', '-c', '# ok-ui-v1\nexec open-knowledge start'],
          },
        ],
      });
      const outcome = removeOwnLaunchEntry(dir);
      expect(outcome.kind).toBe('removed');
      const after = JSON.parse(readFileSync(p, 'utf-8'));
      expect(after.configurations).toHaveLength(1);
      expect(after.configurations[0].name).toBe('My App');
      expect(after.version).toBe('0.2.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps the containing file when OK’s entry was the only configuration', () => {
    const dir = brain();
    try {
      const p = writeLaunch(dir, {
        version: '0.2.0',
        configurations: [
          {
            name: LAUNCH_CONFIG_NAME,
            runtimeExecutable: '/bin/sh',
            runtimeArgs: ['-l', '-c', '# ok-ui-v1\nexec open-knowledge start'],
          },
        ],
      });
      const outcome = removeOwnLaunchEntry(dir);
      expect(outcome.kind).toBe('removed');
      expect(existsSync(p)).toBe(true);
      expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({
        version: '0.2.0',
        configurations: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['@inkeep/open-knowledge', 'ui'],
    ['-y', '@inkeep/open-knowledge', 'ui'],
    ['-y', '@inkeep/open-knowledge@latest', 'ui'],
  ])('removes the historical generated npx form %j', (...runtimeArgs) => {
    const dir = brain();
    try {
      const p = writeLaunch(dir, {
        configurations: [
          { name: 'My App', type: 'node' },
          {
            name: LAUNCH_CONFIG_NAME,
            runtimeExecutable: 'npx',
            runtimeArgs,
          },
        ],
      });
      expect(removeOwnLaunchEntry(dir).kind).toBe('removed');
      expect(JSON.parse(readFileSync(p, 'utf8')).configurations).toEqual([
        { name: 'My App', type: 'node' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('not-present when there is no file, no configurations, or no OK entry', () => {
    const dir = brain();
    try {
      expect(removeOwnLaunchEntry(dir).kind).toBe('not-present');
      writeLaunch(dir, { configurations: [{ name: 'Only Mine', type: 'node' }] });
      expect(removeOwnLaunchEntry(dir).kind).toBe('not-present');
      writeLaunch(dir, { version: '0.2.0' });
      expect(removeOwnLaunchEntry(dir).kind).toBe('not-present');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserves a leading BOM while surgically removing OK’s entry', () => {
    const dir = brain();
    try {
      const p = join(dir, '.claude', 'launch.json');
      const body = JSON.stringify(
        {
          version: '0.2.0',
          configurations: [
            { name: 'My App', type: 'node' },
            {
              name: LAUNCH_CONFIG_NAME,
              runtimeExecutable: '/bin/sh',
              runtimeArgs: ['-l', '-c', '# ok-ui-v1\nexec open-knowledge start'],
            },
          ],
        },
        null,
        2,
      );
      writeFileSync(p, `\uFEFF${body}`);
      expect(removeOwnLaunchEntry(dir).kind).toBe('removed');
      const after = readFileSync(p, 'utf-8');
      expect(after.charCodeAt(0)).toBe(0xfeff);
      const parsed = JSON.parse(after.slice(1));
      expect(parsed.configurations).toHaveLength(1);
      expect(parsed.configurations[0].name).toBe('My App');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('declines a malformed launch.json, leaving it byte-identical', () => {
    const dir = brain();
    try {
      const p = join(dir, '.claude', 'launch.json');
      const raw = '{ not valid json ]';
      writeFileSync(p, raw);
      expect(removeOwnLaunchEntry(dir).kind).toBe('declined');
      expect(readFileSync(p, 'utf-8')).toBe(raw);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preserves a same-name foreign configuration without a generated marker', () => {
    const dir = brain();
    try {
      const p = writeLaunch(dir, {
        configurations: [
          {
            name: LAUNCH_CONFIG_NAME,
            runtimeExecutable: '/bin/sh',
            runtimeArgs: ['-l', '-c', 'exec my-own-preview'],
          },
        ],
      });
      const before = readFileSync(p, 'utf8');
      expect(removeOwnLaunchEntry(dir).kind).toBe('not-present');
      expect(readFileSync(p, 'utf8')).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('removeOwnLaunchEntry symlinks', () => {
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

  test('reports a missing launch file under a linked folder as not present', ({
    onTestFinished,
  }) => {
    const home = brain();
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const project = join(home, 'project');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(project);
    symlinkSync(join(home, '.claude'), join(project, '.claude'), directoryLink);

    expect(removeOwnLaunchEntry(project)).toEqual({ kind: 'not-present' });
    expect(lstatSync(join(project, '.claude')).isSymbolicLink()).toBe(true);
  });

  test.for(['.claude', '.claude/launch.json'])(
    'declines an external link at %s and leaves the launch file intact',
    (link, { onTestFinished, skip }) => {
      const type = link === '.claude' ? directoryLink : 'file';
      skip(type === 'file' && process.platform === 'win32', 'Requires a file symlink');
      const home = brain();
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      const target = writeLaunch(home, {
        configurations: [
          {
            name: LAUNCH_CONFIG_NAME,
            runtimeExecutable: '/bin/sh',
            runtimeArgs: ['-l', '-c', '# ok-ui-v1\nexec openknowledge start'],
          },
        ],
      });
      const before = readFileSync(target);
      const project = join(home, 'project');
      const linkPath = join(project, link);
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(join(home, link), linkPath, type);

      expect.soft(removeOwnLaunchEntry(project)).toEqual({
        kind: 'declined',
        reason: 'unresolved-symlink',
      });
      expect(readFileSync(target)).toEqual(before);
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'leaves a linked launch file untouched even when its destination is in the brain',
    () => {
      const dir = brain();
      try {
        const p = writeLaunch(dir, {
          configurations: [
            { name: 'My App', type: 'node' },
            {
              name: LAUNCH_CONFIG_NAME,
              runtimeExecutable: 'npx',
              runtimeArgs: ['-y', '@inkeep/open-knowledge', 'ui'],
            },
          ],
        });
        const target = join(dir, 'dotfiles-launch.json');
        renameSync(p, target);
        symlinkSync('../dotfiles-launch.json', p);
        const before = readFileSync(target);
        expect(removeOwnLaunchEntry(dir)).toEqual({
          kind: 'declined',
          reason: 'unresolved-symlink',
        });
        expect(lstatSync(p).isSymbolicLink()).toBe(true);
        expect(readlinkSync(p)).toBe('../dotfiles-launch.json');
        expect(readFileSync(target)).toEqual(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === 'win32').each(['dangling', 'cycle'])(
    'declines a %s launch symlink without removing it',
    (kind) => {
      const dir = brain();
      try {
        const p = join(dir, '.claude', 'launch.json');
        symlinkSync(kind === 'cycle' ? 'launch.json' : 'missing.json', p);
        expect(removeOwnLaunchEntry(dir)).toEqual({
          kind: 'declined',
          reason: kind === 'cycle' ? 'unresolved-symlink' : 'missing-symlink-target',
        });
        expect(lstatSync(p).isSymbolicLink()).toBe(true);
        expect(existsSync(join(dir, '.claude', 'missing.json'))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
