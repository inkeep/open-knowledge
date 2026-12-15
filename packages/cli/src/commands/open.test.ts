import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OpenTargetOptions } from '../utils/open-target.ts';
import {
  type DesktopAppTarget,
  type DetectDeps,
  type DetectResult,
  detectDesktop,
} from './desktop-dispatch.ts';
import { createRealOpenDeps, type OpenDeps, type OpenTarget, runOpen } from './open.ts';

const STABLE_APP: DesktopAppTarget = {
  bundlePath: '/Applications/OpenKnowledge.app',
  protocolScheme: 'openknowledge',
  brainField: 'project',
};

const CLOUD_APP: DesktopAppTarget = {
  bundlePath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
  protocolScheme: 'openknowledge-cloud',
  brainField: 'brain',
};

const BETA_APP: DesktopAppTarget = {
  bundlePath: '/Applications/OpenKnowledge Beta.app',
  protocolScheme: 'openknowledge-beta',
  brainField: 'project',
};

const folderOnDisk = (_brainDir: string, name: string): OpenTarget => ({
  kind: 'folder',
  folderPath: name,
});

function makeDeps(overrides: Partial<OpenDeps> = {}): {
  deps: OpenDeps;
  opened: string[];
  openedOptions: Array<Pick<OpenTargetOptions, 'desktopBundlePath'> | undefined>;
  logs: string[];
  errors: string[];
} {
  const opened: string[] = [];
  const openedOptions: Array<Pick<OpenTargetOptions, 'desktopBundlePath'> | undefined> = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const deps: OpenDeps = {
    detectDesktopApp: () => null,
    resolveBaseUrl: () => null,
    locate: (_brainDir, name) => ({ kind: 'doc', path: storedDocumentPath(name) }),
    openTarget: async (t, options) => {
      opened.push(t);
      openedOptions.push(options);
      return { ok: true };
    },
    findAncestorBrain: () => null,
    isBrainRoot: () => true,
    enclosingBrain: () => null,
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
    ...overrides,
  };
  return { deps, opened, openedOptions, logs, errors };
}

