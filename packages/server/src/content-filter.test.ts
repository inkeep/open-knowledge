import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  AmbiguousIgnoreDirectoryError,
  type ContentFilter,
  createContentFilter,
  createContentFilterAsync,
  IgnoreFileReadError,
  IgnorePolicyUnavailableError,
  isLocalOnlyViewPath,
  isNeverSyncedInboundFolder,
  isNeverSyncedInboundPath,
  isOpenKnowledgeSidecarPath,
  isPathAlwaysWithheld,
  isPathWithheldFromReads,
  NonRegularIgnoreFileError,
  pathHasBuiltinSkipSegment,
  readGitCommonDirAsync,
  VCS_AND_DEPENDENCY_DIRS,
} from './content-filter.ts';
import { gitExecutable } from './git-preflight.ts';
import * as gitignore from './gitignore-matcher.ts';
import { getLogger, installTestLoggers, loggerFactory } from './logger.ts';
import { getMetrics } from './metrics.ts';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

function failNextIgnoreAdd(message: string) {
  const matcher = gitignore.createGitignoreMatcher();
  matcher.add = () => {
    throw new Error(message);
  };
  const factory = vi.spyOn(gitignore, 'createGitignoreMatcher').mockReturnValueOnce(matcher);
  onTestFinished(() => factory.mockRestore());
}

