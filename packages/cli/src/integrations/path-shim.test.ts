import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathShimBlockLabel, pathShimFishConfFileName } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  extraSymlinkStillOurs,
  PATH_SHIM_BEGIN,
  PATH_SHIM_END,
  pathInstallMarkerPath,
  pathShimFishConfNames,
  readPathInstallMarker,
  stripManagedPathBlock,
} from './path-shim.ts';

function block(
  inner = '[ -f "$HOME/.openknowledge/env.sh" ] && . "$HOME/.openknowledge/env.sh"',
): string {
  return `${PATH_SHIM_BEGIN}\n${inner}\n${PATH_SHIM_END}\n`;
}

describe('stripManagedPathBlock', () => {
  test('strips the block from a user rc file, preserving every other line', () => {
    const before = `export EDITOR=vim\n\n${block()}\nalias ll='ls -la'\n`;
    const { text, changed, emptyAfter } = stripManagedPathBlock(before);
    expect(changed).toBe(true);
    expect(emptyAfter).toBe(false);
    expect(text).toContain('export EDITOR=vim');
    expect(text).toContain("alias ll='ls -la'");
    expect(text).not.toContain(PATH_SHIM_BEGIN);
    expect(text).not.toContain(PATH_SHIM_END);
  });

  test('reports emptyAfter for an OK-owned file whose only content is the block', () => {
    const { text, changed, emptyAfter } = stripManagedPathBlock(block());
    expect(changed).toBe(true);
    expect(emptyAfter).toBe(true);
    expect(text.trim()).toBe('');
  });

  test('is a no-op for a file with no managed block', () => {
    const before = 'export PATH="$HOME/bin:$PATH"\n';
    const { text, changed, emptyAfter } = stripManagedPathBlock(before);
    expect(changed).toBe(false);
    expect(emptyAfter).toBe(false);
    expect(text).toBe(before);
  });
});