describe('runOpen', () => {
  test('doc with a desktop bundle → openknowledge:// deep link, exit 0', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    const code = await runOpen('bim-brain/log.md', { brain: '/abs/proj' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge://open?project=%2Fabs%2Fproj&path=bim-brain%2Flog.md']);
  });

  test('doc with a desktop bundle threads the verified bundle path to openTarget', async () => {
    const { deps, openedOptions } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    await runOpen('bim-brain/log.md', { brain: '/abs/proj' }, deps);
    expect(openedOptions).toEqual([{ desktopBundlePath: '/Applications/OpenKnowledge.app' }]);
  });

  test('doc, no bundle but UI running → browser route, exit 0', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => null,
      resolveBaseUrl: () => 'http://localhost:5173',
    });
    const code = await runOpen('specs/foo/SPEC.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['http://localhost:5173/#/specs/foo/SPEC.md']);
  });

  test('launcher failure returns exit 1 without printing a success message', async () => {
    const { deps, logs, errors } = makeDeps({
      detectDesktopApp: () => null,
      resolveBaseUrl: () => 'http://localhost:5173',
      openTarget: async () => ({ ok: false, reason: 'not-installed', launcher: 'xdg-open' }),
    });

    const code = await runOpen('specs/foo/SPEC.md', { brain: '/p' }, deps);

    expect(code).toBe(1);
    expect(logs).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Could not open http://localhost:5173/#/specs/foo/SPEC.md');
    expect(errors[0]).toContain('xdg-open is not installed or cannot be executed');
  });

  test('doc, neither desktop nor UI → error, exit 1, nothing opened', async () => {
    const { deps, opened, errors } = makeDeps();
    const code = await runOpen('foo', { brain: '/p' }, deps);
    expect(code).toBe(1);
    expect(opened).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('https://openknowledge.ai/download');
  });

  test('folder with a desktop bundle → folder= deep link, exit 0', async () => {
    const { deps, opened, openedOptions } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    const code = await runOpen('specs/foo/', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge://open?project=%2Fp&folder=specs%2Ffoo']);
    expect(openedOptions).toEqual([{ desktopBundlePath: '/Applications/OpenKnowledge.app' }]);
  });

  test('folder, no bundle but UI running → browser folder route, exit 0', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => null,
      resolveBaseUrl: () => 'http://localhost:5173',
    });
    const code = await runOpen('specs/foo/', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['http://localhost:5173/#/specs/foo/']);
  });

  test('auto-detects a folder from disk (no trailing slash needed)', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      locate: folderOnDisk,
    });
    const code = await runOpen('specs/foo', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge://open?project=%2Fp&folder=specs%2Ffoo']);
  });

  test('trailing slash infers folder intent even when the disk holds a file at that path', async () => {
    const { deps, opened } = makeDeps({
      resolveBaseUrl: () => 'http://localhost:5173',
    });
    const code = await runOpen('specs/foo/', {}, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['http://localhost:5173/#/specs/foo/']);
  });

  test('a name with a traversal/unsafe segment → error before any open', async () => {
    const { deps, opened, errors } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    for (const bad of ['../../etc', '/abs', 'a\\b']) {
      const code = await runOpen(bad, { brain: '/p' }, deps);
      expect(code).toBe(1);
    }
    expect(opened).toEqual([]);
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  test('folder with no UI running → error, exit 1', async () => {
    const { deps, errors } = makeDeps({ resolveBaseUrl: () => null });
    const code = await runOpen('specs/foo/', { brain: '/p' }, deps);
    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
  });

  test('empty target (bare slash) → error, exit 1', async () => {
    const { deps, errors } = makeDeps();
    const code = await runOpen('/', {}, deps);
    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
  });

  test.each([
    ['..', '../sibling'],
    ['nested ..', 'a/../b'],
    ['leading slash', '/abs/doc'],
    ['backslash', 'a\\b'],
  ])(
    'rejects names the desktop parser would drop (%s) instead of false success',
    async (_label, name) => {
      const { deps, opened, errors } = makeDeps({
        detectDesktopApp: () => STABLE_APP,
      });
      const code = await runOpen(name, { brain: '/p' }, deps);
      expect(code).toBe(1);
      expect(opened).toEqual([]);
      expect(errors).toHaveLength(1);
    },
  );

  test('rejects unsafe folder names too', async () => {
    const { deps, opened, errors } = makeDeps({ resolveBaseUrl: () => 'http://localhost:5173' });
    const code = await runOpen('specs/..', { brain: '/p' }, deps);
    expect(code).toBe(1);
    expect(opened).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test.each<{ name: string; classify: 'doc' | 'folder'; url: string }>([
    { name: './notes/page.md', classify: 'doc', url: 'http://localhost:5173/#/notes/page.md' },
    { name: 'notes/./page.md', classify: 'doc', url: 'http://localhost:5173/#/notes/page.md' },
    { name: './notes', classify: 'folder', url: 'http://localhost:5173/#/notes/' },
    { name: 'notes/./sub/', classify: 'folder', url: 'http://localhost:5173/#/notes/sub/' },
  ])(
    'browser route for $name drops the . segments the app refuses',
    async ({ name, classify, url }) => {
      const { deps, opened } = makeDeps({
        resolveBaseUrl: () => 'http://localhost:5173',
        locate: (_brainDir, cleanName): OpenTarget =>
          classify === 'folder'
            ? { kind: 'folder', folderPath: cleanName }
            : { kind: 'doc', path: storedDocumentPath(cleanName) },
      });
      const code = await runOpen(name, { brain: '/p' }, deps);
      expect(code).toBe(0);
      expect(opened).toEqual([url]);
    },
  );

  test('desktop deep link for ./notes/page.md names the page without the . segment', async () => {
    const { deps, opened } = makeDeps({ detectDesktopApp: () => STABLE_APP });
    const code = await runOpen('./notes/page.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge://open?project=%2Fp&path=notes%2Fpage.md']);
  });

  test('doc deep link encodes the whole path including the slash (%2F)', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    const code = await runOpen('notes/My Doc#1.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge://open?project=%2Fp&path=notes%2FMy%20Doc%231.md']);
  });

  test('browser route encodes per-segment, preserving the slash', async () => {
    const { deps, opened } = makeDeps({ resolveBaseUrl: () => 'http://localhost:5173' });
    const code = await runOpen('notes/My Doc#1.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['http://localhost:5173/#/notes/My%20Doc%231.md']);
  });
});

