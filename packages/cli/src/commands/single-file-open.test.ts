import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { BrainFileAdmission } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import {
  type PrepareSingleFileOpenOptions,
  SingleFileBrainOverrideError,
  SingleFileNotFoundError,
  SingleFileNotMarkdownError,
  type SingleFileOpenPlan,
} from '@inkeep/openknowledge-server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OpenTargetOptions } from '../utils/open-target.ts';
import { type DesktopAppTarget, detectDesktop } from './desktop-dispatch.ts';
import {
  createRealSingleFileOpenDeps,
  runSingleFileOpen,
  type SingleFileOpenDeps,
} from './single-file-open.ts';

const STABLE_APP: DesktopAppTarget = {
  bundlePath: '/Applications/OpenKnowledge.app',
  protocolScheme: 'openknowledge',
  brainField: 'project',
};

interface Recorder {
  prepareOptions: Array<PrepareSingleFileOpenOptions | undefined>;
  judged: Array<{ brainFolder: string; file: string }>;
  openTargets: string[];
  openTargetOptions: Array<Pick<OpenTargetOptions, 'desktopBundlePath'> | undefined>;
  projectOpens: Array<{ path: string; projectRoot: string }>;
  browserOpens: Array<Extract<SingleFileOpenPlan, { mode: 'ephemeral' }>>;
  logs: string[];
  errors: string[];
}

function makeDeps(
  overrides: Partial<SingleFileOpenDeps> & { plan?: SingleFileOpenPlan; planThrows?: Error },
): { deps: SingleFileOpenDeps; rec: Recorder } {
  const rec: Recorder = {
    prepareOptions: [],
    judged: [],
    openTargets: [],
    openTargetOptions: [],
    projectOpens: [],
    browserOpens: [],
    logs: [],
    errors: [],
  };
  const deps: SingleFileOpenDeps = {
    prepare: (_filePath, options) => {
      rec.prepareOptions.push(options);
      if (overrides.planThrows) throw overrides.planThrows;
      if (!overrides.plan) throw new Error('no plan configured');
      return overrides.plan;
    },
    judgeBrainFile:
      overrides.judgeBrainFile ??
      (async (brainFolder, file) => {
        rec.judged.push({ brainFolder, file });
        return { kind: 'not-ignored' };
      }),
    detectDesktopApp: overrides.detectDesktopApp ?? (() => null),
    openTarget:
      overrides.openTarget ??
      (async (t, options) => {
        rec.openTargets.push(t);
        rec.openTargetOptions.push(options);
        return { ok: true };
      }),
    runBrainOpen:
      overrides.runBrainOpen ??
      (async (path, brainRoot) => {
        rec.projectOpens.push({ path, projectRoot: brainRoot });
        return 0;
      }),
    runBrowserOpen:
      overrides.runBrowserOpen ??
      (async (plan) => {
        rec.browserOpens.push(plan);
      }),
    log: (m) => rec.logs.push(m),
    error: (m) => rec.errors.push(m),
  };
  return { deps, rec };
}

const brainPlan: SingleFileOpenPlan = {
  mode: 'project',
  projectRoot: '/proj',
  documentPath: 'sub/spec',
  path: storedDocumentPath('sub/spec.md'),
  canonicalFilePath: '/proj/sub/spec.md',
};
const ephemeralPlan: Extract<SingleFileOpenPlan, { mode: 'ephemeral' }> = {
  mode: 'ephemeral',
  canonicalFilePath: '/Users/me/notes/todo.md',
  contentDir: '/Users/me/notes',
  singleDocRelPath: 'todo.md',
  documentPath: 'todo',
  path: storedDocumentPath('todo.md'),
};