describe('ContentFilter', () => {
  let brainDir: string;
  let xdgDir: string;
  let prevXdg: string | undefined;

  beforeEach(async () => {
    brainDir = await mkdtemp(join(tmpdir(), 'content-filter-test-'));
    xdgDir = await mkdtemp(join(tmpdir(), 'content-filter-xdg-'));
    prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdgDir;
  });

  afterEach(async () => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await rm(brainDir, { recursive: true, force: true });
    await rm(xdgDir, { recursive: true, force: true });
  });

  test.each([
    ['*a*a*a*a*a*a*b', 'aaaaaab/note.md', `${'a'.repeat(96)}.md`],
    ['*a*a*a*a*a*a*c*b', 'aaaaaacb/note.md', `${'a'.repeat(110)}b/note.md`],
    ['a/**/**/**/**/**/**/b', 'a/b/note.md', `a/${'x/'.repeat(38)}note.md`],
    [`${'**/a/'.repeat(10)}**/b`, `${'a/'.repeat(10)}b/note.md`, `${'a/'.repeat(50)}note.md`],
  ])('live ignore rules finish matching %s on a near miss', (pattern, match, miss) => {
    writeFileSync(join(brainDir, '.gitignore'), pattern);
    const filter = createLiveIgnoreFilter();

    expect(filter.isExcluded(match, { regularFile: true })).toBe(true);
    expect(filter.isExcluded(miss, { regularFile: true })).toBe(false);
  });

  test('live ignore rules finish compiling a bracket full of unfinished class names', () => {
    writeFileSync(join(brainDir, '.gitignore'), `[${'[:'.repeat(2_000_000)}x].md`);
    const filter = createLiveIgnoreFilter();

    expect(filter.isExcluded('x.md', { regularFile: true })).toBe(true);
    expect(filter.isExcluded('y.md', { regularFile: true })).toBe(false);
  });

  async function folderFilters() {
    const options = {
      projectDir: brainDir,
      contentDir: brainDir,
      includeGitExcludes: false,
      includeAssets: false,
    };
    return [
      createContentFilter(options),
      await createContentFilterAsync(options),
      createContentFilter({ ...options, liveIgnoreFiles: true }),
    ];
  }

  test('nested patterns keep folder names literal and preserve rule syntax', async () => {
    const folders = ['notes[1]', '!ideas', '#topics'];
    if (process.platform !== 'win32') folders.push('log*', 'a?b', 'a\\b');
    writeFileSync(join(brainDir, '.gitignore'), '*\n!*/\n!*.md\n');
    for (const name of folders) {
      mkdirSync(join(brainDir, name));
      writeFileSync(join(brainDir, name, '.gitignore'), '/draft*.md\n!/draft-ok.md\n');
    }
    for (const scope of await folderFilters()) {
      for (const name of folders) {
        expect.soft(scope.isExcluded(`${name}/draft1.md`), name).toBe(true);
        expect.soft(scope.isExcluded(`${name}/draft-ok.md`), name).toBe(false);
      }
      for (const sibling of ['notes1', 'ideas', 'topics', 'logs', 'a1b'])
        expect.soft(scope.isExcluded(`${sibling}/draft1.md`), sibling).toBe(false);
    }
  });

  test('a space before ! is part of the filename in a reopened folder', async () => {
    mkdirSync(join(brainDir, 'notes'));
    writeFileSync(join(brainDir, '.gitignore'), 'notes\n!notes/\nnotes/draft.md\n');
    writeFileSync(join(brainDir, 'notes/.gitignore'), ' !draft.md  \r\n #notes.md\n');
    for (const scope of await folderFilters()) {
      expect.soft(scope.isExcluded('notes/draft.md')).toBe(true);
      expect.soft(scope.isExcluded('notes/ !draft.md')).toBe(true);
      expect.soft(scope.isExcluded('notes/ #notes.md')).toBe(true);
      expect.soft(scope.isExcluded('notes/!draft.md')).toBe(false);
    }
  });

  test('nested rules only apply to case variants that name the same directory', async () => {
    mkdirSync(join(brainDir, 'Notes[1]'));
    writeFileSync(join(brainDir, 'Notes[1]/.gitignore'), '/draft.md\n');
    const other = join(brainDir, 'notes[1]');
    const sameDirectory = existsSync(other);
    if (!sameDirectory) mkdirSync(other);
    for (const filter of await folderFilters()) {
      expect.soft(filter.isExcluded('Notes[1]/Draft.md')).toBe(true);
      expect.soft(filter.isExcluded('notes[1]/draft.md')).toBe(sameDirectory);
    }
  });

  test('a final carriage return terminates the rule even without a newline', async () => {
    mkdirSync(join(brainDir, 'notes'));
    writeFileSync(join(brainDir, '.gitignore'), 'drafts/\r');
    writeFileSync(join(brainDir, 'notes/.gitignore'), 'with\\  \r\nnested/\r');
    for (const scope of await folderFilters()) {
      expect.soft(scope.isExcluded('drafts/plan.md')).toBe(true);
      expect.soft(scope.isExcluded('notes/nested/plan.md')).toBe(true);
      expect.soft(scope.isPathIgnored('notes/with ')).toBe(true);
      expect.soft(scope.isPathIgnored('notes/with')).toBe(false);
    }
  });

  test('eager filters retain their previous rules if the next policy cannot be read', async () => {
    mkdirSync(join(brainDir, 'notes'));
    const file = join(brainDir, 'notes/.gitignore');
    writeFileSync(file, 'draft.md\n');
    const options = { projectDir: brainDir, contentDir: brainDir, includeGitExcludes: false };
    const filters = [createContentFilter(options), await createContentFilterAsync(options)];
    unlinkSync(file);
    mkdirSync(file);
    for (const filter of filters) {
      expect.soft((await filter.rebuildIgnorePatterns()).ok).toBe(false);
      expect.soft(filter.isExcluded('notes/draft.md')).toBe(true);
    }
    rmSync(file, { recursive: true });
    for (const filter of filters) {
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isExcluded('notes/draft.md')).toBe(false);
    }
  });

  test.skipIf(process.platform === 'win32')(
    'eager filters refuse a nested FIFO without waiting for a writer',
    () => {
      mkdirSync(join(brainDir, 'notes'));
      writeFileSync(join(brainDir, '.gitignore'), 'notes\n!notes/\n');
      execFileSync('mkfifo', [join(brainDir, 'notes/.gitignore')], { timeout: 5_000 });
      const driver = `
      import assert from 'node:assert/strict';
      const {createContentFilter, createContentFilterAsync, NonRegularIgnoreFileError} = await import(process.argv[1]);
      const options = { projectDir: process.argv[2], contentDir: process.argv[2], includeGitExcludes: false };
      assert.throws(() => createContentFilter(options), NonRegularIgnoreFileError);
      await assert.rejects(createContentFilterAsync(options), NonRegularIgnoreFileError);
    `;
      expect(() =>
        execFileSync(
          process.execPath,
          [
            '--conditions=@inkeep/source',
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            driver,
            new URL('./content-filter.ts', import.meta.url).href,
            brainDir,
          ],
          { timeout: 15_000, killSignal: 'SIGKILL' },
        ),
      ).not.toThrow();
    },
  );

  function createLiveIgnoreFilter() {
    return createContentFilter({
      projectDir: brainDir,
      contentDir: brainDir,
      liveIgnoreFiles: true,
      skipUnreadableIgnoreFiles: true,
      normalizeIgnorePaths: true,
      includeIgnoreRules: true,
      includeGitExcludes: false,
      includeAssets: false,
      textOnlyDocuments: true,
    });
  }

  test.each([
    ['sync', createContentFilter],
    ['async', createContentFilterAsync],
  ] as const)(
    '%s filtering preserves captured exclusions after a nested marker is removed',
    async (_name, create) => {
      const child = join(brainDir, 'child');
      mkdirSync(join(child, '.openknowledge'), { recursive: true });
      writeFileSync(join(child, '.openknowledge', 'config.yml'), '');
      writeFileSync(join(child, 'note.md'), '# Child\n');
      const filter = await create({
        projectDir: brainDir,
        contentDir: brainDir,
        isContentScopeExcluded: (path) => path === child || path.startsWith(`${child}${sep}`),
      });
      unlinkSync(join(child, '.openknowledge', 'config.yml'));
      await filter.rebuildIgnorePatterns();
      expect(filter.isExcluded('child/note.md')).toBe(true);
      expect(filter.isDirExcluded('child')).toBe(true);
      expect(filter.isExcluded('child/note.md', { bypassFilters: true, showOk: true })).toBe(true);
      expect(filter.isExcluded('own.md')).toBe(false);
    },
  );

  test.each([
    ['sync', createContentFilter],
    ['async', createContentFilterAsync],
  ] as const)(
    '%s canonical ignore matching covers every ignore source and rebuild',
    async (_name, create) => {
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      const rootPatterns = 'prive\u0301/résumé.png\n*.pdf\n!public.pdf\ncache\u0301/privé.png\n';
      writeFileSync(join(brainDir, '.gitignore'), rootPatterns);
      mkdirSync(join(brainDir, 'équipe'));
      writeFileSync(join(brainDir, 'équipe/.gitignore'), 'secre\u0301t.png\n');
      writeFileSync(join(brainDir, '.git/info/exclude'), 'clone\u0301/privé.png\n');
      const globalIgnore = join(xdgDir, 'global-ignore');
      writeFileSync(globalIgnore, 'globale\u0301/privé.png\n');
      execFileSync('git', ['config', '--local', 'core.excludesfile', globalIgnore], {
        cwd: brainDir,
      });

      const opts = { projectDir: brainDir, contentDir: brainDir, normalizeIgnorePaths: true };
      const filter = await create(opts);
      for (const path of [
        'privé/résumé.png',
        'caché/privé.png',
        'équipe/secrét.png',
        'cloné/privé.png',
        'globalé/privé.png',
      ]) {
        expect(filter.isPathIgnored(path), path).toBe(true);
        expect(filter.isPathIgnored(path.normalize('NFD')), path).toBe(true);
      }
      expect(filter.isPathIgnored('public.pdf')).toBe(false);
      expect(filter.isPathIgnored('private.pdf')).toBe(true);
      expect(filter.isPathIgnored('public.png')).toBe(false);
      expect(
        (await create({ projectDir: brainDir, contentDir: brainDir })).isPathIgnored(
          'privé/résumé.png',
        ),
      ).toBe(false);

      writeFileSync(join(brainDir, '.gitignore'), `${rootPatterns}apre\u0300s/résumé.png\n`);
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isPathIgnored('après/résumé.png')).toBe(true);
    },
  );

  test.each([
    ['sync', createContentFilter],
    ['async', createContentFilterAsync],
  ] as const)(
    '%s canonical matching retains exclusions for the requested spelling',
    async (_name, create) => {
      writeFileSync(join(brainDir, '.gitignore'), 'privé.png\n!prive\u0301.png\n');
      const filter = await create({
        projectDir: brainDir,
        contentDir: brainDir,
        normalizeIgnorePaths: true,
      });
      expect(filter.isPathIgnored('privé.png')).toBe(true);
      expect(filter.isPathIgnored('prive\u0301.png')).toBe(false);
    },
  );

  test.each([
    ['sync', createContentFilter],
    ['async', createContentFilterAsync],
  ] as const)(
    '%s canonical matching preserves same-spelling Unicode exceptions in both lanes',
    async (_name, create) => {
      for (const form of ['NFC', 'NFD'] as const) {
        const name = 'résumé'.normalize(form);
        writeFileSync(join(brainDir, '.gitignore'), `*.pdf\n!${name}.pdf\n*.md\n!${name}.md\n`);
        const filter = await create({
          projectDir: brainDir,
          contentDir: brainDir,
          normalizeIgnorePaths: true,
        });
        expect(filter.isPathIgnored(`${name}.pdf`), form).toBe(false);
        expect(filter.isExcluded(`${name}.md`), form).toBe(false);
        expect(filter.isPathIgnored('private.pdf'), form).toBe(true);
        expect(filter.isExcluded('private.md'), form).toBe(true);
      }
    },
  );

  test.each(['normalizing', 'distinct-spellings'] as const)(
    'live canonical policy discovery on %s filesystems retains stored anchoring and ordinary negation',
    (filesystem) => {
      const storedDirectory = 'privé';
      const aliasDirectory = storedDirectory.normalize('NFD');
      mkdirSync(join(brainDir, storedDirectory));
      writeFileSync(join(brainDir, storedDirectory, '.gitignore'), '*.png\n!résumé.png\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        includeAssets: false,
        liveIgnoreFiles: true,
        normalizeIgnorePaths: true,
      });
      const native = realpathSync.native;
      const canonicalRoot = native(brainDir);
      const alias = join(canonicalRoot, aliasDirectory);
      const canonical = join(canonicalRoot, storedDirectory);
      const spy = vi.spyOn(realpathSync, 'native').mockImplementation((path, options) => {
        if (String(path) === alias) {
          if (filesystem === 'distinct-spellings')
            throw Object.assign(new Error('directory alias absent'), { code: 'ENOENT' });
          return canonical;
        }
        return native(path, options);
      });
      try {
        expect(filter.isPathIgnored(`${aliasDirectory}/photo.png`)).toBe(true);
        expect(filter.isPathIgnored(`${aliasDirectory}/${'résumé'.normalize('NFD')}.png`)).toBe(
          false,
        );
        expect(filter.isPathIgnored('public/photo.png')).toBe(false);
        const snapshot = filter.createDiscoverySnapshot();
        expect(snapshot.isPathIgnored(`${aliasDirectory}/${'résumé'.normalize('NFD')}.png`)).toBe(
          false,
        );
        writeFileSync(join(brainDir, storedDirectory, '.gitignore'), '*.png\n');
        expect(filter.isPathIgnored(`${aliasDirectory}/${'résumé'.normalize('NFD')}.png`)).toBe(
          true,
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  test.each(['EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'EIO', 'ELOOP', 'ENOSPC', 'EDQUOT', 'EROFS'])(
    'live canonical directory policy lookup preserves %s instead of trying another spelling',
    (code) => {
      const stored = 'privé';
      const alias = stored.normalize('NFD');
      mkdirSync(join(brainDir, stored));
      writeFileSync(join(brainDir, stored, '.gitignore'), '*.png\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        includeAssets: false,
        liveIgnoreFiles: true,
        normalizeIgnorePaths: true,
      });
      const native = realpathSync.native;
      const path = join(native(brainDir), alias);
      const failure = Object.assign(new Error('directory policy unavailable'), { code });
      const spy = vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
        if (String(name) === path) throw failure;
        return native(name, options);
      });
      try {
        let caught: unknown;
        try {
          filter.isPathIgnored(`${alias}/photo.png`);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(IgnorePolicyUnavailableError);
        expect(caught).toBeInstanceOf(IgnoreFileReadError);
        if (!(caught instanceof IgnorePolicyUnavailableError))
          throw new Error('Expected a typed ignore policy refusal');
        expect(caught.cause).toBe(failure);
      } finally {
        spy.mockRestore();
      }
    },
  );

  test.each(['EACCES', 'EBUSY'])(
    'physical read admission preserves %s through both policy contracts',
    (code) => {
      const policyPath = join(realpathSync.native(brainDir), '.gitignore');
      writeFileSync(policyPath, '*.png\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        includeAssets: false,
        liveIgnoreFiles: true,
      });
      const failure = Object.assign(new Error('SYNTHETIC_PRIVATE_NATIVE_OPEN_MESSAGE'), {
        code,
        path: policyPath,
      });
      const open = fs.openSync;
      const spy = vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
        if (String(path) === policyPath) throw failure;
        return open(path, flags, mode);
      });
      try {
        let caught: unknown;
        try {
          filter.isPhysicalReadExcluded('photo.png', false);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(IgnoreFileReadError);
        expect(caught).toBeInstanceOf(IgnorePolicyUnavailableError);
        if (!(caught instanceof IgnorePolicyUnavailableError))
          throw new Error('Expected typed policy refusal');
        expect(caught.cause).toBe(failure);
        expect(caught).toMatchObject({ code, path: policyPath });
        expect(caught.message).toBe('Ignore policy could not be read');
        expect(caught.message).not.toContain('SYNTHETIC_PRIVATE_NATIVE_OPEN_MESSAGE');
      } finally {
        spy.mockRestore();
      }
    },
  );

  test('physical read admission keeps a nonregular policy refusal without replacing its identity class', () => {
    mkdirSync(join(brainDir, '.gitignore'));
    const filter = createContentFilter({
      projectDir: brainDir,
      contentDir: brainDir,
      includeAssets: false,
      liveIgnoreFiles: true,
    });
    let caught: unknown;
    try {
      filter.isPhysicalReadExcluded('note.md', false);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NonRegularIgnoreFileError);
    expect(caught).toBeInstanceOf(IgnorePolicyUnavailableError);
    expect(caught).toBeInstanceOf(IgnoreFileReadError);
    if (!(caught instanceof NonRegularIgnoreFileError))
      throw new Error('Expected nonregular policy refusal');
    expect(caught.cause).toBeUndefined();
    expect(caught.message).toBe('An ignore file is not a regular file');
  });

  test('live policy lookup preserves unexpected errors without classifying them as filesystem refusal', () => {
    const filter = createContentFilter({
      projectDir: brainDir,
      contentDir: brainDir,
      includeAssets: false,
      liveIgnoreFiles: true,
    });
    const failure = new TypeError('unexpected policy implementation failure');
    const spy = vi.spyOn(realpathSync, 'native').mockImplementation(() => {
      throw failure;
    });
    try {
      let caught: unknown;
      try {
        filter.isPathIgnored('note.md');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
    } finally {
      spy.mockRestore();
    }
  });

  test('live canonical policy lookup keeps an existing requested directory before trying Unicode alternatives', () => {
    const requested = 'privé'.normalize('NFD');
    mkdirSync(join(brainDir, requested));
    writeFileSync(join(brainDir, requested, '.gitignore'), '*.png\n');
    const filter = createContentFilter({
      projectDir: brainDir,
      contentDir: brainDir,
      includeAssets: false,
      liveIgnoreFiles: true,
      normalizeIgnorePaths: true,
    });
    const native = realpathSync.native;
    const canonicalRoot = native(brainDir);
    const alternative = join(canonicalRoot, requested.normalize('NFC'));
    const spy = vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
      if (String(name) === alternative)
        throw new Error('must not substitute another existing spelling');
      return native(name, options);
    });
    try {
      expect(filter.isPathIgnored(`${requested}/photo.png`)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test.each(['EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'EIO', 'ELOOP', 'ENOSPC', 'EDQUOT', 'EROFS'])(
    'Unicode directory recovery preserves a %s parent listing failure as an unavailable policy',
    (code) => {
      const stored = 'privé';
      const requested = stored.normalize('NFD');
      mkdirSync(join(brainDir, stored));
      writeFileSync(join(brainDir, stored, '.gitignore'), '*.png\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        includeAssets: false,
        liveIgnoreFiles: true,
        normalizeIgnorePaths: true,
      });
      expect(filter.isPathIgnored('public.md')).toBe(false);
      const native = realpathSync.native;
      const root = native(brainDir);
      const requestedPath = join(root, requested);
      const missing = Object.assign(new Error('exact directory absent'), { code: 'ENOENT' });
      const failure = Object.assign(new Error('parent policy listing unavailable'), { code });
      const nativeSpy = vi.spyOn(realpathSync, 'native').mockImplementation((path, options) => {
        if (String(path) === requestedPath) throw missing;
        return native(path, options);
      });
      const original = fs.readdirSync;
      const listing = ((...args: Parameters<typeof fs.readdirSync>) => {
        if (String(args[0]) === root) throw failure;
        return original(...args);
      }) as typeof fs.readdirSync;
      const directorySpy = vi.spyOn(fs, 'readdirSync').mockImplementation(listing);
      try {
        let caught: unknown;
        try {
          filter.isPathIgnored(`${requested}/photo.png`);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(IgnorePolicyUnavailableError);
        if (!(caught instanceof IgnorePolicyUnavailableError))
          throw new Error('Expected a typed ignore policy refusal');
        expect(caught.cause).toBe(failure);
      } finally {
        directorySpy.mockRestore();
        nativeSpy.mockRestore();
      }
    },
  );

  test('ambiguous canonical directory alternatives are a typed policy refusal', () => {
    const stored = 'résumé';
    const requested = `ré${'sumé'.normalize('NFD')}`;
    mkdirSync(join(brainDir, stored));
    const filter = createContentFilter({
      projectDir: brainDir,
      contentDir: brainDir,
      includeAssets: false,
      liveIgnoreFiles: true,
      normalizeIgnorePaths: true,
    });
    const native = realpathSync.native;
    const root = native(brainDir);
    const requestedPath = join(root, requested);
    const missing = Object.assign(new Error('exact directory absent'), { code: 'ENOENT' });
    const nativeSpy = vi.spyOn(realpathSync, 'native').mockImplementation((name, options) => {
      if (String(name) === requestedPath) throw missing;
      return native(name, options);
    });
    const original = fs.readdirSync;
    const listing = ((...args: Parameters<typeof fs.readdirSync>) =>
      String(args[0]) === root
        ? [stored, stored.normalize('NFD')]
        : original(...args)) as typeof fs.readdirSync;
    const directorySpy = vi.spyOn(fs, 'readdirSync').mockImplementation(listing);
    try {
      expect(() => filter.isPathIgnored(`${requested}/photo.png`)).toThrow(
        AmbiguousIgnoreDirectoryError,
      );
    } finally {
      directorySpy.mockRestore();
      nativeSpy.mockRestore();
    }
  });

  describe('sync-popover open-target admission', () => {
    const openable = (filter: ContentFilter, relPath: string): boolean =>
      !filter.isExcluded(relPath, { bypassFilters: true, showOk: true });

    test('admits the config and dotfiles the sidebar shows', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'ignored-note.md\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(openable(filter, 'opencode.json')).toBe(true);
      expect(openable(filter, '.gitignore')).toBe(true);
      expect(openable(filter, '.openknowledge/config.yml')).toBe(true);
      expect(openable(filter, '.claude/skills/reviewer/SKILL.md')).toBe(false);
      expect(openable(filter, 'ignored-note.md')).toBe(true);
    });

    test('refuses the floors — secrets first', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(openable(filter, '.env')).toBe(false);
      expect(openable(filter, '.env.local')).toBe(false);
      expect(openable(filter, 'deploy/prod.pem')).toBe(false);
      expect(openable(filter, '.ssh/id_rsa')).toBe(false);
      expect(openable(filter, '.aws/credentials')).toBe(false);
      expect(openable(filter, '.openknowledge/local/server.lock')).toBe(false);
      expect(openable(filter, '.git/config')).toBe(false);
      expect(openable(filter, 'node_modules/pkg/index.js')).toBe(false);
    });
  });

  describe('gitignore filtering', () => {
    test('the portable profile omits Git excludes but retains content ignore patterns', async () => {
      execFileSync('git', ['init', '-q', brainDir]);
      writeFileSync(join(brainDir, '.git/info/exclude'), 'git-excluded.md\n');
      writeFileSync(join(brainDir, '.gitignore'), 'ignored.md\n');
      const regular = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(regular.isExcluded('git-excluded.md')).toBe(true);
      for (const filter of [
        createContentFilter({
          projectDir: brainDir,
          contentDir: brainDir,
          includeGitExcludes: false,
        }),
        await createContentFilterAsync({
          projectDir: brainDir,
          contentDir: brainDir,
          includeGitExcludes: false,
        }),
      ]) {
        expect(filter.isExcluded('git-excluded.md')).toBe(false);
        expect(filter.isExcluded('ignored.md')).toBe(true);
      }
    });
    test('excludes files matching .gitignore patterns', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\ntmp/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('dist/output.md')).toBe(true);
      expect(filter.isExcluded('tmp/scratch.md')).toBe(true);
      expect(filter.isExcluded('docs/readme.md')).toBe(false);
    });

    test('excludes .git directory even without .gitignore', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('.git/objects/readme.md')).toBe(true);
    });

    test('respects gitignore negation patterns', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'logs/*\n!logs/important.md\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('logs/debug.md')).toBe(true);
      expect(filter.isExcluded('logs/important.md')).toBe(false);
    });

    test('handles wildcard patterns in .gitignore', () => {
      writeFileSync(join(brainDir, '.gitignore'), '*.log\nbuild-*\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('error.log')).toBe(true);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });

    test('blank and comment lines in .gitignore are skipped', () => {
      writeFileSync(join(brainDir, '.gitignore'), '   \n# valid comment\nvalid.md\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('valid.md')).toBe(true);
      expect(filter.isExcluded('other.md')).toBe(false);
    });
  });

  describe('removed ignore files', () => {
    const REMOVED_IGNORE_FILES = ['.openknowledgeignore', '.okignore'] as const;

    test.each([
      ['sync', createContentFilter],
      ['async', createContentFilterAsync],
      [
        'live',
        (opts: { projectDir: string; contentDir: string }) =>
          createContentFilter({ ...opts, liveIgnoreFiles: true, includeAssets: false }),
      ],
    ] as const)(
      '%s filtering admits paths a leftover .openknowledgeignore or .okignore lists',
      async (_name, create) => {
        mkdirSync(join(brainDir, 'secret-notes'), { recursive: true });
        writeFileSync(join(brainDir, 'secret-notes', 'a.md'), '# A\n');
        mkdirSync(join(brainDir, 'docs'), { recursive: true });
        writeFileSync(join(brainDir, 'docs', 'private.md'), '# Private\n');
        for (const name of REMOVED_IGNORE_FILES) {
          writeFileSync(join(brainDir, name), 'secret-notes/\n');
          writeFileSync(join(brainDir, 'docs', name), 'private.md\n');
        }

        const filter = await create({ projectDir: brainDir, contentDir: brainDir });

        expect(filter.isExcluded('secret-notes/a.md')).toBe(false);
        expect(filter.isDirExcluded('secret-notes')).toBe(false);
        expect(filter.isPathIgnored('secret-notes/a.md')).toBe(false);
        expect(filter.isExcluded('docs/private.md')).toBe(false);
        expect(filter.isExcluded('secret-notes/a.md', { bypassFilters: true })).toBe(false);
        expect(filter.isExcluded('docs/private.md', { bypassFilters: true })).toBe(false);
        expect(filter.getWatcherIgnoreGlobs().some((glob) => glob.includes('secret-notes'))).toBe(
          false,
        );
      },
    );
  });

  describe('nested ignore depth semantics', () => {
    test('non-anchored nested pattern matches at any depth below its directory', () => {
      mkdirSync(join(brainDir, 'agents', 'agents-api', '.blob-storage'), { recursive: true });
      writeFileSync(join(brainDir, 'agents', '.gitignore'), '.blob-storage/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('agents/agents-api/.blob-storage/doc.md')).toBe(true);
      expect(filter.isDirExcluded('agents/agents-api/.blob-storage')).toBe(true);
      expect(filter.isDirExcluded('agents/.blob-storage')).toBe(true);
      expect(filter.isDirExcluded('other/.blob-storage')).toBe(false);
    });

    test('async factory: non-anchored nested pattern matches at any depth', async () => {
      mkdirSync(join(brainDir, 'agents', 'agents-api', '.blob-storage'), { recursive: true });
      writeFileSync(join(brainDir, 'agents', '.gitignore'), '.blob-storage/\n');

      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('agents/agents-api/.blob-storage/doc.md')).toBe(true);
      expect(filter.isDirExcluded('agents/agents-api/.blob-storage')).toBe(true);
    });

    test('anchored nested pattern stays scoped to its own level (no over-match)', () => {
      mkdirSync(join(brainDir, 'pkg', 'src', 'generated'), { recursive: true });
      writeFileSync(join(brainDir, 'pkg', '.gitignore'), 'src/generated/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('pkg/src/generated/api.md')).toBe(true);
      expect(filter.isExcluded('pkg/nested/src/generated/api.md')).toBe(false);
    });

    test('non-anchored nested negation un-ignores at any depth', () => {
      mkdirSync(join(brainDir, 'logs', 'sub'), { recursive: true });
      writeFileSync(join(brainDir, 'logs', '.gitignore'), '*.md\n!keep.md\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('logs/debug.md')).toBe(true);
      expect(filter.isExcluded('logs/sub/keep.md')).toBe(false);
    });
  });

  describe('non-git graceful degradation', () => {
    test('works with no ignore files', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('readme.md')).toBe(false);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });
  });

  describe('git-extras ignore sources', () => {
    beforeEach(() => {
      for (const name of Object.keys(process.env)) {
        if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
      }
      const globalConfig = join(xdgDir, 'global-gitconfig');
      writeFileSync(globalConfig, '');
      vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function initGitRepo(dir: string): void {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      configureTestGitRepository(dir);
    }

    test('excludes paths matched by .git/info/exclude (per-clone, untracked)', () => {
      initGitRepo(brainDir);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.scratch/worktrees/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('.scratch/worktrees')).toBe(true);
      expect(filter.isExcluded('.scratch/worktrees/feature-x/note.md')).toBe(true);
      expect(filter.isExcluded('.scratch/skills/foo.md')).toBe(false);
    });

    test('unions .git/info/exclude with brain .gitignore', () => {
      initGitRepo(brainDir);
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.scratch/worktrees/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('drafts/wip.md')).toBe(true);
      expect(filter.isExcluded('.scratch/worktrees/fx/n.md')).toBe(true);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });

    test('prefers nested and root .gitignore over info/exclude, then global excludes', async () => {
      initGitRepo(brainDir);
      const globalIgnore = join(xdgDir, 'global-ignore');
      execFileSync('git', ['config', '--local', 'core.excludesfile', globalIgnore], {
        cwd: brainDir,
      });
      writeFileSync(
        globalIgnore,
        '!clone-hide.md\nclone-keep.md\n!nested-hide.md\nnested-keep.md\n',
      );
      writeFileSync(
        join(brainDir, '.git', 'info', 'exclude'),
        'clone-hide.md\n!clone-keep.md\n!root-hide.md\nroot-keep.md\n',
      );
      writeFileSync(join(brainDir, '.gitignore'), 'root-hide.md\n!root-keep.md\n');
      mkdirSync(join(brainDir, 'notes'));
      writeFileSync(join(brainDir, 'notes', '.gitignore'), 'nested-hide.md\n!nested-keep.md\n');

      const opts = { projectDir: brainDir, contentDir: brainDir };
      for (const filter of [
        createContentFilter(opts),
        await createContentFilterAsync(opts),
        createContentFilter({ ...opts, liveIgnoreFiles: true, includeAssets: false }),
      ]) {
        expect(filter.isExcluded('root-hide.md')).toBe(true);
        expect(filter.isExcluded('root-keep.md')).toBe(false);
        expect(filter.isExcluded('clone-hide.md')).toBe(true);
        expect(filter.isExcluded('clone-keep.md')).toBe(false);
        expect(filter.isExcluded('notes/nested-hide.md')).toBe(true);
        expect(filter.isExcluded('notes/nested-keep.md')).toBe(false);
        expect(filter.isExcluded('control.md')).toBe(false);
      }
    });

    test('prefers a content folder .gitignore over info/exclude', async () => {
      initGitRepo(brainDir);
      const contentDir = join(brainDir, 'docs');
      mkdirSync(contentDir);
      writeFileSync(
        join(brainDir, '.git', 'info', 'exclude'),
        'docs/guide.md\n!docs/draft.md\ndocs/clone-only.md\n',
      );
      writeFileSync(join(contentDir, '.gitignore'), '!/guide.md\ndraft.md\n');

      const opts = { projectDir: brainDir, contentDir };
      for (const filter of [
        createContentFilter(opts),
        await createContentFilterAsync(opts),
        createContentFilter({ ...opts, liveIgnoreFiles: true, includeAssets: false }),
      ]) {
        expect(filter.isExcluded('clone-only.md')).toBe(true);
        expect(filter.isExcluded('guide.md')).toBe(false);
        expect(filter.isExcluded('draft.md')).toBe(true);
        expect(filter.isExcluded('control.md')).toBe(false);
      }
    });

    test('honors core.excludesfile path via git config', async () => {
      initGitRepo(brainDir);
      const globalIgnore = await mkdtemp(join(tmpdir(), 'cf-global-'));
      try {
        const ignorePath = join(globalIgnore, 'my-global-ignore');
        writeFileSync(ignorePath, '.scratch/\n');
        execFileSync('git', ['config', '--local', 'core.excludesfile', ignorePath], {
          cwd: brainDir,
        });

        const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

        expect(filter.isExcluded('.scratch/temp.md')).toBe(true);
        expect(filter.isExcluded('docs/guide.md')).toBe(false);
      } finally {
        await rm(globalIgnore, { recursive: true, force: true });
      }
    });

    test('falls back to $XDG_CONFIG_HOME/git/ignore when core.excludesfile unset', async () => {
      initGitRepo(brainDir);
      const xdgRoot = await mkdtemp(join(tmpdir(), 'cf-xdg-'));
      try {
        mkdirSync(join(xdgRoot, 'git'), { recursive: true });
        writeFileSync(join(xdgRoot, 'git', 'ignore'), '.xdg-scratch/\n');
        const prev = process.env.XDG_CONFIG_HOME;
        process.env.XDG_CONFIG_HOME = xdgRoot;
        try {
          const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
          expect(filter.isExcluded('.xdg-scratch/temp.md')).toBe(true);
        } finally {
          if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
          else process.env.XDG_CONFIG_HOME = prev;
        }
      } finally {
        await rm(xdgRoot, { recursive: true, force: true });
      }
    });

    test('graceful no-op on non-git dirs (no git common dir, no failure)', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('drafts/wip.md')).toBe(true);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });

    test('non-git dirs DO NOT consult global excludesfile (no git → no host-wide leak)', async () => {
      const xdgRoot = await mkdtemp(join(tmpdir(), 'cf-xdg-nongit-'));
      try {
        mkdirSync(join(xdgRoot, 'git'), { recursive: true });
        writeFileSync(join(xdgRoot, 'git', 'ignore'), '.host-wide-rule/\n');
        process.env.XDG_CONFIG_HOME = xdgRoot;

        const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

        expect(filter.isExcluded('.host-wide-rule/note.md')).toBe(false);
      } finally {
        await rm(xdgRoot, { recursive: true, force: true });
      }
    });

    describe('a folder that a working Git finds no repository in', () => {
      let root = '';

      beforeEach(async () => {
        root = realpathSync(await mkdtemp(join(tmpdir(), 'cf-git-no-repo-')));
        vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
        mkdirSync(join(xdgDir, 'git'), { recursive: true });
        writeFileSync(join(xdgDir, 'git', 'ignore'), 'global.md\n');
      });

      afterEach(async () => {
        await rm(root, { recursive: true, force: true });
      });

      function partialGitDir(): string {
        const dir = join(root, 'partial');
        mkdirSync(join(dir, '.git', 'info'), { recursive: true });
        writeFileSync(join(dir, '.git', 'info', 'exclude'), 'secret.md\n');
        return dir;
      }

      function subfolderBelowCeiling(): string {
        const repo = join(root, 'repo');
        mkdirSync(repo);
        execFileSync(gitExecutable(), ['init', '-q'], { cwd: repo });
        configureTestGitRepository(repo);
        writeFileSync(join(repo, '.git', 'info', 'exclude'), 'secret.md\n');
        const dir = join(repo, 'sub');
        mkdirSync(dir);
        vi.stubEnv('GIT_CEILING_DIRECTORIES', repo);
        return dir;
      }

      test.each([
        ['a .git folder that holds only info/exclude', partialGitDir],
        ['a subfolder whose repository GIT_CEILING_DIRECTORIES excludes', subfolderBelowCeiling],
      ])('%s loads no Git exclude file', async (_case, arrange) => {
        const dir = arrange();
        const gitAnswer = spawnSync(gitExecutable(), ['rev-parse', '--git-common-dir'], {
          cwd: dir,
          encoding: 'utf-8',
        });
        expect(gitAnswer.error).toBeUndefined();
        expect(gitAnswer.status).not.toBe(0);

        const candidates = ['doc.md', 'global.md', 'secret.md'];
        const filter = createContentFilter({ projectDir: dir, contentDir: dir });
        const asyncFilter = await createContentFilterAsync({ projectDir: dir, contentDir: dir });
        expect({
          commonDir: await readGitCommonDirAsync(dir),
          excluded: candidates.filter((path) => filter.isExcluded(path)),
          excludedAsync: candidates.filter((path) => asyncFilter.isExcluded(path)),
        }).toEqual({ commonDir: null, excluded: [], excludedAsync: [] });
      });
    });

    test('rebuildIgnorePatterns picks up new .git/info/exclude entries', async () => {
      initGitRepo(brainDir);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('.scratch/worktrees/fx/n.md')).toBe(false);

      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.scratch/worktrees/\n');
      const result = await filter.rebuildIgnorePatterns();
      expect(result.ok).toBe(true);
      expect(filter.isExcluded('.scratch/worktrees/fx/n.md')).toBe(true);
    });
  });

  describe('nested .gitignore support', () => {
    test('loads nested .gitignore files', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\n');
      mkdirSync(join(brainDir, 'subdir'));
      writeFileSync(join(brainDir, 'subdir', '.gitignore'), 'build/\n');
      mkdirSync(join(brainDir, 'subdir', 'build'), { recursive: true });

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('subdir/build/output.md')).toBe(true);
      expect(filter.isExcluded('subdir/readme.md')).toBe(false);
    });

    test('skips already-excluded dirs during nested scan (avoids node_modules)', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\n');
      mkdirSync(join(brainDir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(brainDir, 'node_modules', 'pkg', '.gitignore'), 'test/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('node_modules/pkg/readme.md')).toBe(true);
    });
  });

  describe('getWatcherIgnoreGlobs', () => {
    test('retains ordinary user watcher bounds while stripping managed-content blockers', () => {
      writeFileSync(
        join(brainDir, '.gitignore'),
        'dist/\ntmp/\n# comment\n!keep\ndrafts/\n!important.md\n',
      );

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      const globs = filter.getWatcherIgnoreGlobs();
      expect(globs).toContain('dist/');
      expect(globs).toContain('tmp/');
      expect(globs).toContain('drafts/');
      expect(globs).not.toContain('!keep');
      expect(globs).not.toContain('!important.md');
      expect(globs).not.toContain('# comment');
    });

    test('retains ordinary user watcher bounds in the async factory', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'target/\nsecrets/\n');

      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.getWatcherIgnoreGlobs()).toEqual(
        expect.arrayContaining(['target/', 'secrets/']),
      );
    });

    test('injects structural watcher bounds when no ignore files exist', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const globs = filter.getWatcherIgnoreGlobs();
      for (const structural of [
        '.git',
        '**/.git/**',
        'node_modules',
        '**/node_modules/**',
        '.openknowledge/local',
        '**/.openknowledge/local/**',
        '.openknowledge/worktrees',
        '**/.openknowledge/worktrees/**',
      ]) {
        expect(globs).toContain(structural);
      }
      expect(globs.some((glob) => glob === '.openknowledge' || glob === '.openknowledge/**')).toBe(
        false,
      );
      expect(globs.some((glob) => glob.startsWith('.claude'))).toBe(false);
    });

    test('drops blanket .openknowledge globs so the OS watcher can reach .openknowledge/skills (skills-as-content)', () => {
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.openknowledge/\n');
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\n.openknowledge\nnode_modules/\n');

      const globs = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
      }).getWatcherIgnoreGlobs();

      expect(globs).not.toContain('.openknowledge');
      expect(globs).not.toContain('.openknowledge/');
      expect(globs).toContain('dist/');
      expect(globs).toContain('node_modules/');
    });

    function assertCarveChildrenExcludeStripped(filter: ContentFilter) {
      const globs = filter.getWatcherIgnoreGlobs();
      expect(globs).not.toContain('**/.openknowledge/*');
      expect(globs).not.toContain('!**/.openknowledge/skills/');
      expect(globs).toContain('dist/');
    }

    test('drops the children-exclude the skills-sharing carve writes (sync)', () => {
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      writeFileSync(
        join(brainDir, '.git', 'info', 'exclude'),
        '**/.openknowledge/*\n!**/.openknowledge/skills/\n',
      );
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertCarveChildrenExcludeStripped(filter);
    });
    test('drops the children-exclude the skills-sharing carve writes (async)', async () => {
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      writeFileSync(
        join(brainDir, '.git', 'info', 'exclude'),
        '**/.openknowledge/*\n!**/.openknowledge/skills/\n',
      );
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\n');
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertCarveChildrenExcludeStripped(filter);
    });

    function assertInPlaceSkillWatcherAdmission(filter: ContentFilter) {
      expect(filter.isExcluded('.claude/skills/demo/SKILL.md')).toBe(false);
      const globs = filter.getWatcherIgnoreGlobs();
      expect(globs).not.toContain('.claude/*');
      for (const editorRoot of ['.claude', '.cursor', '.codex', '.agents', '.opencode', '.pi']) {
        expect(globs.some((glob) => glob === editorRoot || glob.startsWith(`${editorRoot}/`))).toBe(
          false,
        );
      }
    }

    test('strips an editor-host blocker for an admitted in-place skill (sync)', () => {
      mkdirSync(join(brainDir, '.claude', 'skills', 'demo'), { recursive: true });
      writeFileSync(join(brainDir, '.claude', 'skills', 'demo', 'SKILL.md'), '# Demo\n');
      writeFileSync(join(brainDir, '.gitignore'), '.claude/*\n!.claude/skills/\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        inPlaceSkillDirs: new Set(['.claude/skills/demo']),
      });
      assertInPlaceSkillWatcherAdmission(filter);
    });

    test('strips an editor-host blocker for an admitted in-place skill (async)', async () => {
      mkdirSync(join(brainDir, '.claude', 'skills', 'demo'), { recursive: true });
      writeFileSync(join(brainDir, '.claude', 'skills', 'demo', 'SKILL.md'), '# Demo\n');
      writeFileSync(join(brainDir, '.gitignore'), '.claude/*\n!.claude/skills/\n');
      const filter = await createContentFilterAsync({
        projectDir: brainDir,
        contentDir: brainDir,
        inPlaceSkillDirs: new Set(['.claude/skills/demo']),
      });
      assertInPlaceSkillWatcherAdmission(filter);
    });

    function assertShareableOkLeavesUnblocked(filter: ContentFilter) {
      const globs = filter.getWatcherIgnoreGlobs();
      for (const blocker of [
        'docs/.openknowledge/templates/',
        'packages/app/.openknowledge/templates/',
        '.*',
        '.openknowledge/**/*',
        '**/.openknowledge/**/*',
        '.openknowledge/templates/',
        '.openknowledge/local/../templates',
        'node_modules/../docs',
      ]) {
        expect(globs, blocker).not.toContain(blocker);
      }
      expect(globs.filter((glob) => glob === '.openknowledge/local')).toHaveLength(1);
      expect(globs.filter((glob) => glob === '.openknowledge/local/**')).toHaveLength(1);
      expect(globs).toContain('**/.openknowledge/local/**');
      expect(globs).toContain('.openknowledge/worktrees/**');
      expect(globs).toContain('**/.openknowledge/worktrees/**');
      expect(globs).toContain('dist/');
      expect(globs).toContain('node_modules/**');
    }

    test('watcher globs never block the shareable .openknowledge leaves; .openknowledge/local stays pruned (sync)', () => {
      writeFileSync(
        join(brainDir, '.gitignore'),
        'dist/\nnode_modules/**\ndocs/.openknowledge/templates/\npackages/app/.openknowledge/templates/\n.*\n.openknowledge\n.openknowledge/**\n.openknowledge/**/*\n**/.openknowledge\n**/.openknowledge/**\n**/.openknowledge/**/*\n.openknowledge/*\n**/.openknowledge/*\n.openknowledge/templates/\n.openknowledge/local\n.openknowledge/local/**\n.openknowledge/local/../templates\nnode_modules/../docs\n',
      );
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.openknowledge/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertShareableOkLeavesUnblocked(filter);
    });
    test('watcher globs never block the shareable .openknowledge leaves; .openknowledge/local stays pruned (async)', async () => {
      writeFileSync(
        join(brainDir, '.gitignore'),
        'dist/\nnode_modules/**\ndocs/.openknowledge/templates/\npackages/app/.openknowledge/templates/\n.*\n.openknowledge\n.openknowledge/**\n.openknowledge/**/*\n**/.openknowledge\n**/.openknowledge/**\n**/.openknowledge/**/*\n.openknowledge/*\n**/.openknowledge/*\n.openknowledge/templates/\n.openknowledge/local\n.openknowledge/local/**\n.openknowledge/local/../templates\nnode_modules/../docs\n',
      );
      execFileSync('git', ['init', '-q'], { cwd: brainDir });
      configureTestGitRepository(brainDir);
      writeFileSync(join(brainDir, '.git', 'info', 'exclude'), '.openknowledge/\n');
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertShareableOkLeavesUnblocked(filter);
    });
  });

  describe('dot-dir scope symmetry', () => {
    test('admits user-tracked markdown in non-built-in dot dirs and rejects built-in/internal dirs', () => {
      mkdirSync(join(brainDir, '.cursor', 'skills', 'open-knowledge'), { recursive: true });
      writeFileSync(join(brainDir, '.cursor', 'skills', 'open-knowledge', 'SKILL.md'), '# Skill\n');
      writeFileSync(join(brainDir, '.cursor', 'skills', 'open-knowledge', 'diagram.png'), 'png');
      mkdirSync(join(brainDir, '.claude', 'skills'), { recursive: true });
      writeFileSync(join(brainDir, '.claude', 'skills', 'foo.md'), '# Claude\n');
      mkdirSync(join(brainDir, '.agents', 'skills'), { recursive: true });
      writeFileSync(join(brainDir, '.agents', 'skills', 'foo.md'), '# Agents\n');
      mkdirSync(join(brainDir, '.codex', 'skills'), { recursive: true });
      writeFileSync(join(brainDir, '.codex', 'skills', 'foo.md'), '# Codex\n');
      mkdirSync(join(brainDir, '.github'), { recursive: true });
      writeFileSync(join(brainDir, '.github', 'PULL_REQUEST_TEMPLATE.md'), '# PR\n');
      mkdirSync(join(brainDir, '.vscode'), { recursive: true });
      writeFileSync(join(brainDir, '.vscode', 'notes.md'), '# Notes\n');
      mkdirSync(join(brainDir, 'packages', '.cursor', 'skills'), { recursive: true });
      writeFileSync(join(brainDir, 'packages', '.cursor', 'skills', 'SKILL.md'), '# Nested\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('.cursor/skills/SKILL.md')).toBe(true);
      expect(filter.isExcluded('.claude/skills/foo.md')).toBe(true);
      expect(filter.isExcluded('.agents/skills/foo.md')).toBe(true);
      expect(filter.isExcluded('.codex/skills/foo.md')).toBe(true);
      expect(filter.isExcluded('.opencode/skills/foo.md')).toBe(true);
      expect(filter.isExcluded('packages/.cursor/skills/SKILL.md')).toBe(true);
      expect(filter.isExcluded('.cursor/skills/open-knowledge/diagram.png')).toBe(true);

      expect(filter.isExcluded('.github/PULL_REQUEST_TEMPLATE.md')).toBe(false);
      expect(filter.isExcluded('.vscode/notes.md')).toBe(false);

      expect(filter.isExcluded('.git/config')).toBe(true);
      expect(filter.isExcluded('.openknowledge/config.yml')).toBe(true);
      expect(filter.isExcluded('node_modules/foo/README.md')).toBe(true);
      expect(filter.isExcluded('.next/build.md')).toBe(true);
      expect(filter.isExcluded('apps/web/.next/foo.md')).toBe(true);

      expect(filter.isExcluded('.cursor/mcp.json')).toBe(true);
      expect(filter.isExcluded('.github/workflows/ci.yml')).toBe(true);
      expect(filter.isExcluded('.cursor/rules/some-rule.mdc')).toBe(true);
      expect(filter.isExcluded('.claude/settings.local.json')).toBe(true);

      expect(filter.isDirExcluded('.cursor')).toBe(true);
      expect(filter.isDirExcluded('.git')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge')).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/local')).toBe(true);
    });
  });

  describe('in-place skill admission (allow-list)', () => {
    test('a gitignored bundle is NOT admitted, even on the allow-list', () => {
      writeFileSync(join(brainDir, '.gitignore'), '.claude/skills/open-knowledge/\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        inPlaceSkillDirs: new Set([
          '.claude/skills/open-knowledge',
          '.agents/skills/open-knowledge',
        ]),
      });

      expect(filter.isExcluded('.claude/skills/open-knowledge/SKILL.md')).toBe(true);
      expect(filter.isPathIgnored('.claude/skills/open-knowledge/SKILL.md')).toBe(true);
      expect(filter.isExcluded('.agents/skills/open-knowledge/SKILL.md')).toBe(false);
      expect(filter.isPathIgnored('.agents/skills/open-knowledge/SKILL.md')).toBe(false);
    });

    test('withholds a VCS, dependency or OS-artifact descendant of an in-place skill root', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        inPlaceSkillDirs: new Set(['.claude/skills/demo']),
      });

      for (const path of [
        '.claude/skills/demo/.git/config',
        '.claude/skills/demo/node_modules/p/index.js',
        '.claude/skills/demo/.DS_Store',
        '.claude/skills/demo/.git/logo.png',
      ]) {
        expect(`${path}=${filter.isPathIgnored(path)}`).toBe(`${path}=true`);
      }
      for (const path of ['.claude/skills/demo/SKILL.md', '.claude/skills/demo/diagram.png']) {
        expect(`${path}=${filter.isPathIgnored(path)}`).toBe(`${path}=false`);
      }
      expect(filter.isExcluded('.claude/skills/demo/.git/logo.png')).toBe(true);
      expect(filter.isExcluded('.claude/skills/demo/diagram.png')).toBe(false);
    });

    test('admits ONLY the registry canonical bundle dirs out of the editor host dirs', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        inPlaceSkillDirs: new Set(['.claude/skills/foo', '.codex/skills/bar']),
      });

      expect(filter.isExcluded('.claude/skills/foo/SKILL.md')).toBe(false);
      expect(filter.isExcluded('.claude/skills/foo/references/patterns.md')).toBe(false);
      expect(filter.isExcluded('.claude/skills/foo/diagram.png')).toBe(false);
      expect(filter.isExcluded('.codex/skills/bar/SKILL.md')).toBe(false);
      expect(filter.isDirExcluded('.claude')).toBe(false);
      expect(filter.isDirExcluded('.claude/skills')).toBe(false);
      expect(filter.isDirExcluded('.claude/skills/foo')).toBe(false);
      expect(filter.isPathIgnored('.claude/skills/foo/diagram.png')).toBe(false);

      expect(filter.isExcluded('.claude/skills/other/SKILL.md')).toBe(true);
      expect(filter.isDirExcluded('.claude/skills/other')).toBe(true);
      expect(filter.isExcluded('.claude/plugins/p/manifest.md')).toBe(true);
      expect(filter.isDirExcluded('.claude/plugins')).toBe(true);
      expect(filter.isExcluded('.claude/settings.local.json')).toBe(true);
      expect(filter.isExcluded('.cursor/mcp.json')).toBe(true);
      expect(filter.isExcluded('.claude/skills/foo/.env')).toBe(true);
      expect(filter.isDirExcluded('.claude/skills/foo/.ssh')).toBe(true);
    });

    test('empty/omitted allow-list = feature off (editor dirs stay fully skipped)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('.claude/skills/foo/SKILL.md')).toBe(true);
      expect(filter.isDirExcluded('.claude')).toBe(true);
    });
  });

  describe('isDirExcluded', () => {
    test('excludes directories matching gitignore directory patterns (trailing slash)', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\ndist/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('node_modules')).toBe(true);
      expect(filter.isDirExcluded('dist')).toBe(true);
      expect(filter.isDirExcluded('src')).toBe(false);
      expect(filter.isDirExcluded('docs')).toBe(false);
    });

    test('excludes built-in skip dirs even without an ignore-file entry', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('node_modules')).toBe(true);
      expect(filter.isDirExcluded('node_modules/some-pkg')).toBe(true);
      expect(filter.isDirExcluded('.venv')).toBe(true);
      expect(filter.isDirExcluded('vendor')).toBe(true);
      expect(filter.isDirExcluded('dist')).toBe(true);
      expect(filter.isDirExcluded('build')).toBe(true);
      expect(filter.isDirExcluded('.next')).toBe(true);
      expect(filter.isDirExcluded('.turbo')).toBe(true);
      expect(filter.isDirExcluded('coverage')).toBe(true);
      expect(filter.isDirExcluded('.git')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge')).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/local')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local/cache')).toBe(true);
      expect(filter.isDirExcluded('docs')).toBe(false);
      expect(filter.isDirExcluded('src')).toBe(false);
    });

    test('excludes BUILTIN_SKIP_DIRS at any path depth, not just top segment (FR-CF1)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('meetings/.openknowledge')).toBe(true);
      expect(filter.isDirExcluded('meetings/.openknowledge/local')).toBe(true);
      expect(filter.isDirExcluded('a/b/c/.openknowledge/d')).toBe(true);

      expect(filter.isDirExcluded('packages/foo/node_modules')).toBe(true);
      expect(filter.isDirExcluded('packages/foo/node_modules/bar')).toBe(true);

      expect(filter.isDirExcluded('apps/web/dist')).toBe(true);
      expect(filter.isDirExcluded('apps/web/.next/cache')).toBe(true);

      expect(filter.isDirExcluded('meetings/prep-notes')).toBe(false);
      expect(filter.isDirExcluded('a/b/c')).toBe(false);
    });

    test('does not descend into node_modules during populateDirCount even with a symlink inside', () => {
      const nmDir = join(brainDir, 'node_modules');
      mkdirSync(nmDir);
      symlinkSync(join(nmDir, 'nonexistent-target'), join(nmDir, 'broken-link'));
      writeFileSync(join(nmDir, 'README.md'), '# Pkg\n');
      writeFileSync(join(brainDir, 'docs.md'), '# Docs\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('node_modules/logo.png')).toBe(true);
    });

    test('admits .openknowledge only down the skills path; non-skill .openknowledge files stay excluded', () => {
      mkdirSync(join(brainDir, '.openknowledge'), { recursive: true });
      writeFileSync(join(brainDir, '.openknowledge', 'AGENTS.md'), '# Agents\n');
      writeFileSync(join(brainDir, 'docs.md'), '# Docs\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('.openknowledge')).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/local')).toBe(true);
      expect(filter.isExcluded('.openknowledge/logo.png')).toBe(true);
      expect(filter.isExcluded('.openknowledge/AGENTS.md')).toBe(true);
    });

    test('isExcluded rejects supported docs born inside BUILTIN_SKIP_DIRS', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('.openknowledge/templates/daily.md')).toBe(true);
      expect(filter.isExcluded('meetings/.openknowledge/templates/standup.md')).toBe(true);
      expect(filter.isExcluded('meetings/.openknowledge/frontmatter.yml.md')).toBe(true);
      expect(filter.isExcluded('node_modules/some-pkg/README.md')).toBe(true);
      expect(filter.isExcluded('apps/web/dist/index.md')).toBe(true);

      expect(filter.isExcluded('meetings/prep-notes.md')).toBe(false);
      expect(filter.isExcluded('docs/intro.md')).toBe(false);
    });
  });

  describe('folder templates are withheld like other .openknowledge state', () => {
    async function assertTemplatesWithheld(
      makeFilter: () => ContentFilter | Promise<ContentFilter>,
    ) {
      mkdirSync(join(brainDir, 'meetings', '.openknowledge', 'templates'), { recursive: true });
      writeFileSync(
        join(brainDir, 'meetings', '.openknowledge', 'templates', 'standup.md'),
        '# Standup\n',
      );
      const filter = await makeFilter();
      expect(filter.isDirExcluded('meetings')).toBe(false);
      expect(filter.isDirExcluded('meetings/.openknowledge')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/templates')).toBe(true);
      expect(filter.isExcluded('meetings/.openknowledge/templates/standup.md')).toBe(true);
      expect(filter.isExcluded('.openknowledge/templates/daily.md')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/templates/daily.md')).toBe(true);

      expect(filter.isExcluded('.ok/templates/daily.md')).toBe(true);
      expect(filter.isExcluded('meetings/.ok/templates/standup.md')).toBe(true);
      expect(filter.isDirExcluded('meetings/.ok')).toBe(true);
      expect(filter.isDirExcluded('meetings/.ok/templates')).toBe(true);
      expect(filter.isPathIgnored('.ok/templates/daily.md')).toBe(true);
    }

    test('sync factory (createContentFilter)', async () => {
      await assertTemplatesWithheld(() =>
        createContentFilter({ projectDir: brainDir, contentDir: brainDir }),
      );
    });

    test('async factory (createContentFilterAsync) mirrors the floor', async () => {
      await assertTemplatesWithheld(() =>
        createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir }),
      );
    });
  });

  describe('.openknowledge floor matrix', () => {
    function assertNonSkillChildrenExcluded(filter: ContentFilter) {
      expect(filter.isExcluded('.openknowledge/config.yml')).toBe(true);
      expect(filter.isExcluded('.openknowledge/AGENTS.md')).toBe(true);
      expect(filter.isExcluded('meetings/.openknowledge/frontmatter.yml.md')).toBe(true);
      expect(filter.isExcluded('.openknowledge/local/cache/notes.md')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/worktrees')).toBe(true);
      expect(filter.isDirExcluded('meetings/.openknowledge/local')).toBe(true);
    }

    test('non-skill .openknowledge children stay excluded (sync)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertNonSkillChildrenExcluded(filter);
    });
    test('non-skill .openknowledge children stay excluded (async)', async () => {
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertNonSkillChildrenExcluded(filter);
    });

    function assertGlobStripSet(filter: ContentFilter) {
      const globs = filter.getWatcherIgnoreGlobs();
      for (const blanket of [
        '.openknowledge',
        '.openknowledge/**',
        '**/.openknowledge',
        '**/.openknowledge/**',
      ]) {
        expect(globs, blanket).not.toContain(blanket);
      }
      expect(globs).toContain('.openknowledge/local');
      expect(globs).toContain('dist/');
      expect(globs).toContain('node_modules/');
    }

    test('watcher glob strip drops blanket .openknowledge, keeps the rest (sync)', () => {
      writeFileSync(
        join(brainDir, '.gitignore'),
        'dist/\nnode_modules/\n.openknowledge\n.openknowledge/**\n**/.openknowledge\n**/.openknowledge/**\n.openknowledge/local\n',
      );
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertGlobStripSet(filter);
    });
    test('watcher glob strip drops blanket .openknowledge, keeps the rest (async)', async () => {
      writeFileSync(
        join(brainDir, '.gitignore'),
        'dist/\nnode_modules/\n.openknowledge\n.openknowledge/**\n**/.openknowledge\n**/.openknowledge/**\n.openknowledge/local\n',
      );
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertGlobStripSet(filter);
    });
  });

  describe('shareable .openknowledge artifacts stay out of ordinary reads', () => {
    function assertSidebarWithholdsArtifacts(filter: ContentFilter) {
      expect(filter.isExcluded('.openknowledge/config.yml')).toBe(true);
      expect(filter.isExcluded('.openknowledge/.gitignore')).toBe(true);
      expect(filter.isExcluded('.openknowledge/schemas/lint.json')).toBe(true);
      expect(filter.isExcluded('meetings/.openknowledge/frontmatter.yml')).toBe(true);
      expect(filter.isExcluded('.openknowledge/frontmatter.yml')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/schemas')).toBe(true);
    }

    test('the index and sidebar withhold shareable artifacts (sync)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertSidebarWithholdsArtifacts(filter);
    });
    test('the index and sidebar withhold shareable artifacts (async)', async () => {
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertSidebarWithholdsArtifacts(filter);
    });

    function assertServeFloorHolds(filter: ContentFilter) {
      expect(filter.isPathIgnored('.openknowledge/config.yml')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/.gitignore')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/schemas/lint.json')).toBe(true);
      expect(filter.isPathIgnored('meetings/.openknowledge/frontmatter.yml')).toBe(true);
    }

    test('the asset-serve gate withholds shareable artifacts (sync)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertServeFloorHolds(filter);
    });
    test('the asset-serve gate withholds shareable artifacts (async)', async () => {
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertServeFloorHolds(filter);
    });

    function assertSingleFileWithholdsArtifacts(filter: ContentFilter) {
      expect(filter.isExcluded('notes.md')).toBe(false);
      expect(filter.isExcluded('.openknowledge/config.yml')).toBe(true);
      expect(filter.isExcluded('.openknowledge/schemas/lint.json')).toBe(true);
    }

    test('single-file mode withholds shareable artifacts (sync)', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      assertSingleFileWithholdsArtifacts(filter);
    });
    test('single-file mode withholds shareable artifacts (async)', async () => {
      const filter = await createContentFilterAsync({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      assertSingleFileWithholdsArtifacts(filter);
    });

    test('bypassFilters still withholds shareable artifacts', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('.openknowledge/config.yml', { bypassFilters: true })).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/config.yml', { bypassFilters: true })).toBe(true);
    });
  });

  describe('built-in tool-cache folders', () => {
    const TOOL_CACHE_DIRS = [
      '.tox',
      '.nox',
      '.mypy_cache',
      '.pytest_cache',
      '.ruff_cache',
      '.hypothesis',
      '.docusaurus',
      '.nyc_output',
      '.pnpm-store',
      '.gradle',
    ] as const;

    test.each(
      TOOL_CACHE_DIRS.flatMap((dir) => [
        ['sync', dir, createContentFilter] as const,
        ['async', dir, createContentFilterAsync] as const,
      ]),
    )('%s filter keeps %s out of the default view like .turbo', async (_name, dir, create) => {
      const filter = await create({ projectDir: brainDir, contentDir: brainDir });
      const showAll = { bypassFilters: true } as const;

      expect(filter.isDirExcluded(dir)).toBe(true);
      expect(filter.isDirExcluded(`pkg/${dir}`)).toBe(true);
      expect(filter.isExcluded(`${dir}/notes.md`)).toBe(true);
      expect(filter.isExcluded(`pkg/${dir}/notes.md`)).toBe(true);
      expect(pathHasBuiltinSkipSegment(`pkg/${dir}/notes.md`)).toBe(true);

      expect(filter.isDirExcluded(dir, showAll)).toBe(filter.isDirExcluded('.turbo', showAll));
      expect(filter.isExcluded(`pkg/${dir}/notes.md`, showAll)).toBe(
        filter.isExcluded('pkg/.turbo/notes.md', showAll),
      );
      expect(filter.isDirExcluded('pkg', showAll)).toBe(false);
      expect(filter.isExcluded('pkg/notes.md')).toBe(false);
    });
  });

  describe('built-in Office lock, temp and macOS AppleDouble files', () => {
    const WITHHELD_FILES = [
      '~$Budget.xlsx',
      '~$plan.md',
      'notes/~$Report.docx',
      'scratch.tmp',
      'scratch.TMP',
      'notes/draft.md.tmp',
      '._iota.md',
      'notes/._iota.md',
      'notes/._iota-copy.md',
      'notes/._photo.png',
    ] as const;
    const ADMITTED_FILES = [
      'a~$b.md',
      'notes/x.tmp.md',
      'notes/~plan.md',
      'tmp.md',
      'notes/.hidden.md',
      'notes/a._b.md',
      'notes/_iota.md',
    ] as const;

    test.each([
      ['sync', createContentFilter],
      ['async', createContentFilterAsync],
    ] as const)(
      '%s filter withholds ~$, .tmp and ._ names in every view',
      async (_name, create) => {
        const filter = await create({ projectDir: brainDir, contentDir: brainDir });
        const showAll = { bypassFilters: true } as const;

        for (const path of WITHHELD_FILES) {
          expect(`${path}=${filter.isExcluded(path)}`).toBe(`${path}=true`);
          expect(`${path}=${filter.isExcluded(path, showAll)}`).toBe(`${path}=true`);
          expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=true`);
        }
        for (const path of ADMITTED_FILES) {
          expect(`${path}=${filter.isExcluded(path)}`).toBe(`${path}=false`);
          expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=false`);
        }
      },
    );
  });

  describe('always-skip floor survives bypassFilters (Show All Files OOM guard)', () => {
    const BYPASS = { bypassFilters: true } as const;

    function assertFloor(filter: ContentFilter) {
      expect(filter.isDirExcluded('.git', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('node_modules', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('node_modules/some-pkg', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.ok', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.OK', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.open-knowledge', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('packages/foo/node_modules', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('a/b/.git/c', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('meetings/.openknowledge/templates', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('a/b/.openknowledge/c', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('a/b/.ok', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('a/b/.open-knowledge', BYPASS)).toBe(true);
      expect(filter.isExcluded('.ok/templates/daily.md', BYPASS)).toBe(true);

      expect(filter.isExcluded('.git/objects/x.md', BYPASS)).toBe(true);
      expect(filter.isExcluded('node_modules/pkg/README.md', BYPASS)).toBe(true);
      expect(filter.isExcluded('.openknowledge/templates/daily.md', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.git/config', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('node_modules/pkg/index.js', BYPASS)).toBe(true);

      expect(filter.isExcluded('.DS_Store', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/.DS_Store', BYPASS)).toBe(true);
      expect(filter.isExcluded('a/b/c/.DS_Store', BYPASS)).toBe(true);
      expect(filter.isExcluded('.localized', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/.localized', BYPASS)).toBe(true);
      expect(filter.isExcluded('Thumbs.db', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/Thumbs.db', BYPASS)).toBe(true);
      expect(filter.isExcluded('desktop.ini', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/Desktop.ini', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/dEsKtOp.InI', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/THUMBS.DB', BYPASS)).toBe(true);
      expect(filter.isExcluded('.directory', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/.directory', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.DS_Store', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('notes/.DS_Store', BYPASS)).toBe(true);
      expect(filter.isExcluded('archive.DS_Store', BYPASS)).toBe(false);
      expect(filter.isExcluded('notes/my.DS_Store.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('Thumbs.db.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('project.directory', BYPASS)).toBe(false);

      expect(filter.isExcluded('.env', BYPASS)).toBe(true);
      expect(filter.isExcluded('.env.local', BYPASS)).toBe(true);
      expect(filter.isExcluded('.env.production', BYPASS)).toBe(true);
      expect(filter.isExcluded('packages/server/.env', BYPASS)).toBe(true);
      expect(filter.isExcluded('aws-prod-root-key.pem', BYPASS)).toBe(true);
      expect(filter.isExcluded('SERVER.PEM', BYPASS)).toBe(true);
      expect(filter.isExcluded('secrets/cert.key', BYPASS)).toBe(true);
      expect(filter.isExcluded('artifacts/cert.p12', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_rsa', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_rsa.pub', BYPASS)).toBe(true);
      expect(filter.isExcluded('.aws/credentials', BYPASS)).toBe(true);
      expect(filter.isExcluded('credentials', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.env', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('packages/.env.local', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('aws-prod-root-key.pem', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('id_rsa', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.ssh', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.aws', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.gnupg', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.kube', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.docker', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('home/user/.ssh', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('home/user/.kube', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('home/user/.docker', BYPASS)).toBe(true);
      expect(filter.isExcluded('.ssh/id_ed25519', BYPASS)).toBe(true);
      expect(filter.isExcluded('.kube/config', BYPASS)).toBe(true);
      expect(filter.isExcluded('.docker/config.json', BYPASS)).toBe(true);
      expect(filter.isExcluded('home/user/.aws/credentials', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.ssh/known_hosts', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_ed25519', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_ecdsa', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_dsa', BYPASS)).toBe(true);
      expect(filter.isExcluded('id_ed25519.pub', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('id_ed25519', BYPASS)).toBe(true);
      expect(filter.isExcluded('.netrc', BYPASS)).toBe(true);
      expect(filter.isExcluded('.npmrc', BYPASS)).toBe(true);
      expect(filter.isExcluded('.pgpass', BYPASS)).toBe(true);
      expect(filter.isExcluded('.git-credentials', BYPASS)).toBe(true);
      expect(filter.isExcluded('notes/.netrc', BYPASS)).toBe(true);
      expect(filter.isExcluded('packages/.npmrc', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.netrc', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.git-credentials', BYPASS)).toBe(true);
      expect(filter.isExcluded('certs/server.pfx', BYPASS)).toBe(true);
      expect(filter.isExcluded('certs/SERVER.PFX', BYPASS)).toBe(true);
      expect(filter.isExcluded('app/release.keystore', BYPASS)).toBe(true);
      expect(filter.isExcluded('release.jks', BYPASS)).toBe(true);
      expect(filter.isExcluded('windows-id.ppk', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('release.jks', BYPASS)).toBe(true);
      expect(filter.isExcluded('docs/.environment.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('docs/keymap.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('packages/foo/keynote.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('docs/.npmrc.example', BYPASS)).toBe(false);
      expect(filter.isExcluded('docs/mynetrc.md', BYPASS)).toBe(false);

      expect(filter.isExcluded('.ENV', BYPASS)).toBe(true);
      expect(filter.isExcluded('packages/server/.Env.Production', BYPASS)).toBe(true);
      expect(filter.isExcluded('ID_RSA', BYPASS)).toBe(true);
      expect(filter.isExcluded('ID_ED25519', BYPASS)).toBe(true);
      expect(filter.isExcluded('CREDENTIALS', BYPASS)).toBe(true);
      expect(filter.isExcluded('.GIT-CREDENTIALS', BYPASS)).toBe(true);
      expect(filter.isPathIgnored('.ENV', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('.SSH', BYPASS)).toBe(true);
      expect(filter.isDirExcluded('home/user/.AWS', BYPASS)).toBe(true);
      expect(filter.isExcluded('.SSH/known_hosts', BYPASS)).toBe(true);
      expect(filter.isExcluded('docs/.Environment.md', BYPASS)).toBe(false);
      expect(filter.isExcluded('docs/KEYMAP.md', BYPASS)).toBe(false);

      expect(filter.isExcluded('.openknowledge/skills/foo/server.key')).toBe(true);
      expect(filter.isExcluded('.openknowledge/skills/foo/id_rsa')).toBe(true);
      expect(filter.isExcluded('.openknowledge/skills/foo/.env')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/skills/foo/server.key')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/skills/foo/id_rsa')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/skills/foo/.env')).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/skills/foo/.ssh')).toBe(true);
      expect(filter.isExcluded('.openknowledge/skills/foo/SKILL.md')).toBe(false);
      expect(filter.isExcluded('.openknowledge/skills/foo/diagram.png')).toBe(false);

      expect(filter.isDirExcluded('dist', BYPASS)).toBe(false);
      expect(filter.isDirExcluded('build', BYPASS)).toBe(false);
      expect(filter.isDirExcluded('coverage', BYPASS)).toBe(false);
      expect(filter.isDirExcluded('.venv', BYPASS)).toBe(false);
      expect(filter.isExcluded('dist/bundle.js', BYPASS)).toBe(false);
      expect(filter.isExcluded('build/compiled.md', BYPASS)).toBe(false);

      expect(filter.isDirExcluded('docs', BYPASS)).toBe(false);
      expect(filter.isExcluded('docs/intro.md', BYPASS)).toBe(false);

      expect(filter.isExcluded('__system__.md', BYPASS)).toBe(false);
    }

    test('sync factory (createContentFilter)', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\nbuild/\ncoverage/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertFloor(filter);
    });

    test('async factory (createContentFilterAsync) mirrors the floor', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\nbuild/\ncoverage/\n');
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertFloor(filter);
    });
  });

  describe('showOk lifts the .openknowledge floor for the tree-listing walk only', () => {
    const REVEAL = { bypassFilters: true, showOk: true } as const;

    function assertShowOkReveal(filter: ContentFilter) {
      expect(filter.isDirExcluded('.openknowledge', REVEAL)).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/templates', REVEAL)).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/skills', REVEAL)).toBe(false);
      expect(filter.isDirExcluded('.openknowledge/skills/demo', REVEAL)).toBe(false);
      expect(filter.isDirExcluded('meetings/.openknowledge', REVEAL)).toBe(false);
      expect(filter.isDirExcluded('meetings/.openknowledge/templates', REVEAL)).toBe(false);

      expect(filter.isDirExcluded('.openknowledge/worktrees', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/worktrees/checkout', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local/cache', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('meetings/.openknowledge/worktrees', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('meetings/.openknowledge/local', REVEAL)).toBe(true);

      expect(filter.isDirExcluded('.openknowledge/Worktrees', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/Local', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.OPEN-KNOWLEDGE/worktrees', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.OPEN-KNOWLEDGE/local', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/LOCAL/cache', REVEAL)).toBe(true);
      expect(filter.isExcluded('.openknowledge/Local/server.lock', REVEAL)).toBe(true);
      expect(filter.isExcluded('.OPEN-KNOWLEDGE/local/server.lock', REVEAL)).toBe(true);
      expect(
        filter.isExcluded('.OPEN-KNOWLEDGE/worktrees/wt/.openknowledge/frontmatter.yml', REVEAL),
      ).toBe(true);
      expect(
        filter.isExcluded('meetings/.openknowledge/WORKTREES/checkout/README.md', REVEAL),
      ).toBe(true);

      expect(filter.isExcluded('.openknowledge/config.yml', REVEAL)).toBe(false);
      expect(filter.isExcluded('.openknowledge/.gitignore', REVEAL)).toBe(false);
      expect(filter.isExcluded('.openknowledge/templates/daily.md', REVEAL)).toBe(false);
      expect(filter.isExcluded('.openknowledge/skills/demo/SKILL.md', REVEAL)).toBe(false);
      expect(filter.isExcluded('meetings/.openknowledge/frontmatter.yml', REVEAL)).toBe(false);
      expect(filter.isExcluded('.openknowledge/local/server.lock', REVEAL)).toBe(true);
      expect(filter.isExcluded('.openknowledge/worktrees/checkout/README.md', REVEAL)).toBe(true);

      expect(filter.isDirExcluded('.git', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('node_modules', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.ok', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.open-knowledge', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.ok/templates', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('meetings/.ok', REVEAL)).toBe(true);
      expect(filter.isExcluded('.ok/templates/daily.md', REVEAL)).toBe(true);
      expect(filter.isExcluded('meetings/.ok/frontmatter.yml', REVEAL)).toBe(true);
      expect(filter.isExcluded('.git/objects/x.md', REVEAL)).toBe(true);
      expect(filter.isExcluded('node_modules/pkg/README.md', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/templates/node_modules', REVEAL)).toBe(true);
      expect(filter.isExcluded('.openknowledge/templates/node_modules/pkg/x.md', REVEAL)).toBe(
        true,
      );

      expect(filter.isExcluded('.openknowledge/.DS_Store', REVEAL)).toBe(true);
      expect(filter.isExcluded('.openknowledge/templates/server.pem', REVEAL)).toBe(true);
      expect(filter.isExcluded('.openknowledge/skills/demo/id_rsa', REVEAL)).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/skills/demo/.ssh', REVEAL)).toBe(true);

      expect(filter.isExcluded('__system__.md', REVEAL)).toBe(false);

      expect(filter.isPathIgnored('.openknowledge/config.yml', REVEAL)).toBe(true);

      expect(filter.isDirExcluded('.openknowledge/templates', { showOk: true })).toBe(true);
      expect(filter.isDirExcluded('.openknowledge/local', { showOk: true })).toBe(true);
      expect(filter.isExcluded('.openknowledge/config.yml', { showOk: true })).toBe(true);
    }

    test('sync factory (createContentFilter)', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      assertShowOkReveal(filter);
    });

    test('async factory (createContentFilterAsync) mirrors the reveal', async () => {
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      assertShowOkReveal(filter);
    });
  });

  describe('files named like the system room', () => {
    test('a Markdown or MDX file named __system__ is an ordinary page', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('__system__.md')).toBe(false);
      expect(filter.isExcluded('__system__.mdx')).toBe(false);
    });

    test('files with __system__ elsewhere in the name are ordinary pages', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('notes/__system__-notes.md')).toBe(false);
      expect(filter.isExcluded('docs/about-__system__.md')).toBe(false);
    });
  });

  describe('contentDir different from projectDir', () => {
    test('filter works when contentDir is a subdirectory of projectDir', () => {
      const contentDir = join(brainDir, 'content');
      mkdirSync(contentDir);
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir });

      expect(filter.isExcluded('readme.md')).toBe(false);
    });

    test('root gitignore excludes paths mapped through contentRelPrefix', () => {
      const contentDir = join(brainDir, 'docs');
      mkdirSync(contentDir);
      mkdirSync(join(contentDir, 'generated'), { recursive: true });
      writeFileSync(join(brainDir, '.gitignore'), 'docs/generated/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir });

      expect(filter.isExcluded('generated/output.md')).toBe(true);
      expect(filter.isExcluded('guide.md')).toBe(false);
    });

    test('loads .gitignore at contentDir root when contentDir != projectDir', () => {
      const contentDir = join(brainDir, 'docs');
      mkdirSync(contentDir);
      writeFileSync(join(contentDir, '.gitignore'), 'drafts/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir });

      expect(filter.isExcluded('drafts/wip.md')).toBe(true);
      expect(filter.isExcluded('guide.md')).toBe(false);
    });

    test('isDirExcluded works with split dirs', () => {
      const contentDir = join(brainDir, 'docs');
      mkdirSync(contentDir);
      writeFileSync(join(brainDir, '.gitignore'), 'docs/generated/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir });

      expect(filter.isDirExcluded('generated')).toBe(true);
      expect(filter.isDirExcluded('tutorials')).toBe(false);
    });

    test.each([
      ['sync', createContentFilter],
      ['async', createContentFilterAsync],
    ] as const)(
      '%s factory applies brain ignore files to a contentDir whose name starts with two dots',
      async (_name, create) => {
        const contentDir = join(brainDir, '..notes');
        mkdirSync(contentDir);
        writeFileSync(join(brainDir, '.gitignore'), 'secret.md\n');
        writeFileSync(join(contentDir, 'secret.md'), '# Secret');
        writeFileSync(join(contentDir, 'open.md'), '# Open');
        mkdirSync(join(contentDir, 'sub'));
        writeFileSync(join(contentDir, 'sub', '.gitignore'), 'draft.md\n');
        writeFileSync(join(contentDir, 'sub', 'draft.md'), '# Draft');
        writeFileSync(join(contentDir, 'sub', 'kept.md'), '# Kept');

        const filter = await create({ projectDir: brainDir, contentDir });

        expect(filter.isExcluded('secret.md')).toBe(true);
        expect(filter.isExcluded('open.md')).toBe(false);
        expect(filter.isExcluded('sub/draft.md')).toBe(true);
        expect(filter.isExcluded('sub/kept.md')).toBe(false);
      },
    );

    test.each([
      ['sync', createContentFilter],
      ['async', createContentFilterAsync],
    ] as const)(
      '%s factory builds when the brain holds a directory named only with dots',
      async (_name, create) => {
        mkdirSync(join(brainDir, '...'));
        writeFileSync(join(brainDir, '...', '.gitignore'), 'draft.md\n');
        writeFileSync(join(brainDir, '...', 'note.md'), '# Note');
        writeFileSync(join(brainDir, 'open.md'), '# Open');

        const building = Promise.resolve().then(() =>
          create({ projectDir: brainDir, contentDir: brainDir }),
        );
        await expect(building).resolves.toBeDefined();
        const filter = await building;

        expect(filter.isExcluded('open.md')).toBe(false);
        expect(filter.isPathIgnored('.../note.md')).toBe(false);
        const showAll = { bypassFilters: true, respectOkignore: true } as const;
        expect(filter.isDirExcluded('...', showAll)).toBe(false);
        expect(filter.isExcluded('.../note.md', showAll)).toBe(false);
      },
    );

    test.each([
      ['sync', createContentFilter],
      ['async', createContentFilterAsync],
    ] as const)(
      '%s factory builds when the contentDir is named only with dots',
      async (_name, create) => {
        const contentDir = join(brainDir, '...');
        mkdirSync(join(contentDir, 'sub'), { recursive: true });
        writeFileSync(join(contentDir, 'note.md'), '# Note');
        writeFileSync(join(contentDir, 'sub', 'nested.md'), '# Nested');

        const building = Promise.resolve().then(() => create({ projectDir: brainDir, contentDir }));
        await expect(building).resolves.toBeDefined();
        const filter = await building;

        expect(filter.isExcluded('note.md')).toBe(false);
        expect(filter.isExcluded('sub/nested.md')).toBe(false);
        expect(filter.isDirExcluded('sub')).toBe(false);
      },
    );

    test('handles contentDir completely outside projectDir (dotdot relative path)', async () => {
      const externalContentDir = await mkdtemp(join(tmpdir(), 'content-filter-external-'));
      try {
        mkdirSync(join(externalContentDir, 'sub'), { recursive: true });
        writeFileSync(join(externalContentDir, 'readme.md'), '# Hello');
        writeFileSync(join(externalContentDir, 'sub', 'nested.md'), '# Nested');

        const filter = createContentFilter({
          projectDir: brainDir,
          contentDir: externalContentDir,
        });

        expect(filter.isExcluded('readme.md')).toBe(false);
        expect(filter.isExcluded('sub/nested.md')).toBe(false);
        expect(filter.isDirExcluded('sub')).toBe(false);
      } finally {
        await rm(externalContentDir, { recursive: true, force: true });
      }
    });
  });

  describe('sibling-asset inclusion rule (D11)', () => {
    test('includes allowlisted asset when sibling .md exists', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);
      expect(filter.isExcluded('docs/photo.jpg')).toBe(false);
      expect(filter.isExcluded('docs/photo.jpeg')).toBe(false);
      expect(filter.isExcluded('docs/anim.gif')).toBe(false);
      expect(filter.isExcluded('docs/image.webp')).toBe(false);
    });

    test('includes SVG asset when sibling .md exists (D12)', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/diagram.svg')).toBe(false);
    });

    test('excludes allowlisted asset when no sibling .md exists', () => {
      mkdirSync(join(brainDir, 'assets'));

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('assets/foo.png')).toBe(true);
    });

    test('a filter admits the default per-document folders of documents that exist, in both factories', async () => {
      mkdirSync(join(brainDir, 'notes'), { recursive: true });
      writeFileSync(join(brainDir, 'root.md'), '# Root');
      writeFileSync(join(brainDir, 'notes', 'meeting.md'), '# Meeting');
      const filters = [
        createContentFilter({ projectDir: brainDir, contentDir: brainDir }),
        await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir }),
      ];

      for (const filter of filters) {
        expect(filter.isExcluded('root.assets/cover.png')).toBe(false);
        expect(filter.isExcluded('notes/meeting.assets/photo.png')).toBe(false);
        expect(filter.isExcluded('notes/meeting.files/photo.png')).toBe(true);
        expect(filter.isExcluded('orphan/meeting.assets/photo.png')).toBe(true);
      }
    });

    test('gitignore and secret floors override the default attachment admission in both factories', async () => {
      mkdirSync(join(brainDir, 'notes'), { recursive: true });
      writeFileSync(join(brainDir, 'notes', 'meeting.md'), '# Meeting');
      writeFileSync(join(brainDir, '.gitignore'), 'notes/meeting.assets/private/\n');
      const filters = [
        createContentFilter({ projectDir: brainDir, contentDir: brainDir }),
        await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir }),
      ];

      for (const filter of filters) {
        expect(filter.isExcluded('notes/meeting.assets/public.png')).toBe(false);
        expect(filter.isExcluded('notes/meeting.assets/private/ignored.png')).toBe(true);
        expect(filter.isExcluded('notes/meeting.assets/signing.key')).toBe(true);
      }
    });

    test('excludes non-allowlisted extension even with sibling .md', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/script.js')).toBe(true);
      expect(filter.isExcluded('docs/arbitrary.xyz')).toBe(true);
      expect(filter.isExcluded('docs/other.unknown')).toBe(true);
    });

    test('includes widened user-drop extensions when sibling .md exists (2026-04-24b)', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/clip.m4v')).toBe(false);
      expect(filter.isExcluded('docs/clip.mkv')).toBe(false);
      expect(filter.isExcluded('docs/song.flac')).toBe(false);
      expect(filter.isExcluded('docs/spec.docx')).toBe(false);
      expect(filter.isExcluded('docs/sheet.xlsx')).toBe(false);
      expect(filter.isExcluded('docs/data.csv')).toBe(false);
      expect(filter.isExcluded('docs/notes.txt')).toBe(false);
      expect(filter.isExcluded('docs/config.json')).toBe(false);
    });

    test('.base and .canvas files are admitted when a sibling .md exists', () => {
      mkdirSync(join(brainDir, 'vault'));
      writeFileSync(join(brainDir, 'vault', 'note.md'), '# Note');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('vault/Characters.base')).toBe(false);
      expect(filter.isExcluded('vault/Board.canvas')).toBe(false);
      expect(filter.isExcluded('standalone/Characters.base')).toBe(true);
    });

    test('gitignore takes precedence over sibling-asset rule', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');
      writeFileSync(join(brainDir, '.gitignore'), '*.png\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/screenshot.png')).toBe(true);
    });

    test('refcount lifecycle: increment then decrement returns to original', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/screenshot.png')).toBe(true);

      filter.incrementMdDir('docs');
      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);

      filter.decrementMdDir('docs');
      expect(filter.isExcluded('docs/screenshot.png')).toBe(true);
    });

    test('refcount handles multiple .md files in same directory', () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'a.md'), '# A');
      writeFileSync(join(brainDir, 'docs', 'b.md'), '# B');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('docs/img.png')).toBe(false);

      filter.decrementMdDir('docs');
      expect(filter.isExcluded('docs/img.png')).toBe(false);

      filter.decrementMdDir('docs');
      expect(filter.isExcluded('docs/img.png')).toBe(true);
    });

    test('sibling-asset rule works for root-level files', () => {
      writeFileSync(join(brainDir, 'readme.md'), '# README');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('logo.png')).toBe(false);
    });

    test('sibling-asset rule with contentDir different from projectDir', () => {
      const contentDir = join(brainDir, 'content');
      mkdirSync(join(contentDir, 'docs'), { recursive: true });
      writeFileSync(join(contentDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir });

      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);
      expect(filter.isExcluded('docs/script.js')).toBe(true);
    });
  });

  describe('isPathIgnored', () => {
    test.each([
      ['privé', 'prive\u0301'],
      ['prive\u0301', 'privé'],
      ['privé/re\u0301sume\u0301', 'prive\u0301/résumé'],
    ])('live nested policies resolve stored %s through requested %s', (stored, requested) => {
      mkdirSync(join(brainDir, stored), { recursive: true });
      const rules = join(brainDir, stored, '.gitignore');
      writeFileSync(rules, '*.png\n!keep.png\n');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        includeAssets: false,
        includeGitExcludes: false,
        liveIgnoreFiles: true,
        normalizeIgnorePaths: true,
      });
      const snapshot = filter.createDiscoverySnapshot();
      expect(filter.isPathIgnored(`${requested}/photo.png`)).toBe(true);
      expect(filter.isPathIgnored(`${requested}/keep.png`)).toBe(false);
      expect(snapshot.isPathIgnored(`${requested}/photo.png`)).toBe(true);
      writeFileSync(rules, 'other.png\n');
      expect(filter.isPathIgnored(`${requested}/photo.png`)).toBe(false);
      expect(snapshot.isPathIgnored(`${requested}/photo.png`)).toBe(true);
    });

    test.runIf(process.platform === 'linux')(
      'live and snapshot policies prefer an exact child under an aliased parent',
      () => {
        const children = ['résumé', 're\u0301sume\u0301'];
        for (const [index, child] of children.entries()) {
          mkdirSync(join(brainDir, 'privé', child), { recursive: true });
          writeFileSync(join(brainDir, 'privé', child, '.gitignore'), `${index}.png\n`);
        }
        expect(readdirSync(join(brainDir, 'privé'))).toEqual(expect.arrayContaining(children));
        expect(existsSync(join(brainDir, 'prive\u0301'))).toBe(false);
        const filter = createContentFilter({
          projectDir: brainDir,
          contentDir: brainDir,
          includeAssets: false,
          includeGitExcludes: false,
          liveIgnoreFiles: true,
          normalizeIgnorePaths: true,
        });
        for (const view of [filter, filter.createDiscoverySnapshot()]) {
          for (const parent of ['privé', 'prive\u0301']) {
            for (const [index, child] of children.entries()) {
              expect(view.isPathIgnored(`${parent}/${child}/${index}.png`)).toBe(true);
              expect(view.isPathIgnored(`${parent}/${child}/${1 - index}.png`)).toBe(false);
            }
          }
        }
      },
    );

    test.runIf(process.platform === 'linux')(
      'live policy lookup refuses ambiguous canonical directory aliases',
      () => {
        const spellings = ['\u01fa', 'A\u030a\u0301'];
        for (const spelling of spellings) mkdirSync(join(brainDir, spelling));
        expect(readdirSync(brainDir)).toEqual(expect.arrayContaining(spellings));
        expect(existsSync(join(brainDir, '\u00c5\u0301'))).toBe(false);
        const filter = createContentFilter({
          projectDir: brainDir,
          contentDir: brainDir,
          includeAssets: false,
          includeGitExcludes: false,
          liveIgnoreFiles: true,
          normalizeIgnorePaths: true,
        });
        expect(() => filter.isPathIgnored('\u00c5\u0301/photo.png')).toThrow(
          AmbiguousIgnoreDirectoryError,
        );
      },
    );

    test('live policy walk rejects an already resolved escaping directory symlink', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'ok-ignore-alias-outside-'));
      try {
        mkdirSync(join(outside, 'privé'));
        writeFileSync(join(outside, 'privé/.gitignore'), '*.png\n');
        symlinkSync(outside, join(brainDir, 'outside'));
        const filter = createContentFilter({
          projectDir: brainDir,
          contentDir: brainDir,
          includeAssets: false,
          includeGitExcludes: false,
          liveIgnoreFiles: true,
          normalizeIgnorePaths: true,
        });
        expect(filter.isPathIgnored('outside/prive\u0301/photo.png')).toBe(false);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    test.runIf(process.platform === 'linux')(
      'live and snapshot alias fallback reject a symlink whose target escapes the project',
      async () => {
        const outside = await mkdtemp(join(tmpdir(), 'ok-ignore-alias-target-'));
        try {
          writeFileSync(join(outside, '.gitignore'), '*.png\n');
          symlinkSync(outside, join(brainDir, 'privé'));
          expect(readdirSync(brainDir)).toContain('privé');
          expect(existsSync(join(brainDir, 'prive\u0301'))).toBe(false);
          const filter = createContentFilter({
            projectDir: brainDir,
            contentDir: brainDir,
            includeAssets: false,
            includeGitExcludes: false,
            liveIgnoreFiles: true,
            normalizeIgnorePaths: true,
          });
          for (const view of [filter, filter.createDiscoverySnapshot()]) {
            expect(view.isPathIgnored('prive\u0301/photo.png')).toBe(false);
          }
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      },
    );

    test('admits asset in directory without sibling .md (D11 not applied)', () => {
      mkdirSync(join(brainDir, 'assets'));

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('assets/logo.png')).toBe(true);
      expect(filter.isPathIgnored('assets/logo.png')).toBe(false);
    });

    test('admits a page named like the system room', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isPathIgnored('__system__.md')).toBe(false);
    });

    test('rejects paths inside BUILTIN_SKIP_DIRS', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isPathIgnored('node_modules/pkg/img.png')).toBe(true);
      expect(filter.isPathIgnored('dist/output.png')).toBe(true);
      expect(filter.isPathIgnored('.git/objects/pack/foo.png')).toBe(true);
      expect(filter.isPathIgnored('.openknowledge/templates/img.png')).toBe(true);
      expect(filter.isPathIgnored('a/b/node_modules/c/img.png')).toBe(true);
    });

    function assertAbsolutePathNonAdmission(filter: ContentFilter): void {
      const admits = (relativePath: string): boolean => {
        try {
          return filter.isPathIgnored(relativePath) === false;
        } catch {
          return false;
        }
      };
      const secretBearing = join(brainDir, 'deploy/secrets/.env');
      const distSegment = join(brainDir, 'packages/server/dist/assets/skills/project/SKILL.md');
      const noStructuralAnswer = join(brainDir, 'packages/server/assets/skills/project/SKILL.md');

      expect(
        filter.isPathIgnored(secretBearing),
        `absolute secret-bearing basename ${secretBearing}: isSecretBearingFile answers before the matcher is consulted`,
      ).toBe(true);
      expect(
        filter.isPathIgnored(distSegment),
        `absolute dist-segment path ${distSegment}: the BUILTIN_SKIP_DIRS scan answers before the matcher is consulted`,
      ).toBe(true);
      expect(
        admits(noStructuralAnswer),
        `absolute path with no structural answer ${noStructuralAnswer}: the shared closure must not admit input it cannot classify, so consult sites must gate before consulting`,
      ).toBe(false);
    }

    test('does not admit absolute paths it cannot classify, and keeps the structural answers that precede the matcher', () => {
      assertAbsolutePathNonAdmission(
        createContentFilter({ projectDir: brainDir, contentDir: brainDir }),
      );
    });

    test('async factory (createContentFilterAsync) mirrors absolute-path non-admission', async () => {
      assertAbsolutePathNonAdmission(
        await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir }),
      );
    });

    test('rejects paths matched by .gitignore patterns', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'tmp/\n*.bak.png\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isPathIgnored('tmp/foo.png')).toBe(true);
      expect(filter.isPathIgnored('docs/photo.bak.png')).toBe(true);
      expect(filter.isPathIgnored('docs/photo.png')).toBe(false);
    });

    test('admits everything except BUILTIN_SKIP_DIRS when contentDir is outside projectDir', async () => {
      const contentDir = await mkdtemp(join(tmpdir(), 'content-filter-outside-'));
      try {
        writeFileSync(join(brainDir, '.gitignore'), 'tmp/\n');

        const filter = createContentFilter({ projectDir: brainDir, contentDir });

        expect(filter.isPathIgnored('tmp/foo.png')).toBe(false);
        expect(filter.isPathIgnored('node_modules/foo.png')).toBe(true);
      } finally {
        await rm(contentDir, { recursive: true, force: true });
      }
    });

    test('matches isExcluded for path-level rejections (no sibling-asset case)', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'private/\n');
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      const cases = ['node_modules/pkg/img.png', 'private/diagram.png'];
      for (const p of cases) {
        expect(filter.isExcluded(p), p).toBe(true);
        expect(filter.isPathIgnored(p), p).toBe(true);
      }

      for (const p of ['docs/screenshot.png', '__system__.md']) {
        expect(filter.isExcluded(p), p).toBe(false);
        expect(filter.isPathIgnored(p), p).toBe(false);
      }
    });
  });

  test.each([
    ['sync', createContentFilter],
    ['async', createContentFilterAsync],
  ] as const)(
    'a %s filter warns once per in-place skill re-scan fault, says when it clears, and counts every failure',
    async (_label, create) => {
      let failing = false;
      const filter = await create({
        projectDir: brainDir,
        contentDir: brainDir,
        rescanInPlaceSkillDirs: () => {
          if (failing) throw new Error('scan fault');
          return new Set<string>();
        },
      });
      const log = getLogger('content-filter');
      const warn = vi.spyOn(log, 'warn');
      const info = vi.spyOn(log, 'info');
      try {
        const faultWarnings = () =>
          warn.mock.calls.filter(([, message]) =>
            String(message).startsWith('in-place skill re-scan failed'),
          );
        const clearedNotes = () =>
          info.mock.calls.filter(([, message]) => message === 'in-place skill re-scan works again');
        const before = getMetrics().inPlaceSkillRescanFailures;

        failing = true;
        for (let pass = 0; pass < 3; pass++) filter.refreshInPlaceSkillDirs();
        expect(getMetrics().inPlaceSkillRescanFailures - before).toBe(3);
        expect(faultWarnings()).toHaveLength(1);

        failing = false;
        filter.refreshInPlaceSkillDirs();
        filter.refreshInPlaceSkillDirs();
        expect(clearedNotes()).toHaveLength(1);

        failing = true;
        filter.refreshInPlaceSkillDirs();
        expect(faultWarnings()).toHaveLength(2);
        expect(getMetrics().inPlaceSkillRescanFailures - before).toBe(4);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  describe('rebuildIgnorePatterns', () => {
    test('concurrent rebuild calls coalesce into one flight plus one trailing run', async () => {
      let scans = 0;
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        rescanInPlaceSkillDirs: () => {
          scans += 1;
          return new Set<string>();
        },
      });
      const baseline = scans;
      await Promise.all(Array.from({ length: 6 }, () => filter.rebuildIgnorePatterns()));
      expect(scans - baseline).toBeLessThanOrEqual(2);
      expect(scans - baseline).toBeGreaterThanOrEqual(1);
      const afterBurst = scans;
      await filter.rebuildIgnorePatterns();
      expect(scans).toBe(afterBurst + 1);
    });

    test('reflects new patterns after .gitignore is created on disk', async () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('drafts/foo.md')).toBe(false);

      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      expect(filter.isExcluded('drafts/foo.md')).toBe(true);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });

    test('removes patterns when .gitignore is deleted on disk', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('drafts/foo.md')).toBe(true);

      rmSync(join(brainDir, '.gitignore'));
      await filter.rebuildIgnorePatterns();

      expect(filter.isExcluded('drafts/foo.md')).toBe(false);
    });

    test('refreshes watcher globs when patterns change', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\ndist/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.getWatcherIgnoreGlobs()).toContain('dist/');
      expect(filter.getWatcherIgnoreGlobs()).toContain('drafts/');

      writeFileSync(join(brainDir, '.gitignore'), 'archive/\nnode_modules/\n');
      await filter.rebuildIgnorePatterns();

      const globs = filter.getWatcherIgnoreGlobs();
      expect(globs).toContain('node_modules/');
      expect(globs).not.toContain('dist/');
      expect(globs).toContain('archive/');
    });

    test('refreshes sibling-asset dirCount against new exclusions', async () => {
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);

      writeFileSync(join(brainDir, '.gitignore'), 'docs/\n');
      await filter.rebuildIgnorePatterns();

      expect(filter.isExcluded('docs/guide.md')).toBe(true);
      expect(filter.isExcluded('docs/screenshot.png')).toBe(true);
    });

    test('returns RebuildResult with success branch and bounded attrs', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\ndrafts/\nscratch/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.patternCount).toBe(3);
      expect(result.nestedFileCount).toBe(0);
      expect(typeof result.bytes).toBe('number');
      expect(result.bytes).toBeGreaterThan(0);
      expect(typeof result.durationMs).toBe('number');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    test('async factory reports root ignore pattern count, not retained watcher globs', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\nscratch/\n');

      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.patternCount).toBe(2);
      expect(filter.getWatcherIgnoreGlobs()).toContain('drafts/');
      expect(filter.getWatcherIgnoreGlobs()).toContain('scratch/');
    });

    test('counts nested ignore files correctly', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      mkdirSync(join(brainDir, 'subdir'));
      writeFileSync(join(brainDir, 'subdir', '.gitignore'), 'private.md\n');
      mkdirSync(join(brainDir, 'subdir', 'deep'), { recursive: true });
      writeFileSync(join(brainDir, 'subdir', 'deep', '.gitignore'), 'tmp/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.nestedFileCount).toBe(2);
    });

    test('skips nested ignore files under any case of node_modules', async () => {
      mkdirSync(join(brainDir, 'subdir'));
      writeFileSync(join(brainDir, 'subdir', '.gitignore'), 'private.md\n');
      mkdirSync(join(brainDir, 'NODE_MODULES', 'p'), { recursive: true });
      writeFileSync(join(brainDir, 'NODE_MODULES', 'p', '.gitignore'), 'tmp/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.nestedFileCount).toBe(1);
    });

    test('fires onAfterRebuild on success', async () => {
      let calls = 0;
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        onAfterRebuild: () => {
          calls++;
        },
      });

      expect(calls).toBe(0);

      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
    });

    test('does not fire onAfterRebuild on error (state rolls back)', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      let calls = 0;
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        onAfterRebuild: () => {
          calls++;
        },
      });

      failNextIgnoreAdd('forced ignore.add failure');

      const result = await filter.rebuildIgnorePatterns();
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.error.message).toContain('forced ignore.add failure');
      expect(calls).toBe(0);
      expect(filter.isExcluded('drafts/foo.md')).toBe(true);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
    });

    test('rolls back state on error (ig + watcherGlobs + dirCount)', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\ndist/\n');
      mkdirSync(join(brainDir, 'docs'));
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      expect(filter.isExcluded('drafts/x.md')).toBe(true);
      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);
      expect(filter.getWatcherIgnoreGlobs()).toContain('dist/');

      failNextIgnoreAdd('boom');

      writeFileSync(join(brainDir, '.gitignore'), 'archive/\nnode_modules/\n');

      const result = await filter.rebuildIgnorePatterns();
      expect(result.ok).toBe(false);

      expect(filter.isExcluded('drafts/x.md')).toBe(true);
      expect(filter.isExcluded('archive/x.md')).toBe(false);
      expect(filter.getWatcherIgnoreGlobs()).toContain('dist/');
      expect(filter.getWatcherIgnoreGlobs()).not.toContain('node_modules/');
      expect(filter.isExcluded('docs/screenshot.png')).toBe(false);
    });

    test('callback throws are logged but do not roll back the rebuild', async () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        onAfterRebuild: () => {
          throw new Error('callback explosion');
        },
      });

      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      const result = await filter.rebuildIgnorePatterns();

      expect(result.ok).toBe(true);
      expect(filter.isExcluded('drafts/foo.md')).toBe(true);
    });
  });

  describe('rebuildIgnorePatterns telemetry', () => {
    let exporter: InMemorySpanExporter;
    let provider: BasicTracerProvider;

    beforeEach(() => {
      exporter = new InMemorySpanExporter();
      provider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      trace.setGlobalTracerProvider(provider);
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
      installTestLoggers();
    });

    afterEach(async () => {
      await provider.shutdown();
      trace.disable();
      metrics.disable();
      context.disable();
      loggerFactory.reset();
    });

    test('emits one config.ignore.rebuild span per call with bounded attrs', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\ndrafts/\nscratch/\n');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });
      const result = await filter.rebuildIgnorePatterns();
      expect(result.ok).toBe(true);

      const spans = exporter
        .getFinishedSpans()
        .filter((s: ReadableSpan) => s.name === 'config.ignore.rebuild');
      expect(spans.length).toBe(1);
      const span = spans[0];
      if (!span) throw new Error('no span');

      const attrs = span.attributes;
      expect(attrs['ok.ignore.pattern_count']).toBe(3);
      expect(attrs['ok.ignore.nested_file_count']).toBe(0);
      expect(typeof attrs['ok.ignore.bytes']).toBe('number');

      const allowedAttrKeys = new Set([
        'ok.ignore.pattern_count',
        'ok.ignore.nested_file_count',
        'ok.ignore.bytes',
      ]);
      for (const key of Object.keys(attrs)) {
        expect(allowedAttrKeys.has(key)).toBe(true);
      }
    });

    test('failed rebuild still emits the span, with ERROR status', async () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      failNextIgnoreAdd('boom');

      const result = await filter.rebuildIgnorePatterns();
      expect(result.ok).toBe(false);

      const spans = exporter
        .getFinishedSpans()
        .filter((s: ReadableSpan) => s.name === 'config.ignore.rebuild');
      expect(spans.length).toBe(1);
      const span = spans[0];
      if (!span) throw new Error('no span');
      expect(span.status).toBeDefined();
    });
  });

  describe('rebuildIgnorePatterns performance gate (NFR Performance)', () => {
    test('rebuild on N=1000-doc workspace completes well under 500ms', async () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\ndrafts/\n');
      for (let d = 0; d < 50; d++) {
        const dir = join(brainDir, `folder-${d}`);
        mkdirSync(dir);
        for (let f = 0; f < 20; f++) {
          writeFileSync(join(dir, `doc-${f}.md`), '# x');
        }
        if (d % 10 === 0) {
          writeFileSync(join(dir, '.gitignore'), 'tmp/\n');
        }
      }

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      await filter.rebuildIgnorePatterns();

      const samples: number[] = [];
      const runs = 5;
      for (let i = 0; i < runs; i++) {
        const result = await filter.rebuildIgnorePatterns();
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('unreachable');
        samples.push(result.durationMs);
      }
      const max = Math.max(...samples);
      expect(max).toBeLessThan(500);
    });
  });

  describe('FR15 default-shape regression', () => {
    test('default brain (gitignore + no content.* keys) indexes the same .md/.mdx set as before the rename', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'node_modules/\n');
      mkdirSync(join(brainDir, 'docs'), { recursive: true });
      writeFileSync(join(brainDir, 'docs', 'guide.md'), '# Guide');
      writeFileSync(join(brainDir, 'docs', 'overview.mdx'), '# Overview');
      mkdirSync(join(brainDir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(brainDir, 'node_modules', 'pkg', 'README.md'), '# Pkg');
      writeFileSync(join(brainDir, 'README.md'), '# Project');
      writeFileSync(join(brainDir, 'script.ts'), 'export {}');

      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('README.md')).toBe(false);
      expect(filter.isExcluded('docs/guide.md')).toBe(false);
      expect(filter.isExcluded('docs/overview.mdx')).toBe(false);

      expect(filter.isExcluded('node_modules/pkg/README.md')).toBe(true);
      expect(filter.isExcluded('script.ts')).toBe(true);
    });
  });

  describe('bypassFilters mode (Show All Files — FR6 / D12)', () => {
    test('admits .gitignored files', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'secrets/\n*.log\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('secrets/api-key.md')).toBe(true);
      expect(filter.isExcluded('debug.log')).toBe(true);

      expect(filter.isExcluded('secrets/api-key.md', { bypassFilters: true })).toBe(false);
      expect(filter.isExcluded('debug.log', { bypassFilters: true })).toBe(false);
    });

    test('admits content-bearing BUILTIN_SKIP_DIRS (dist) in bypass mode', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('apps/web/dist/index.md')).toBe(true);

      expect(filter.isExcluded('apps/web/dist/index.md', { bypassFilters: true })).toBe(false);
    });

    test('admits non-md/non-asset extensions (.ts, .py, .sh) only under bypass', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('src/index.ts')).toBe(true);
      expect(filter.isExcluded('scripts/build.sh')).toBe(true);
      expect(filter.isExcluded('analysis.py')).toBe(true);

      expect(filter.isExcluded('src/index.ts', { bypassFilters: true })).toBe(false);
      expect(filter.isExcluded('scripts/build.sh', { bypassFilters: true })).toBe(false);
      expect(filter.isExcluded('analysis.py', { bypassFilters: true })).toBe(false);
    });

    test('a page named like the system room shows in bypass mode', () => {
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('__system__.md', { bypassFilters: true })).toBe(false);
      expect(filter.isExcluded('__system__.mdx', { bypassFilters: true })).toBe(false);
    });

    test('isDirExcluded admits gitignored + content-bearing skip-dirs in bypass mode', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'drafts/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('drafts')).toBe(true);
      expect(filter.isDirExcluded('dist')).toBe(true);

      expect(filter.isDirExcluded('drafts', { bypassFilters: true })).toBe(false);
      expect(filter.isDirExcluded('dist', { bypassFilters: true })).toBe(false);
    });

    test('isPathIgnored preserves STOP rule in bypass mode', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'private/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isPathIgnored('private/secret.md')).toBe(true);
      expect(filter.isPathIgnored('docs/readme.md')).toBe(false);
      expect(filter.isPathIgnored('__system__.md')).toBe(false);

      expect(filter.isPathIgnored('private/secret.md', { bypassFilters: true })).toBe(false);
      expect(filter.isPathIgnored('__system__.md', { bypassFilters: true })).toBe(false);
    });

    test('default behavior (no opts) byte-equivalent to opts.bypassFilters === false', () => {
      writeFileSync(join(brainDir, '.gitignore'), 'dist/\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      const paths = ['dist/out.md', 'docs/guide.md', '__system__.md', 'script.ts'];
      for (const p of paths) {
        expect(filter.isExcluded(p)).toBe(filter.isExcluded(p, { bypassFilters: false }));
        expect(filter.isDirExcluded(p)).toBe(filter.isDirExcluded(p, { bypassFilters: false }));
        expect(filter.isPathIgnored(p)).toBe(filter.isPathIgnored(p, { bypassFilters: false }));
      }
    });
  });

  describe('singleDocRelPath (single-file scope, D3)', () => {
    test('isExcluded admits only the target doc; every sibling excluded', () => {
      writeFileSync(join(brainDir, 'notes.md'), '# notes');
      writeFileSync(join(brainDir, 'other.md'), '# other');
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });

      expect(filter.isExcluded('notes.md')).toBe(false);
      expect(filter.isExcluded('other.md')).toBe(true);
      expect(filter.isExcluded('sub/deep.md')).toBe(true);
    });

    test('isDirExcluded prunes every directory for a bare-basename target', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      expect(filter.isDirExcluded('sub')).toBe(true);
      expect(filter.isDirExcluded('sub/nested')).toBe(true);
    });

    test('isDirExcluded descends only the ancestor chain of a nested target', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'a/b/doc.md',
      });
      expect(filter.isDirExcluded('a')).toBe(false);
      expect(filter.isDirExcluded('a/b')).toBe(false);
      expect(filter.isDirExcluded('a/other')).toBe(true);
      expect(filter.isDirExcluded('other')).toBe(true);
      expect(filter.isExcluded('a/b/doc.md')).toBe(false);
      expect(filter.isExcluded('a/b/sibling.md')).toBe(true);
    });

    test('isPathIgnored is UNAFFECTED — referenced sibling assets still serve (STOP_IF)', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      expect(filter.isPathIgnored('sibling.png')).toBe(false);
      expect(filter.isPathIgnored('notes.md')).toBe(false);
      expect(filter.isPathIgnored('.git/config')).toBe(true);
      expect(filter.isPathIgnored('__system__.md')).toBe(false);
    });

    test('scope holds even under bypassFilters (single-file sidebar is hidden, but defense-in-depth)', () => {
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      expect(filter.isExcluded('other.md', { bypassFilters: true })).toBe(true);
      expect(filter.isExcluded('notes.md', { bypassFilters: true })).toBe(false);
      expect(filter.isDirExcluded('sub', { bypassFilters: true })).toBe(true);
    });

    test('split projectDir/contentDir (ephemeral shape) scopes correctly', async () => {
      const realParent = await mkdtemp(join(tmpdir(), 'content-filter-real-'));
      try {
        writeFileSync(join(realParent, 'notes.md'), '# notes');
        writeFileSync(join(realParent, 'secret.md'), '# secret');
        const filter = createContentFilter({
          projectDir: brainDir,
          contentDir: realParent,
          singleDocRelPath: 'notes.md',
        });
        expect(filter.isExcluded('notes.md')).toBe(false);
        expect(filter.isExcluded('secret.md')).toBe(true);
        expect(filter.isPathIgnored('sibling.png')).toBe(false);
      } finally {
        await rm(realParent, { recursive: true, force: true });
      }
    });

    test('async factory mirrors the sync single-file scope', async () => {
      writeFileSync(join(brainDir, 'notes.md'), '# notes');
      writeFileSync(join(brainDir, 'other.md'), '# other');
      const filter = await createContentFilterAsync({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'notes.md',
      });
      expect(filter.isExcluded('notes.md')).toBe(false);
      expect(filter.isExcluded('other.md')).toBe(true);
      expect(filter.isDirExcluded('sub')).toBe(true);
      expect(filter.isPathIgnored('sibling.png')).toBe(false);
    });
  });

  describe('descendant brains', () => {
    function seedTwoLevelFixture(): void {
      writeFileSync(join(brainDir, 'ancestor.md'), '# ancestor');
      mkdirSync(join(brainDir, 'notes'), { recursive: true });
      writeFileSync(join(brainDir, 'notes', 'own.md'), '# own');

      mkdirSync(join(brainDir, 'nested', '.openknowledge'), { recursive: true });
      writeFileSync(
        join(brainDir, 'nested', '.openknowledge', 'config.yml'),
        'appearance:\n  sidebar:\n    showHiddenFiles: false\n',
      );
      writeFileSync(join(brainDir, 'nested', 'inside.md'), '# inside');
      mkdirSync(join(brainDir, 'nested', 'deep'), { recursive: true });
      writeFileSync(join(brainDir, 'nested', 'deep', 'deeper.md'), '# deeper');

      mkdirSync(join(brainDir, 'rules', '.openknowledge', 'templates'), { recursive: true });
      writeFileSync(join(brainDir, 'rules', '.openknowledge', 'frontmatter.yml'), 'type: note\n');
      writeFileSync(
        join(brainDir, 'rules', '.openknowledge', 'templates', 'note.md'),
        '# template',
      );
      writeFileSync(join(brainDir, 'rules', 'ruled.md'), '# ruled');
    }

    test('excludes a descendant brain root and everything under it', () => {
      seedTwoLevelFixture();
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('nested')).toBe(true);
      expect(filter.isDirExcluded('nested/deep')).toBe(true);
      expect(filter.isExcluded('nested/inside.md')).toBe(true);
      expect(filter.isExcluded('nested/deep/deeper.md')).toBe(true);
      expect(filter.isExcluded('nested/.openknowledge/skills/demo/SKILL.md')).toBe(true);

      expect(filter.isExcluded('ancestor.md')).toBe(false);
      expect(filter.isExcluded('notes/own.md')).toBe(false);
      expect(filter.isDirExcluded('notes')).toBe(false);
    });

    test('a path the caller knows is a regular file is judged by the folders above it', () => {
      seedTwoLevelFixture();
      mkdirSync(join(brainDir, 'book.md', '.openknowledge'), { recursive: true });
      writeFileSync(join(brainDir, 'book.md', '.openknowledge', 'config.yml'), 'x: 1\n');
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isExcluded('nested/inside.md', { regularFile: true })).toBe(true);
      expect(filter.isExcluded('nested/deep/deeper.md', { regularFile: true })).toBe(true);
      expect(filter.isExcluded('notes/own.md', { regularFile: true })).toBe(false);
      expect(filter.isExcluded('ancestor.md', { regularFile: true })).toBe(false);
      expect(filter.isExcluded('book.md')).toBe(true);
    });

    test('a nested `.openknowledge` carrying only folder metadata is not a project', () => {
      seedTwoLevelFixture();
      const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('rules')).toBe(false);
      expect(filter.isExcluded('rules/ruled.md')).toBe(false);
      expect(filter.isExcluded('rules/.openknowledge/templates/note.md')).toBe(true);
    });

    test('single-file scope is unaffected — the one admitted doc stays admitted', () => {
      seedTwoLevelFixture();
      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: brainDir,
        singleDocRelPath: 'nested/inside.md',
      });

      expect(filter.isExcluded('nested/inside.md')).toBe(false);
      expect(filter.isDirExcluded('nested')).toBe(false);
    });

    test('detects the descendant root under a subfolder content dir', () => {
      mkdirSync(join(brainDir, 'content', 'docs', '.openknowledge'), { recursive: true });
      writeFileSync(join(brainDir, 'content', 'docs', '.openknowledge', 'config.yml'), 'x: 1\n');
      writeFileSync(join(brainDir, 'content', 'docs', 'inside.md'), '# inside');
      mkdirSync(join(brainDir, 'content', 'guides', '.openknowledge'), { recursive: true });
      writeFileSync(
        join(brainDir, 'content', 'guides', '.openknowledge', 'frontmatter.yml'),
        'icon: map\n',
      );
      writeFileSync(join(brainDir, 'content', 'guides', 'ruled.md'), '# ruled');

      const filter = createContentFilter({
        projectDir: brainDir,
        contentDir: join(brainDir, 'content'),
      });
      expect(filter.isDirExcluded('docs')).toBe(true);
      expect(filter.isExcluded('docs/inside.md')).toBe(true);
      expect(filter.isDirExcluded('guides')).toBe(false);
    });

    test('async factory mirrors the descendant-brain floor', async () => {
      seedTwoLevelFixture();
      const filter = await createContentFilterAsync({ projectDir: brainDir, contentDir: brainDir });

      expect(filter.isDirExcluded('nested')).toBe(true);
      expect(filter.isExcluded('nested/inside.md')).toBe(true);
      expect(filter.isExcluded('ancestor.md')).toBe(false);
      expect(filter.isDirExcluded('rules')).toBe(false);
      expect(filter.isExcluded('rules/ruled.md')).toBe(false);
    });
  });
});