describe('runOpen opens exactly the file typed', () => {
  function brainWith(files: readonly string[]): string {
    const brain = mkdtempSync(join(tmpdir(), 'ok-open-exact-'));
    onTestFinished(() => rmSync(brain, { recursive: true, force: true }));
    for (const file of files) {
      mkdirSync(join(brain, file, '..'), { recursive: true });
      writeFileSync(join(brain, file), '# Page\n');
    }
    return brain;
  }

  function openOnDisk() {
    return makeDeps({
      resolveBaseUrl: () => 'http://localhost:5173',
      locate: createRealOpenDeps().locate,
    });
  }

  test('the file typed with its extension opens at that path', async () => {
    const brain = brainWith(['setup.md']);
    const { deps, opened } = openOnDisk();

    expect(await runOpen('setup.md', { brain }, deps)).toBe(0);

    expect(opened).toEqual(['http://localhost:5173/#/setup.md']);
  });

  test('a name without its extension opens that exact path and adds no extension', async () => {
    const brain = brainWith(['setup.md']);
    const { deps, opened } = openOnDisk();

    expect(await runOpen('setup', { brain }, deps)).toBe(0);

    expect(opened).toEqual(['http://localhost:5173/#/setup']);
  });

  test.each([
    ['foo.md', 'http://localhost:5173/#/foo.md'],
    ['foo.mdx', 'http://localhost:5173/#/foo.mdx'],
  ])('a same-stem pair opens the one typed: %s', async (typed, url) => {
    const brain = brainWith(['foo.md', 'foo.mdx']);
    const { deps, opened } = openOnDisk();

    expect(await runOpen(typed, { brain }, deps)).toBe(0);

    expect(opened).toEqual([url]);
  });
});

describe('createRealOpenDeps wiring', () => {
  test('detectDesktopApp collapses a bundlePath-absent DetectResult to null (the force-browser/no-bundle contract)', () => {
    const deps = createRealOpenDeps(() => ({
      available: false,
      reason: 'force-browser',
      cliProduct: 'stable',
    }));
    expect(deps.detectDesktopApp()).toBeNull();
  });

  test('detectDesktopApp returns the bundle path and Stable scheme when detect reports a Stable bundle', () => {
    const deps = createRealOpenDeps(() => ({
      available: true,
      reason: 'available',
      bundlePath: '/Applications/OpenKnowledge.app',
      product: 'stable',
      cliProduct: 'stable',
    }));
    expect(deps.detectDesktopApp()).toEqual(STABLE_APP);
  });

  test('detectDesktopApp returns the bundle path when available:false but bundlePath is set', () => {
    const deps = createRealOpenDeps(() => ({
      available: false,
      reason: 'headless',
      bundlePath: '/Applications/OpenKnowledge.app',
      product: 'stable',
      cliProduct: 'stable',
    }));
    expect(deps.detectDesktopApp()).toEqual(STABLE_APP);
  });

  test('detectDesktopApp carries the Beta scheme for a Beta bundle', () => {
    const deps = createRealOpenDeps(() => ({
      available: true,
      reason: 'available',
      bundlePath: '/Applications/OpenKnowledge Beta.app',
      product: 'beta',
      cliProduct: 'beta',
    }));
    expect(deps.detectDesktopApp()).toEqual(BETA_APP);
  });

  test('detectDesktopApp names the brain field only for a Cloud bundle, since Stable and Beta builds read the project field', () => {
    const deps = createRealOpenDeps(() => ({
      available: true,
      reason: 'available',
      bundlePath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
      product: 'cloud',
      cliProduct: 'cloud',
    }));
    expect(deps.detectDesktopApp()).toEqual(CLOUD_APP);
  });
});