describe('runSingleFileOpen', () => {
  test('brain mode reuses the `open-knowledge open` brain path', async () => {
    const { deps, rec } = makeDeps({ plan: brainPlan });
    const code = await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(code).toBe(0);
    expect(rec.projectOpens).toEqual([{ path: 'sub/spec.md', projectRoot: '/proj' }]);
    expect(rec.browserOpens).toHaveLength(0);
    expect(rec.openTargets).toHaveLength(0);
  });

  test('brain mode asks the brain whether it serves the file before opening it', async () => {
    const { deps, rec } = makeDeps({ plan: brainPlan });
    await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(rec.judged).toEqual([{ brainFolder: '/proj', file: '/proj/sub/spec.md' }]);
  });

  test('brain mode opens nothing for a file the brain always skips, and says why', async () => {
    const { deps, rec } = makeDeps({
      plan: brainPlan,
      judgeBrainFile: async () => ({ kind: 'ignored', by: 'built-in' }),
    });
    const code = await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(code).toBe(1);
    expect(rec.projectOpens).toEqual([]);
    expect(rec.logs).toEqual([]);
    expect(rec.errors).toEqual([
      "The brain in /proj leaves this file out, so OpenKnowledge cannot open it. OpenKnowledge's own rules skip this file or a folder it is in, and no Git ignore rule can bring it back.",
    ]);
  });

  test('brain mode opens nothing for a file a Git ignore rule leaves out, and names the rule', async () => {
    const { deps, rec } = makeDeps({
      plan: brainPlan,
      judgeBrainFile: async () => ({ kind: 'ignored', by: 'git-rule' }),
    });
    const code = await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(code).toBe(1);
    expect(rec.projectOpens).toEqual([]);
    expect(rec.errors).toEqual([
      'The brain in /proj leaves this file out, so OpenKnowledge cannot open it. A Git ignore rule matches this file or a folder it is in.',
    ]);
  });

  test('brain mode still opens the file when whether the brain serves it cannot be decided, and says so', async () => {
    const undecided: BrainFileAdmission = {
      kind: 'undecided',
      cause: new Error('EACCES\n\u001b[31mdenied\u001b[0m'),
    };
    const { deps, rec } = makeDeps({ plan: brainPlan, judgeBrainFile: async () => undecided });
    const code = await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(code).toBe(0);
    expect(rec.projectOpens).toEqual([{ path: 'sub/spec.md', projectRoot: '/proj' }]);
    expect(rec.errors).toEqual([
      'Could not check whether the brain in /proj leaves /proj/sub/spec.md out (EACCES denied), so OpenKnowledge is opening it anyway.',
    ]);
  });

  test('ephemeral mode with a desktop bundle deep-links the file to the app', async () => {
    const { deps, rec } = makeDeps({
      plan: ephemeralPlan,
      detectDesktopApp: () => STABLE_APP,
    });
    const code = await runSingleFileOpen('/Users/me/notes/todo.md', deps);
    expect(code).toBe(0);
    expect(rec.openTargets).toEqual([
      `openknowledge://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`,
    ]);
    expect(rec.openTargetOptions).toEqual([
      { desktopBundlePath: '/Applications/OpenKnowledge.app' },
    ]);
    expect(rec.browserOpens).toHaveLength(0);
  });

  test('ephemeral mode with the bundled Cloud CLI on Windows deep-links into the Cloud app', async () => {
    const execPath =
      'C:\\Users\\me\\AppData\\Local\\Programs\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
    const real = createRealSingleFileOpenDeps(() =>
      detectDesktop({
        platform: 'win32',
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath,
        isTTY: true,
        statSync: () => null,
      }),
    );
    const { deps, rec } = makeDeps({
      plan: ephemeralPlan,
      detectDesktopApp: real.detectDesktopApp,
    });
    const code = await runSingleFileOpen('/Users/me/notes/todo.md', deps);
    expect(code).toBe(0);
    expect(rec.openTargets).toEqual([
      `openknowledge-cloud://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`,
    ]);
    expect(rec.openTargetOptions).toEqual([{ desktopBundlePath: execPath }]);
    expect(rec.browserOpens).toHaveLength(0);
  });

  test('ephemeral mode with the bundled Beta CLI on Linux deep-links into the Beta app', async () => {
    const execPath = '/opt/OpenKnowledge Beta/openknowledge-beta';
    const real = createRealSingleFileOpenDeps(() =>
      detectDesktop({
        platform: 'linux',
        env: { ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0' },
        execPath,
        isTTY: true,
        statSync: () => null,
      }),
    );
    const { deps, rec } = makeDeps({
      plan: ephemeralPlan,
      detectDesktopApp: real.detectDesktopApp,
    });
    const code = await runSingleFileOpen('/Users/me/notes/todo.md', deps);
    expect(code).toBe(0);
    expect(rec.openTargets).toEqual([
      `openknowledge-beta://open?file=${encodeURIComponent('/Users/me/notes/todo.md')}`,
    ]);
    expect(rec.openTargetOptions).toEqual([{ desktopBundlePath: execPath }]);
    expect(rec.browserOpens).toHaveLength(0);
  });

  test('ephemeral mode reports a failed hand-off as exit code 1, naming the program that failed', async () => {
    const { deps, rec } = makeDeps({
      plan: ephemeralPlan,
      detectDesktopApp: () => STABLE_APP,
      openTarget: async () => ({
        ok: false,
        reason: 'not-installed',
        launcher: '/opt/OpenKnowledge/openknowledge',
      }),
    });

    const code = await runSingleFileOpen('/Users/me/notes/todo.md', deps);

    expect(code).toBe(1);
    expect(rec.logs).toHaveLength(0);
    expect(rec.errors).toHaveLength(1);
    expect(rec.errors[0]).toBe(
      'Could not open the OpenKnowledge desktop app: /opt/OpenKnowledge/openknowledge is not installed or cannot be executed.',
    );
  });

  test('ephemeral mode with no desktop bundle falls back to the browser session', async () => {
    const { deps, rec } = makeDeps({ plan: ephemeralPlan, detectDesktopApp: () => null });
    await runSingleFileOpen('/Users/me/notes/todo.md', deps);
    expect(rec.browserOpens).toEqual([ephemeralPlan]);
    expect(rec.openTargets).toHaveLength(0);
  });

  test('a missing file renders a clean error + exit code 1 (no throw)', async () => {
    const { deps, rec } = makeDeps({ planThrows: new SingleFileNotFoundError('/x/nope.md') });
    const code = await runSingleFileOpen('/x/nope.md', deps);
    expect(code).toBe(1);
    expect(rec.errors).toHaveLength(1);
    expect(rec.errors[0]).toContain('File not found');
  });

  test('a non-markdown file renders a clean error + exit code 1', async () => {
    const { deps, rec } = makeDeps({ planThrows: new SingleFileNotMarkdownError('/x/notes.txt') });
    const code = await runSingleFileOpen('/x/notes.txt', deps);
    expect(code).toBe(1);
    expect(rec.errors[0]).toContain('markdown');
  });

  test('an unexpected (non-typed) error propagates', async () => {
    const { deps } = makeDeps({ planThrows: new Error('disk on fire') });
    await expect(runSingleFileOpen('/x/notes.md', deps)).rejects.toThrow('disk on fire');
  });
});

describe('runSingleFileOpen with an explicit --brain override', () => {
  test('passes the named root through to the shared preparation step', async () => {
    const { deps, rec } = makeDeps({ plan: brainPlan });
    const code = await runSingleFileOpen('/proj/sub/spec.md', deps, { brainRoot: '/named' });
    expect(code).toBe(0);
    expect(rec.prepareOptions).toEqual([{ projectRoot: '/named' }]);
    expect(rec.projectOpens).toEqual([{ path: 'sub/spec.md', projectRoot: '/proj' }]);
  });

  test('an override that cannot be honored exits non-zero with the reason', async () => {
    const { deps, rec } = makeDeps({
      planThrows: new SingleFileBrainOverrideError('/named', 'no .openknowledge/config.yml there'),
    });
    const code = await runSingleFileOpen('/x/notes.md', deps, { brainRoot: '/named' });
    expect(code).toBe(1);
    expect(rec.errors[0]).toContain('/named');
    expect(rec.errors[0]).toContain('no .openknowledge/config.yml there');
    expect(rec.projectOpens).toEqual([]);
    expect(rec.openTargets).toEqual([]);
  });

  test('no override → prepare is called without a root (ancestor walk decides)', async () => {
    const { deps, rec } = makeDeps({ plan: brainPlan });
    await runSingleFileOpen('/proj/sub/spec.md', deps);
    expect(rec.prepareOptions).toEqual([{ projectRoot: undefined }]);
  });
});

describe.skipIf(process.platform === 'win32')(
  'runSingleFileOpen on a file inside a brain folder on disk',
  () => {
    function scratchBrain() {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-cli-single-file-brain-')));
      onTestFinished(() => {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      });
      writeFileSync(join(root, 'gitconfig'), '');
      vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
      vi.stubEnv('HOME', root);
      vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_COUNT', '0');
      vi.stubEnv('GIT_DIR', undefined);
      vi.stubEnv('GIT_WORK_TREE', undefined);
      vi.stubEnv('GIT_COMMON_DIR', undefined);
      vi.stubEnv('GIT_CONFIG_PARAMETERS', undefined);
      vi.stubEnv('GIT_CONFIG', undefined);
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
      const folder = join(root, 'brain');
      const file = (relative: string, content = '# Title\n'): string => {
        const path = join(folder, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
        return path;
      };
      file('.openknowledge/config.yml', '');
      file('.gitignore', 'drafts/\n');
      return { folder, file };
    }

    function realDeps() {
      const brainOpens: Array<{ path: string; projectRoot: string }> = [];
      const errors: string[] = [];
      const deps: SingleFileOpenDeps = {
        ...createRealSingleFileOpenDeps(),
        detectDesktopApp: () => null,
        runBrainOpen: async (path, brainRoot) => {
          brainOpens.push({ path, projectRoot: brainRoot });
          return 0;
        },
        log: () => {},
        error: (message) => errors.push(message),
      };
      return { deps, projectOpens: brainOpens, errors };
    }

    test('a file the brain serves opens the brain at that file', async () => {
      const brain = scratchBrain();
      const served = brain.file('notes/idea.md');
      const { deps, projectOpens: brainOpens, errors } = realDeps();
      await expect(runSingleFileOpen(served, deps)).resolves.toBe(0);
      expect(brainOpens).toEqual([{ path: 'notes/idea.md', projectRoot: brain.folder }]);
      expect(errors).toEqual([]);
    });

    test.each([
      ['.worktrees/feature/docs/sequence.md', "OpenKnowledge's own rules skip this file"],
      ['node_modules/pkg/readme.md', "OpenKnowledge's own rules skip this file"],
      ['drafts/plan.md', 'A Git ignore rule matches this file'],
    ])('%s is refused with the reason and opens nothing', async (relative, reason) => {
      const brain = scratchBrain();
      const ignored = brain.file(relative);
      const { deps, projectOpens: brainOpens, errors } = realDeps();
      await expect(runSingleFileOpen(ignored, deps)).resolves.toBe(1);
      expect(brainOpens).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`The brain in ${brain.folder} leaves this file out`);
      expect(errors[0]).toContain(reason);
    });
  },
);