describe('readPathInstallMarker', () => {
  test('reads a valid v1 marker', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-marker-'));
    try {
      const markerPath = pathInstallMarkerPath(home, 'darwin', {});
      const dir = markerPath.slice(0, markerPath.lastIndexOf('/'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        markerPath,
        JSON.stringify({
          version: 1,
          installedAt: 'x',
          bundleVersion: '1.0.0',
          bundleWrapperPath: '/w',
          binDir: join(home, '.openknowledge', 'bin'),
          envShimPath: join(home, '.openknowledge', 'env.sh'),
          rcFiles: [join(home, '.zshrc')],
          rcOptOuts: [],
          pathDiscovery: null,
          extraSymlinks: [],
        }),
      );
      const marker = readPathInstallMarker(home, undefined, 'darwin', {});
      expect(marker?.version).toBe(1);
      expect(marker?.rcFiles).toEqual([join(home, '.zshrc')]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('returns null for an absent, malformed, or wrong-version marker', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-marker-'));
    try {
      expect(readPathInstallMarker(home, undefined, 'darwin', {})).toBeNull();
      const markerPath = pathInstallMarkerPath(home, 'darwin', {});
      const dir = markerPath.slice(0, markerPath.lastIndexOf('/'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(markerPath, 'not json');
      expect(readPathInstallMarker(home, undefined, 'darwin', {})).toBeNull();
      writeFileSync(markerPath, JSON.stringify({ version: 2 }));
      expect(readPathInstallMarker(home, undefined, 'darwin', {})).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('extraSymlinkStillOurs', () => {
  test('true only when the path is a symlink still pointing at the recorded target', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-xsym-'));
    try {
      const target = join(dir, '.openknowledge', 'bin', 'ok');
      const link = join(dir, 'ok');
      symlinkSync(target, link);
      expect(extraSymlinkStillOurs(link, target)).toBe(true);
      expect(extraSymlinkStillOurs(link, join(dir, 'somewhere-else'))).toBe(false);
      const plain = join(dir, 'plain');
      writeFileSync(plain, 'x');
      expect(extraSymlinkStillOurs(plain, target)).toBe(false);
      expect(extraSymlinkStillOurs(join(dir, 'missing'), target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('path shim per channel', () => {
  const BETA_BLOCK =
    '# >>> open-knowledge beta cli >>>\n[ -f "$HOME/.openknowledge-beta/env.sh" ] && . "$HOME/.openknowledge-beta/env.sh"\n# <<< open-knowledge beta cli <<<\n';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('Stable keeps its Application Support marker and strips only the Stable block', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(pathInstallMarkerPath('/home/me', 'darwin')).toBe(
      join('/home/me', 'Library', 'Application Support', 'OpenKnowledge', 'path-install.json'),
    );
    const { text } = stripManagedPathBlock(`${block()}${BETA_BLOCK}`);
    expect(text).toBe(BETA_BLOCK);
  });

  test('strips a block the open-knowledge command wrote and a current block in the same file', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const retired =
      '# >>> open-knowledge cli >>>\n[ -f "$HOME/.open-knowledge/env.sh" ] && . "$HOME/.open-knowledge/env.sh"\n# <<< open-knowledge cli <<<\n';
    const before = `export EDITOR=vim\n${retired}${block()}alias ll='ls -la'\n`;
    expect(stripManagedPathBlock(before)).toEqual({
      text: "export EDITOR=vim\nalias ll='ls -la'\n",
      changed: true,
      emptyAfter: false,
    });
  });

  test('Beta reads its marker under ~/.openknowledge-beta and strips only the Beta block', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(pathInstallMarkerPath('/home/me', 'darwin')).toBe(
      join('/home/me', '.openknowledge-beta', 'path-install.json'),
    );
    const { text, changed } = stripManagedPathBlock(`${block()}${BETA_BLOCK}`);
    expect(changed).toBe(true);
    expect(text).toBe(block());
  });

  test.each(['openknowledge beta cli', 'open-knowledge beta cli'])(
    'Beta removes both fish file names and a %s block the desktop installer writes',
    (label) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
      expect(pathShimFishConfNames()[0]).toBe(pathShimFishConfFileName('beta'));
      expect(pathShimFishConfNames()).toEqual([
        'openknowledge-beta.fish',
        'open-knowledge-beta.fish',
      ]);
      expect(pathShimBlockLabel('beta')).toBe('openknowledge beta cli');
      const fish = `# >>> ${label} >>>\nset -gx PATH "$HOME/.openknowledge-beta/bin" $PATH\n# <<< ${label} <<<\n`;
      expect(stripManagedPathBlock(fish)).toEqual({ text: '', changed: true, emptyAfter: true });
    },
  );

  test('Stable removes both of its fish file names', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(pathShimFishConfNames()).toEqual(['openknowledge.fish', 'open-knowledge.fish']);
  });
});

describe('Linux uninstall marker discovery', () => {
  test.each(['current', 'legacy'])(
    'reads the %s marker without Desktop starting first',
    (location) => {
      const home = mkdtempSync(join(tmpdir(), 'ok-linux-marker-read-'));
      try {
        const env = { XDG_CONFIG_HOME: join(home, 'settings') };
        const path =
          location === 'current'
            ? pathInstallMarkerPath(home, 'linux', env)
            : join(home, 'Library', 'Application Support', 'OpenKnowledge', 'path-install.json');
        const marker = { version: 1, rcFiles: [join(home, 'custom.rc')], extraSymlinks: [] };
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(marker));
        expect(readPathInstallMarker(home, undefined, 'linux', env)).toEqual(marker);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test('prefers the current marker over legacy state, including a current unknown version', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-linux-marker-priority-'));
    try {
      const env = { XDG_CONFIG_HOME: join(home, 'settings') };
      const current = pathInstallMarkerPath(home, 'linux', env);
      const legacy = join(
        home,
        'Library',
        'Application Support',
        'OpenKnowledge',
        'path-install.json',
      );
      mkdirSync(dirname(current), { recursive: true });
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, JSON.stringify({ version: 1, rcFiles: ['legacy'] }));
      writeFileSync(current, JSON.stringify({ version: 1, rcFiles: ['current'] }));
      expect(readPathInstallMarker(home, undefined, 'linux', env)?.rcFiles).toEqual(['current']);
      writeFileSync(current, JSON.stringify({ version: 2 }));
      expect(readPathInstallMarker(home, undefined, 'linux', env)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