describe('Beta desktop app', () => {
  const macBetaCli: DetectDeps = {
    platform: 'darwin',
    env: { ELECTRON_RUN_AS_NODE: '1' },
    execPath: '/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta',
    isTTY: true,
    statSync: () => null,
  };

  function withRealDetection(detect: () => DetectResult): ReturnType<typeof makeDeps> {
    const recorder = makeDeps();
    const { detectDesktopApp: _stubbed, ...stubs } = recorder.deps;
    return { ...recorder, deps: { ...createRealOpenDeps(detect), ...stubs } };
  }

  test('a doc deep link uses the Beta scheme so it reaches the Beta app', async () => {
    const { deps, opened, openedOptions } = makeDeps({ detectDesktopApp: () => BETA_APP });
    const code = await runOpen('notes/plan.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge-beta://open?project=%2Fp&path=notes%2Fplan.md']);
    expect(openedOptions).toEqual([{ desktopBundlePath: BETA_APP.bundlePath }]);
  });

  test('folder deep links use the Beta scheme', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => BETA_APP,
      locate: folderOnDisk,
    });
    await runOpen('specs', { brain: '/p' }, deps);
    expect(opened).toEqual(['openknowledge-beta://open?project=%2Fp&folder=specs']);
  });

  test('the bundled Beta CLI on macOS deep-links into the Beta app, not Stable', async () => {
    const { deps, opened, openedOptions } = withRealDetection(() => detectDesktop(macBetaCli));
    const code = await runOpen('notes/plan.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge-beta://open?project=%2Fp&path=notes%2Fplan.md']);
    expect(openedOptions).toEqual([{ desktopBundlePath: BETA_APP.bundlePath }]);
  });

  test('the bundled Stable CLI keeps the Stable scheme', async () => {
    const { deps, opened } = withRealDetection(() =>
      detectDesktop({
        ...macBetaCli,
        execPath: '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
      }),
    );
    await runOpen('notes/plan.md', { brain: '/p' }, deps);
    expect(opened).toEqual(['openknowledge://open?project=%2Fp&path=notes%2Fplan.md']);
  });
});

describe('Cloud desktop app', () => {
  const linuxCloudCli: DetectDeps = {
    platform: 'linux',
    env: { ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0' },
    execPath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
    isTTY: true,
    statSync: () => null,
  };

  test('a doc deep link uses the Cloud scheme so it reaches the Cloud app', async () => {
    const { deps, opened, openedOptions } = makeDeps({ detectDesktopApp: () => CLOUD_APP });
    const code = await runOpen('notes/plan.md', { brain: '/p' }, deps);
    expect(code).toBe(0);
    expect(opened).toEqual(['openknowledge-cloud://open?brain=%2Fp&path=notes%2Fplan.md']);
    expect(openedOptions).toEqual([{ desktopBundlePath: CLOUD_APP.bundlePath }]);
  });

  test('folder deep links use the Cloud scheme', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => CLOUD_APP,
      locate: folderOnDisk,
    });
    await runOpen('specs', { brain: '/p' }, deps);
    expect(opened).toEqual(['openknowledge-cloud://open?brain=%2Fp&folder=specs']);
  });

  test('the bundled Cloud CLI on Linux deep-links into the Cloud app, not Stable', async () => {
    const real = createRealOpenDeps(() => detectDesktop(linuxCloudCli));
    const { deps, opened } = makeDeps({ detectDesktopApp: real.detectDesktopApp });
    await runOpen('notes/plan.md', { brain: '/p' }, deps);
    expect(opened).toEqual(['openknowledge-cloud://open?brain=%2Fp&path=notes%2Fplan.md']);
  });
});

describe('resolved-brain disclosure', () => {
  test('doc open names the absolute brain root', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
    });
    const code = await runOpen('specs/foo/SPEC.md', { brain: '/abs/proj' }, deps);
    expect(code).toBe(0);
    expect(logs).toContain('Brain: /abs/proj');
  });

  test('folder open names the absolute brain root', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => null,
      resolveBaseUrl: () => 'http://localhost:5173',
      locate: folderOnDisk,
    });
    const code = await runOpen('specs/foo', { brain: '/abs/proj' }, deps);
    expect(code).toBe(0);
    expect(logs).toContain('Brain: /abs/proj');
  });

  test('a failed open discloses nothing (no false brain claim)', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      openTarget: async () => ({ ok: false, reason: 'not-installed', launcher: '/usr/bin/open' }),
    });
    const code = await runOpen('doc', { brain: '/abs/proj' }, deps);
    expect(code).toBe(1);
    expect(logs).toEqual([]);
  });

  test('a nested brain root names BOTH roots, once', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      findAncestorBrain: () => '/abs',
    });
    const code = await runOpen('doc', { brain: '/abs/nested' }, deps);
    expect(code).toBe(0);
    const nested = logs.filter((l) => l.startsWith('Note:'));
    expect(nested).toHaveLength(1);
    expect(nested[0]).toContain('/abs/nested');
    expect(nested[0]).toContain('/abs');
  });

  test('a non-nested brain root says nothing extra', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      findAncestorBrain: () => null,
    });
    await runOpen('doc', { brain: '/abs/proj' }, deps);
    expect(logs.filter((l) => l.startsWith('Note:'))).toHaveLength(0);
  });
});

