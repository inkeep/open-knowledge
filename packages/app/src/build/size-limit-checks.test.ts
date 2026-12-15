import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from 'vite';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BUILD_MANIFEST_PATH,
  collectStartupFiles,
  readBuildManifest,
  type SizeLimits,
  STARTUP_CHECK_NAME,
  sizeLimitChecks,
} from './size-limit-checks.ts';

const manifest: Manifest = {
  'index.html': {
    file: 'assets/index-a1.js',
    isEntry: true,
    imports: ['_react-b2.js', 'src/App.tsx'],
    dynamicImports: ['src/lazy/ReviewDialog.tsx'],
  },
  '_react-b2.js': { file: 'assets/react-b2.js' },
  'src/App.tsx': {
    file: 'assets/App-c3.js',
    imports: ['_react-b2.js', '_editor-d4.js'],
    dynamicImports: ['src/lazy/Excalidraw.tsx'],
  },
  '_editor-d4.js': { file: 'assets/editor-d4.js', imports: ['_react-b2.js'] },
  'src/lazy/ReviewDialog.tsx': {
    file: 'assets/ReviewDialog-e5.js',
    imports: ['_react-b2.js', '_lint-f6.js'],
  },
  '_lint-f6.js': { file: 'assets/lint-f6.js' },
  'src/lazy/Excalidraw.tsx': { file: 'assets/Excalidraw-g7.js' },
  'uninstall.html': { file: 'assets/uninstall-h8.js', isEntry: true, imports: ['_react-b2.js'] },
};

const limits = { startup: '3 MB', allChunks: '12 MB', css: '59 kB' };

describe('collectStartupFiles', () => {
  test('returns the entry chunk and its transitive static imports, sorted and deduplicated', () => {
    expect(collectStartupFiles(manifest, 'index.html')).toEqual([
      'assets/App-c3.js',
      'assets/editor-d4.js',
      'assets/index-a1.js',
      'assets/react-b2.js',
    ]);
  });

  test('leaves out dynamic imports and what only they import', () => {
    const startup = collectStartupFiles(manifest, 'index.html');
    expect(startup).not.toContain('assets/ReviewDialog-e5.js');
    expect(startup).not.toContain('assets/lint-f6.js');
    expect(startup).not.toContain('assets/Excalidraw-g7.js');
  });

  test('a static import of a chunk that was dynamic-only pulls it and its imports into startup', () => {
    const regressed: Manifest = {
      ...manifest,
      'src/App.tsx': {
        ...manifest['src/App.tsx'],
        imports: [...(manifest['src/App.tsx']?.imports ?? []), 'src/lazy/ReviewDialog.tsx'],
      },
    };
    expect(collectStartupFiles(regressed, 'index.html')).toEqual([
      'assets/App-c3.js',
      'assets/ReviewDialog-e5.js',
      'assets/editor-d4.js',
      'assets/index-a1.js',
      'assets/lint-f6.js',
      'assets/react-b2.js',
    ]);
  });

  test('leaves out the other HTML entry', () => {
    expect(collectStartupFiles(manifest, 'index.html')).not.toContain('assets/uninstall-h8.js');
    expect(collectStartupFiles(manifest, 'uninstall.html')).toEqual([
      'assets/react-b2.js',
      'assets/uninstall-h8.js',
    ]);
  });

  test('terminates on import cycles', () => {
    const cyclic: Manifest = {
      'index.html': { file: 'a.js', isEntry: true, imports: ['_b.js'] },
      '_b.js': { file: 'b.js', imports: ['index.html'] },
    };
    expect(collectStartupFiles(cyclic, 'index.html')).toEqual(['a.js', 'b.js']);
  });

  test('refuses an entry key the manifest does not have, naming the entries it has', () => {
    expect(() => collectStartupFiles(manifest, 'main.html')).toThrow(
      'main.html is not a key of the Vite build manifest. Its entries are: index.html, uninstall.html.',
    );
  });

  test('refuses a static import the manifest does not describe', () => {
    const dangling: Manifest = {
      'index.html': { file: 'a.js', isEntry: true, imports: ['_missing.js'] },
    };
    expect(() => collectStartupFiles(dangling, 'index.html')).toThrow(
      '_missing.js is statically imported at startup but is not a key of the Vite build manifest.',
    );
  });
});

describe('sizeLimitChecks', () => {
  const appDirs: string[] = [];

  function appDirWith(files: Record<string, string>): string {
    const appDir = mkdtempSync(join(tmpdir(), 'ok-size-limit-checks-'));
    appDirs.push(appDir);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(appDir, path, '..'), { recursive: true });
      writeFileSync(join(appDir, path), content);
    }
    return appDir;
  }

  function distFiles(manifestToWrite: Manifest): Record<string, string> {
    return Object.fromEntries([
      [BUILD_MANIFEST_PATH, JSON.stringify(manifestToWrite)],
      ...Object.values(manifestToWrite).map((chunk) => [`dist/${chunk.file}`, '']),
    ]);
  }

  afterEach(() => {
    for (const appDir of appDirs.splice(0)) rmSync(appDir, { recursive: true, force: true });
  });

  test('measures the startup closure as exact dist paths, then the combined and CSS globs', () => {
    const checks = sizeLimitChecks(appDirWith(distFiles(manifest)), limits);
    expect(checks).toEqual([
      {
        name: STARTUP_CHECK_NAME,
        path: [
          'dist/assets/App-c3.js',
          'dist/assets/editor-d4.js',
          'dist/assets/index-a1.js',
          'dist/assets/react-b2.js',
        ],
        limit: '3 MB',
        gzip: true,
      },
      {
        name: 'all JS chunks combined (gzipped)',
        path: 'dist/assets/*.js',
        limit: '12 MB',
        gzip: true,
      },
      {
        name: 'main CSS (gzipped)',
        path: 'dist/assets/index-*.css',
        limit: '59 kB',
        gzip: true,
      },
    ]);
  });

  test('refuses to run without a build manifest and says how to produce one', () => {
    const appDir = appDirWith({ 'dist/assets/index-a1.js': '' });
    expect(() => sizeLimitChecks(appDir, limits)).toThrow(
      `${join(appDir, BUILD_MANIFEST_PATH)} is missing. Build the app first`,
    );
  });

  test('refuses a manifest that names a startup file dist/ does not hold', () => {
    const files = distFiles(manifest);
    delete files['dist/assets/editor-d4.js'];
    expect(() => sizeLimitChecks(appDirWith(files), limits)).toThrow(
      'dist/.vite/manifest.json names 1 startup file(s) that are not in dist/: dist/assets/editor-d4.js.',
    );
  });

  test('refuses a limit that is missing or is not a size, before it reads the build', () => {
    const appDir = appDirWith({});
    const limits = { startup: '3.40 MB', allChunks: '12.35 MB', css: '59 kB' };
    expect(() =>
      sizeLimitChecks(appDir, { ...limits, startup: undefined } as unknown as SizeLimits),
    ).toThrow("limits.startup must be a size such as '3.40 MB', got undefined");
    expect(() => sizeLimitChecks(appDir, { ...limits, css: '59' })).toThrow(
      'limits.css must be a size such as \'3.40 MB\', got "59"',
    );
  });

  test('readBuildManifest parses the file at the manifest path', () => {
    expect(readBuildManifest(appDirWith(distFiles(manifest)))).toEqual(manifest);
  });
});