describe('the standalone absolute floor', () => {
  let brainDir: string;

  const WITHHELD = [
    '.env',
    '.env.production',
    'nested/.env.local',
    'credentials',
    'deploy/.netrc',
    '.npmrc',
    '.pgpass',
    '.git-credentials',
    'keys/id_rsa',
    'keys/id_ed25519.pub',
    'keys/id_ecdsa',
    'keys/id_dsa',
    'certs/server.pem',
    'certs/server.key',
    'certs/bundle.p12',
    'certs/bundle.pfx',
    'certs/store.keystore',
    'certs/store.jks',
    'certs/putty.ppk',
    '.ssh/known_hosts',
    'home/.aws/config',
    'home/.gnupg/pubring.kbx',
    'home/.kube/config',
    'home/.docker/config.json',
    '.git/config',
    'node_modules/pkg/readme.md',
    '.ok/config.yml',
    '.openknowledge/state.json',
    '.open-knowledge/state.json',
    '.DS_Store',
    'docs/.DS_Store',
    'docs/Thumbs.db',
    'docs/~$Report.docx',
    'docs/._guide.md',
    'scratch.tmp',
    '.openknowledge/skills/demo/.git/config',
    '.openknowledge/skills/demo/node_modules/p/index.js',
    '.openknowledge/skills/demo/.DS_Store',
  ] as const;

  const ADMITTED = [
    'docs/guide.md',
    'docs/photo.png',
    'README.md',
    '.gitignore',
    '.env.example',
    'docs/a~$b.md',
    '.openknowledge/skills/demo/SKILL.md',
  ] as const;

  beforeEach(async () => {
    brainDir = await mkdtemp(join(tmpdir(), 'ok-floor-'));
  });

  afterEach(async () => {
    await rm(brainDir, { recursive: true, force: true });
  });

  test('withholds every class the instance floor withholds', () => {
    for (const path of WITHHELD) {
      expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=true`);
    }
  });

  test('admits ordinary content and skills', () => {
    for (const path of ADMITTED) {
      expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=false`);
    }
  });

  test('answers exactly what a real filter answers with the configurable rules bypassed', () => {
    const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

    for (const path of [...WITHHELD, ...ADMITTED]) {
      const instance = filter.isPathIgnored(path, { bypassFilters: true });
      expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=${instance}`);
    }
  });
});

describe('isOpenKnowledgeSidecarPath', () => {
  test('covers every path inside an .openknowledge directory', () => {
    const sidecar = [
      '.openknowledge/config.yml',
      '.openknowledge/skills/example/SKILL.md',
      '.openknowledge/skills/example/logo.png',
      'blogs/.openknowledge/frontmatter.yml',
      'blogs/.Open-Knowledge/notes.md',
      'blogs/.openknowledge/templates/drafts/idea.md',
      'blogs/.openknowledge/templates/cover.png',
      '.openknowledge/templates/daily.md',
      'blogs/.openknowledge/templates/blog.md',
    ];
    const content = ['blogs/post.md', 'okay/.okay/note.md', '.agents/skills/example/SKILL.md'];
    expect(sidecar.filter((relPath) => !isOpenKnowledgeSidecarPath(relPath))).toEqual([]);
    expect(content.filter(isOpenKnowledgeSidecarPath)).toEqual([]);
  });

  test('treats everything under a retired .ok directory as a sidecar, templates included', () => {
    const retired = [
      '.ok/config.yml',
      '.ok/templates/daily.md',
      'blogs/.ok/templates/blog.md',
      'blogs/.OK/notes.md',
    ];
    expect(retired.filter((relPath) => !isOpenKnowledgeSidecarPath(relPath))).toEqual([]);
  });
});

describe('isPathWithheldFromReads', () => {
  const SECRETS = [
    '.env',
    '.env.local',
    'deploy/credentials',
    'home/.netrc',
    'keys/id_rsa',
    'keys/id_ed25519.pub',
    'certs/server.pem',
    'certs/server.key',
    'bundle/client.p12',
    'home/.ssh/known_hosts',
    'home/.aws/config',
    'home/.gnupg/pubring.kbx',
    'home/.kube/config',
    'home/.docker/config.json',
  ];

  const READABLE = [
    'notes/plan.md',
    '.openknowledge/config.yml',
    '.openknowledge/local/server.lock',
    '.openknowledge/skills/discovery/SKILL.md',
    '.DS_Store',
    '.claude/skills/demo/SKILL.md',
  ];

  const VCS_AND_DEPENDENCY_TREES = [
    '.git/HEAD',
    '.git/config',
    'node_modules/pkg/readme.md',
    '.openknowledge/skills/demo/.git/config',
    '.openknowledge/skills/demo/node_modules/p/index.js',
    '.claude/skills/demo/.git/config',
  ];

  const VCS_AND_DEPENDENCY_TREE_CASE_VARIANTS = [
    '.GIT/config',
    '.Git/config',
    '.gIt/HEAD',
    'NODE_MODULES/pkg/readme.md',
    'Node_Modules/pkg/readme.md',
    '.openknowledge/skills/demo/.GIT/config',
    '.claude/skills/demo/.Git/config',
  ];

  const CASE_FOLDING_VARIANTS = [
    'node_moduleſ/pkg/notes.txt',
    'NODE_MODULEſ/pkg/notes.txt',
    '.ſsh/id_rſa',
    '.ßh/authorized_keys',
    '.ẞh/config',
    '.pgpaẞ',
    '.pgpaß',
    'certs/app.keyﬅore',
    'certs/app.keyﬆore',
    '.openknowledge/skills/demo/node_moduleſ/p/index.js',
  ];

  test('refuses secret-bearing files and directory segments', () => {
    for (const path of SECRETS) {
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=true`);
    }
  });

  test('admits everything the read-only viewer is meant to show, including the reserved .openknowledge tree', () => {
    for (const path of READABLE) {
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=false`);
    }
  });

  test('refuses a VCS or dependency tree wherever it sits, including inside a skill', () => {
    for (const path of VCS_AND_DEPENDENCY_TREES) {
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=true`);
    }
  });

  test('refuses every case variant a case-insensitive volume resolves to the same directory', () => {
    for (const path of VCS_AND_DEPENDENCY_TREE_CASE_VARIANTS) {
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=true`);
    }
  });

  test('refuses the spellings a case-insensitive volume folds rather than merely lowercases', () => {
    for (const path of CASE_FOLDING_VARIANTS) {
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=true`);
    }
  });

  test.each([
    '.git./config',
    'GIT~1/config',
    '.git::$INDEX_ALLOCATION/config',
    'node_modules./pkg/readme.md',
    'NODE_M~1/pkg/readme.md',
  ])('refuses %j, a name Windows or git resolves to a VCS or dependency folder', (path) => {
    expect(isPathWithheldFromReads(path)).toBe(true);
  });

  test.each(['ENV~1', '.env::$DATA', 'SSH~1/config', '.npmrc::$DATA', 'CREDEN~1', 'ENVPRO~1.LOC'])(
    'refuses %j, a name Windows resolves to a credentials file or folder',
    (path) => {
      expect(isPathWithheldFromReads(path)).toBe(true);
    },
  );

  test('a folded spelling reaches the content floor too, not just the read floor', () => {
    for (const path of ['.pgpaẞ', '.ẞh/config', '.ſsh/id_rſa', 'certs/app.keyﬅore']) {
      expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=true`);
    }
  });

  test('both floors withhold a VCS or dependency directory in any case (PRD-8700)', () => {
    for (const path of [
      'NODE_MODULES/pkg/data.json',
      '.openknowledge/skills/demo/.GIT/logo.svg',
      'node_modules/pkg/data.json',
      '.git/logo.svg',
    ]) {
      expect(`reads:${path}=${isPathWithheldFromReads(path)}`).toBe(`reads:${path}=true`);
      expect(`content:${path}=${isPathAlwaysWithheld(path)}`).toBe(`content:${path}=true`);
    }
  });

  test('every VCS or dependency directory reaches both floors, in its own spelling and folded', () => {
    for (const dir of VCS_AND_DEPENDENCY_DIRS) {
      const own = `${dir}/probe.txt`;
      const upper = `${dir.toUpperCase()}/probe.txt`;
      expect(`reads:${own}=${isPathWithheldFromReads(own)}`).toBe(`reads:${own}=true`);
      expect(`reads:${upper}=${isPathWithheldFromReads(upper)}`).toBe(`reads:${upper}=true`);
      expect(`content:${own}=${isPathAlwaysWithheld(own)}`).toBe(`content:${own}=true`);
    }
  });

  test('is narrower than the content floor, which also withholds the .openknowledge tree and OS artifacts', () => {
    const withheldFromContentButReadable = [
      '.openknowledge/config.yml',
      '.openknowledge/local/server.lock',
      '.DS_Store',
    ];
    for (const path of withheldFromContentButReadable) {
      expect(`${path}=${isPathAlwaysWithheld(path)}`).toBe(`${path}=true`);
      expect(`${path}=${isPathWithheldFromReads(path)}`).toBe(`${path}=false`);
    }
  });
});

describe('isNeverSyncedInboundPath', () => {
  test.each([
    ['a trailing space on the skills folder', '.claude/skills /x/run.sh'],
    ['an ignorable character in the skills folder', '.claude/skills\u200c/x/run.sh'],
    ['an ignorable character in an agent skills folder', '.agents/skills\u200d/x/payload.sh'],
    ['a short name of a never-synced folder inside a skill', '.claude/skills/x/NODE_M~1/a.js'],
    ['a short name of an agent folder', 'CLAUDE~1/settings.json'],
  ])('withholds a cloud path with %s, which a folded spelling must never admit', (_label, path) => {
    expect(isNeverSyncedInboundPath(path)).toBe(true);
  });

  test.each(['.claude/skills/x/run.sh', '.agents/skills/x/payload.sh', 'scripts/ok.sh'])(
    'admits %j, which the never-synced floor carves out or never covers',
    (path) => {
      expect(isNeverSyncedInboundPath(path)).toBe(false);
    },
  );
});

describe('isNeverSyncedInboundFolder', () => {
  test.each(['._stash', 'notes/._stash', '~$drafts', 'notes/scratch.tmp', '.DS_Store'])(
    'admits a folder named like a built-in skip file, %j, and the page inside it',
    (folder) => {
      expect(isNeverSyncedInboundPath(folder)).toBe(true);
      expect(isNeverSyncedInboundFolder(folder)).toBe(false);
      expect(isNeverSyncedInboundPath(`${folder}/page.md`)).toBe(false);
    },
  );

  test.each(['node_modules', 'notes/node_modules', 'NODE_M~1', '.claude/skills/x/node_modules'])(
    'withholds the never-synced folder %j',
    (folder) => {
      expect(isNeverSyncedInboundFolder(folder)).toBe(true);
    },
  );
});

describe('isLocalOnlyViewPath', () => {
  test.each([
    '.git',
    '.git/HEAD',
    '.git/objects/ab/cdef',
    '.claude',
    '.claude/settings.json',
    '.claude/Library/notes.md',
    '.claude/worktrees/feature/README.md',
    '.agents/commands/review.md',
    '.cursor/mcp.json',
    '.openknowledge/config.yml',
    '.ok',
    '.worktrees/feature/docs/handoff.md',
    '.env',
    'apps/web/.env.local',
    'packages/core/.git',
  ])('shows %j, a dot path that never syncs, from the disk', (path) => {
    expect(isLocalOnlyViewPath(path)).toBe(true);
  });

  test.each([
    ['dependencies', 'node_modules'],
    ['dependencies inside a dot folder', '.claude/node_modules/x/index.js'],
    ['dot build output', '.next'],
    ['dot build output in a package', 'apps/web/.next/server.js'],
    ['a dot virtualenv', '.venv/bin/python'],
    ['a dot cache', '.cache/x'],
    ['an OS junk file', '.DS_Store'],
    ['an OS junk file inside a dot folder', '.git/.DS_Store'],
    ['a path with no dot segment', 'notes/plan.md'],
    ['a dot folder sync already stores', '.github/workflows/ci.yml'],
    ['a dot file sync already stores', '.gitignore'],
    ['a skill sync already stores', '.claude/skills/review/SKILL.md'],
  ])('leaves out %s (%j)', (_label, path) => {
    expect(isLocalOnlyViewPath(path)).toBe(false);
  });
});

test('an explicit policy error message takes precedence while preserving the native cause', () => {
  const cause = Object.assign(new Error('SYNTHETIC_PRIVATE_NATIVE_POLICY_MESSAGE'), {
    code: 'EACCES',
    path: '/synthetic/private/policy',
  });
  const error = new IgnoreFileReadError('Policy read failed', cause);
  expect(error.message).toBe('Policy read failed');
  expect(error.cause).toBe(cause);
  expect(error).toMatchObject({ code: 'EACCES', path: '/synthetic/private/policy' });
});