describe('explicit --brain validation', () => {
  test('refuses an override that does not name a brain, without opening anything', async () => {
    const { deps, opened, errors } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      isBrainRoot: () => false,
    });
    const code = await runOpen('README', { brain: '/tmp/not-a-project' }, deps);
    expect(code).toBe(1);
    expect(opened).toEqual([]);
    expect(errors.join('\n')).toContain('not an OpenKnowledge brain');
  });

  test('honors an override that does name a brain', async () => {
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      isBrainRoot: () => true,
    });
    const code = await runOpen('README', { brain: '/tmp/real-project' }, deps);
    expect(code).toBe(0);
    expect(opened[0]).toContain(encodeURIComponent('/tmp/real-project'));
  });

  test('an absent override keeps the cwd default and is never validated', async () => {
    let consulted = false;
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      isBrainRoot: () => {
        consulted = true;
        return false;
      },
    });
    const code = await runOpen('README', {}, deps);
    expect(code).toBe(0);
    expect(consulted).toBe(false);
    expect(logs.filter((l) => l.startsWith('Project:'))).toHaveLength(0);
    expect(logs.join('\n')).toContain('not an OpenKnowledge brain');
  });
});

describe('running outside any brain', () => {
  test('does not call the cwd fallback a brain', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      enclosingBrain: () => null,
    });
    const code = await runOpen('notes', {}, deps);
    expect(code).toBe(0);
    expect(logs.some((l) => l.startsWith('Project:'))).toBe(false);
    expect(logs.some((l) => l.startsWith('Working directory:'))).toBe(true);
  });

  test('does not derive a nested-brain note from a non-brain directory', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      enclosingBrain: () => null,
      findAncestorBrain: () => '/repo/root',
    });
    await runOpen('notes', {}, deps);
    expect(logs.filter((l) => l.startsWith('Note:'))).toHaveLength(0);
  });
});

describe('running from a subdirectory of a brain', () => {
  test('acts on the enclosing brain, not the subdirectory it was run from', async () => {
    const { deps, opened, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      enclosingBrain: () => '/repo/root',
      findAncestorBrain: () => null,
    });
    const code = await runOpen('notes', {}, deps);
    expect(code).toBe(0);
    expect(opened[0]).toContain(encodeURIComponent('/repo/root'));
    expect(logs.join('\n')).toContain('/repo/root');
  });

  test('does not claim a nested topology just because it ran below the root', async () => {
    const { deps, logs } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      enclosingBrain: () => '/repo/root',
      findAncestorBrain: () => null,
    });
    await runOpen('notes', {}, deps);
    expect(logs.join('\n').toLowerCase()).not.toContain('nested');
  });

  test('an explicit --brain is never overridden by the cwd lookup', async () => {
    let consulted = false;
    const { deps, opened } = makeDeps({
      detectDesktopApp: () => STABLE_APP,
      enclosingBrain: () => {
        consulted = true;
        return '/repo/root';
      },
      isBrainRoot: () => true,
    });
    await runOpen('notes', { brain: '/other/project' }, deps);
    expect(consulted).toBe(false);
    expect(opened[0]).toContain(encodeURIComponent('/other/project'));
  });
});

describe('runOpen hints name the running channel command', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])('%s', async (channel, command) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const missing = makeDeps();
    expect(await runOpen('', { brain: '/abs/proj' }, missing.deps)).toBe(1);
    expect(missing.errors).toEqual(['Nothing to open: pass a doc or folder path.']);

    const noTarget = makeDeps();
    expect(await runOpen('notes', { brain: '/abs/proj' }, noTarget.deps)).toBe(1);
    expect(noTarget.errors.join('\n')).toContain(
      `or run \`${command} start\` to serve the editor, then retry.`,
    );
  });
});
