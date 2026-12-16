import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brainStateFoldersDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import {
  buildDesktopUninstallCleanupScript,
  collectDesktopUninstallBrainCandidates,
  defaultDesktopUninstallLogPath,
  desktopUninstallConfirmNotice,
  desktopUninstallFailureNotice,
  isSupportedApplicationsBundle,
  readDesktopUninstallLogForDisplay,
  resolveAppBundleFromExecPath,
  resolveDesktopUninstallUiPreviewMode,
  selectDesktopUninstallBrainsByIndex,
} from '../../src/main/desktop-uninstall.ts';

const tempDir = createTempDirFactory(afterEach);

function isolatedHome(): string {
  const home = tempDir('ok-uninstall-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return home;
}

afterEach(() => vi.unstubAllEnvs());

describe('desktop self-uninstall helpers', () => {
  test('resolves only packaged macOS .app exec paths', () => {
    expect(
      resolveAppBundleFromExecPath(
        '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
        'darwin',
      ),
    ).toBe('/Applications/OpenKnowledge.app');
    expect(
      resolveAppBundleFromExecPath(
        '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
        'linux',
      ),
    ).toBeNull();
    expect(resolveAppBundleFromExecPath('/usr/bin/node', 'darwin')).toBeNull();
  });

  test('allows only the canonical Applications install locations', () => {
    expect(isSupportedApplicationsBundle('/Applications/OpenKnowledge.app', '/Users/alice')).toBe(
      true,
    );
    expect(
      isSupportedApplicationsBundle('/Users/alice/Applications/OpenKnowledge.app', '/Users/alice'),
    ).toBe(true);
    expect(
      isSupportedApplicationsBundle('/Volumes/OpenKnowledge/OpenKnowledge.app', '/Users/alice'),
    ).toBe(false);
    expect(
      isSupportedApplicationsBundle('/Applications/OpenKnowledge Beta.app', '/Users/alice'),
    ).toBe(false);
  });

  test('collects open, recent, and running brain candidates with external folder state', () => {
    const home = isolatedHome();
    const open = join(home, 'open');
    const dupe = join(home, 'dupe');
    const recent = join(home, 'recent');
    const running = join(home, 'running');
    for (const dir of [open, dupe, recent, running]) {
      mkdirSync(dir);
      mkdirSync(join(brainStateRoot(dir), '.openknowledge'), { recursive: true });
    }
    const candidates = collectDesktopUninstallBrainCandidates({
      openProjectPaths: [open, dupe],
      recentProjects: [{ path: recent }, { path: dupe }, { path: join(home, 'missing') }],
      lockDirs: [running, dupe].map((dir) => join(dir, '.openknowledge', 'local')),
    });

    expect(candidates).toEqual([
      { path: open, open: true, recent: false, running: false },
      { path: dupe, open: true, recent: true, running: true },
      { path: recent, open: false, recent: true, running: false },
      { path: running, open: false, recent: false, running: true },
    ]);
  });

  test('only offers safe folders with a real state directory, including earlier layouts', () => {
    const home = isolatedHome();
    const earlier = join(home, 'earlier');
    const unmapped = join(brainStateFoldersDir(), 'orphan');
    for (const dir of [earlier, unmapped])
      mkdirSync(join(dir, '.openknowledge'), { recursive: true });
    const link = join(home, 'link');
    mkdirSync(link);
    symlinkSync(join(earlier, '.openknowledge'), join(link, '.openknowledge'), 'junction');
    const file = join(home, 'file');
    mkdirSync(file);
    writeFileSync(join(file, '.openknowledge'), 'keep');
    const candidates = collectDesktopUninstallBrainCandidates({
      openProjectPaths: [],
      recentProjects: [earlier, home, resolve('/'), link, file].map((path) => ({ path })),
      lockDirs: [join(unmapped, '.openknowledge', 'local')],
    });
    expect(candidates).toEqual([{ path: earlier, open: false, recent: true, running: false }]);
  });

  test('resolves a picker intent to candidates the renderer could not have widened', () => {
    const candidates = [
      { path: '/work/a', open: true, recent: false, running: false },
      { path: '/work/b', open: false, recent: true, running: false },
      { path: '/work/c', open: false, recent: false, running: true },
    ];

    expect(selectDesktopUninstallBrainsByIndex(candidates, [1])).toEqual([candidates[1]]);
    expect(selectDesktopUninstallBrainsByIndex(candidates, [])).toEqual([]);

    expect(
      selectDesktopUninstallBrainsByIndex(candidates, [
        3,
        99,
        -1,
        1.5,
        Number.NaN,
        '0',
        '/etc/passwd',
        { path: '/etc/passwd' },
        null,
      ]),
    ).toEqual([]);
    expect(selectDesktopUninstallBrainsByIndex(candidates, '/etc/passwd')).toEqual([]);
    expect(selectDesktopUninstallBrainsByIndex(candidates, undefined)).toEqual([]);

    expect(selectDesktopUninstallBrainsByIndex(candidates, [2, 0, 2])).toEqual([
      candidates[0],
      candidates[2],
    ]);
  });

  test('quotes each folder passed to uninstall', () => {
    const script = buildDesktopUninstallCleanupScript({
      cliPath: "/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok's.sh",
      projectPaths: ['/work/a', "/work/quote's"],
      logPath: '/Users/alice/Library/Logs/OpenKnowledge/uninstall.log',
    });

    expect(script).toContain(
      `"$OK_CLI" uninstall --yes --brain-path '/work/a' --brain-path '/work/quote'\\''s'`,
    );
    expect(script).not.toContain('osascript');
    expect(script).not.toContain('Finder');
    expect(script).toContain(
      "OK_CLI='/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok'\\''s.sh'",
    );
  });

  test('an empty selection only uninstalls globally', () => {
    const script = buildDesktopUninstallCleanupScript({
      cliPath: '/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh',
      projectPaths: [],
      logPath: '/Users/alice/Library/Logs/OpenKnowledge/uninstall.log',
    });

    expect(script).not.toContain('--brain-path');
    expect(script).toContain('"$OK_CLI" uninstall --yes');
  });

  test('default log path lives outside app data and is timestamped safely', () => {
    expect(
      defaultDesktopUninstallLogPath('/Users/alice', new Date('2026-07-08T01:02:03.004Z')),
    ).toBe(
      join(
        '/Users/alice',
        'Library',
        'Logs',
        'OpenKnowledge',
        'uninstall-2026-07-08T01-02-03-004Z.log',
      ),
    );
  });

  test('reads the cleanup log for display, tail-truncating oversized logs', () => {
    expect(readDesktopUninstallLogForDisplay('/log', { readFile: () => 'cleanup output\n' })).toBe(
      'cleanup output',
    );
    expect(readDesktopUninstallLogForDisplay('/log', { readFile: () => '  \n' })).toBeNull();
    expect(
      readDesktopUninstallLogForDisplay('/log', {
        readFile: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toBeNull();

    const truncated = readDesktopUninstallLogForDisplay('/log', {
      readFile: () => `start-marker${'x'.repeat(8000)}end-marker`,
    });
    const elision = '… (earlier lines omitted — full log on disk)\n';
    expect(truncated?.slice(0, elision.length)).toBe(elision);
    expect(truncated?.slice(-'end-marker'.length)).toBe('end-marker');
    expect(truncated).not.toContain('start-marker');
  });

  test('failure notice embeds the log and still names the saved file', () => {
    const notice = desktopUninstallFailureNotice({
      error: 'cleanup process exited with code 1',
      logPath: '/Users/alice/Library/Logs/OpenKnowledge/uninstall.log',
      logText: 'Could not remove:\n  ✗ Remove .claude/skills/pack/',
    });
    expect(notice.log).toContain('✗ Remove .claude/skills/pack/');
    expect(notice.footnote).toContain('/Users/alice/Library/Logs/OpenKnowledge/uninstall.log');

    const noLog = desktopUninstallFailureNotice({
      error: 'cleanup process exited with code 1',
      logPath: '/log',
      logText: null,
    });
    expect(noLog.log).toBeUndefined();
    expect(noLog.paragraphs).toContain('cleanup process exited with code 1');
    expect(noLog.footnote).toContain('/log');
  });

  test('the confirmation names everything a default uninstall keeps', () => {
    expect(desktopUninstallConfirmNotice().paragraphs[0]).toContain(
      'keeps your markdown content, SQLite brains and authored skills.',
    );
  });

  test('notice copy stays terse and routes trash guidance post-cleanup', () => {
    const confirm = desktopUninstallConfirmNotice();
    expect(confirm.cancelLabel).toBe('Cancel');
    expect(confirm.danger).toBe(true);
    expect(confirm.paragraphs.join(' ')).not.toContain('Trash');
  });
});

describe('resolveDesktopUninstallUiPreviewMode', () => {
  test('always returns null in a packaged build, even for a valid mode', () => {
    for (const raw of ['success', 'failure', 'renderer', 'picker', 'survey', 'notice', '1']) {
      expect(resolveDesktopUninstallUiPreviewMode(raw, true)).toBeNull();
    }
  });

  test('maps each recognized env value to its mode in a dev build', () => {
    expect(resolveDesktopUninstallUiPreviewMode('success', false)).toBe('success');
    expect(resolveDesktopUninstallUiPreviewMode('1', false)).toBe('success');
    expect(resolveDesktopUninstallUiPreviewMode('true', false)).toBe('success');
    expect(resolveDesktopUninstallUiPreviewMode('failure', false)).toBe('failure');
    expect(resolveDesktopUninstallUiPreviewMode('fail', false)).toBe('failure');
    expect(resolveDesktopUninstallUiPreviewMode('renderer', false)).toBe('renderer');
    expect(resolveDesktopUninstallUiPreviewMode('picker', false)).toBe('picker');
    expect(resolveDesktopUninstallUiPreviewMode('survey', false)).toBe('survey');
    expect(resolveDesktopUninstallUiPreviewMode('notice', false)).toBe('notice');
  });

  test('returns null for an unset or unrecognized value in a dev build', () => {
    expect(resolveDesktopUninstallUiPreviewMode(undefined, false)).toBeNull();
    expect(resolveDesktopUninstallUiPreviewMode('', false)).toBeNull();
    expect(resolveDesktopUninstallUiPreviewMode('failed', false)).toBeNull();
  });
});
