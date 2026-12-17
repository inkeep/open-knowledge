import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { listingEntryPath, readBrainListing } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { awaitFileWatcherIndexed, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-show-all-')));

  writeFileSync(join(contentDir, 'README.md'), '# Readme\n');
  mkdirSync(join(contentDir, 'docs'), { recursive: true });
  writeFileSync(join(contentDir, 'docs', 'guide.md'), '# Guide\n');

  writeFileSync(join(contentDir, '.gitignore'), 'secrets/\nbuild/\n*.log\n');
  mkdirSync(join(contentDir, 'secrets'), { recursive: true });
  writeFileSync(join(contentDir, 'secrets', 'api-key.md'), 'sk-test\n');
  mkdirSync(join(contentDir, 'build'), { recursive: true });
  writeFileSync(join(contentDir, 'build', 'compiled.md'), '# Compiled\n');
  writeFileSync(join(contentDir, 'debug.log'), 'debug output\n');

  mkdirSync(join(contentDir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(contentDir, 'node_modules', 'pkg', 'README.md'), '# Pkg\n');
  mkdirSync(join(contentDir, '.git'), { recursive: true });
  writeFileSync(join(contentDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(contentDir, '.openknowledge'), { recursive: true });
  writeFileSync(join(contentDir, '.openknowledge', 'config.yml'), '');

  writeFileSync(join(contentDir, 'package.json'), '{"name":"test"}\n');
  mkdirSync(join(contentDir, 'src'), { recursive: true });
  writeFileSync(join(contentDir, 'src', 'index.ts'), 'export {}\n');
  writeFileSync(join(contentDir, 'analysis.py'), 'print("hi")\n');

  writeFileSync(join(contentDir, 'LICENSE'), 'MIT\n');

  writeFileSync(join(contentDir, '__system__.md'), '# Should not leak\n');

  server = await createTestServer({ contentDir, keepContentDir: false });
  await awaitFileWatcherIndexed(server, 'README.md');
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('brain listing', () => {
  test('the listing leaves out .gitignored files and skip-dir markdown', async () => {
    const body = await readBrainListing(server.port, {});

    const documentPaths = body.items
      .filter((e) => e.kind === 'document')
      .map((e) => e.documentPath);

    expect(documentPaths).toContain('README.md');
    expect(documentPaths).toContain('docs/guide.md');

    expect(documentPaths).not.toContain('secrets/api-key.md');
    expect(documentPaths).not.toContain('build/compiled.md');

    expect(documentPaths).not.toContain('node_modules/pkg/README.md');
  });

  test('the listing names non-md text and code files as the text documents the brain holds', async () => {
    const body = await readBrainListing(server.port, {});

    const listedAs = (path: string) => {
      const entry = body.items.find((e) => e.path === path || e.documentPath === path);
      if (entry === undefined) return undefined;
      return entry.kind === 'document'
        ? { kind: entry.kind, docExt: entry.docExt }
        : { kind: entry.kind, assetExt: entry.assetExt };
    };
    for (const path of ['package.json', 'src/index.ts', 'analysis.py', 'LICENSE', '.gitignore']) {
      expect(listedAs(path), path).toEqual({ kind: 'document', docExt: '' });
    }
  });

  test('the listing names content folders and leaves out ignored folders and the always-skip floor (.git / node_modules / .openknowledge)', async () => {
    const body = await readBrainListing(server.port, {});

    const folderPaths = body.items.filter((e) => e.kind === 'folder').map((e) => e.path);

    expect(folderPaths).toContain('docs');
    expect(folderPaths).toContain('src');
    expect(folderPaths).not.toContain('secrets');
    expect(folderPaths).not.toContain('build');

    expect(folderPaths).not.toContain('node_modules');
    expect(folderPaths).not.toContain('node_modules/pkg');
    expect(folderPaths).not.toContain('.git');
    expect(folderPaths).not.toContain('.openknowledge');
  });

  test('the system document stays hidden in the listing', async () => {
    const body = await readBrainListing(server.port, {});

    const documentPaths = body.items
      .filter((e) => e.kind === 'document')
      .map((e) => e.documentPath);
    expect(documentPaths).not.toContain('__system__');
    expect(documentPaths).toContain('__system__.md');

    for (const entry of body.items) {
      const ref = listingEntryPath(entry);
      expect(ref).not.toBe('__system__');
    }
  });
});
