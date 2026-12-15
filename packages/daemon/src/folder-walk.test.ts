import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { NAME_ONLY_SCOPE } from '@inkeep/openknowledge-core/route-admit';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Lane } from './asset-model.ts';
import { toPosix } from './folder-escape.ts';
import {
  createFolderRouter,
  createFolderScope,
  type FolderScope,
  mayAdmitFile,
  mayReadFile,
  scopedRouter,
} from './folder-scope.ts';
import { walkFolder } from './folder-walk.ts';
import {
  type FolderWatcherConfig,
  type FolderWatcherHandle,
  startFolderWatcher,
} from './folder-watcher.ts';
import { createLaneRouter, type LaneRouter, nameRouter } from './lane.ts';

const TREE = [
  'notes/page.md',
  'data/table.csv',
  'site/index.htm',
  'site/index.html',
  'config/app.json',
  'pnpm.lock',
  'art/logo.svg',
  'config/app.toml',
  'data/table.tsv',
  'notes/todo.txt',
  'feeds/rss.xml',
  'config/app.yaml',
  'config/app.yml',
  'images/photo.png',
  'bin/setup.exe',
  'LICENSE',
  'secrets/.envrc',
  'keys/id_rsa',
];

const EXPECTED_DOCUMENTS = [
  'LICENSE',
  'config/app.json',
  'config/app.toml',
  'config/app.yaml',
  'config/app.yml',
  'data/table.csv',
  'data/table.tsv',
  'feeds/rss.xml',
  'notes/page.md',
  'notes/todo.txt',
  'pnpm.lock',
  'site/index.htm',
  'site/index.html',
];

const EXPECTED_ASSETS = ['art/logo.svg', 'bin/setup.exe', 'images/photo.png'];

const EXPECTED_OUT_OF_SCOPE = ['keys/id_rsa', 'secrets/.envrc'];

const EXPECTED_SECRET_SKIPS = EXPECTED_OUT_OF_SCOPE.map((relPath) => ({
  relPath,
  reason: 'secret-floor',
}));

const OPEN_SCOPE: FolderScope = {
  isDirExcluded: () => false,
  isIgnoredByRules: () => false,
  admits: ({ lane }) => lane !== 'out-of-scope',
};

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs)
      throw new Error('waitFor: condition not met within timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const PROBE_PREFIX = 'watch-probe-';

async function startReadyWatcher(config: FolderWatcherConfig): Promise<FolderWatcherHandle> {
  let ready = false;
  const isProbe = (relPath: string) => relPath.startsWith(PROBE_PREFIX);
  const handle = await startFolderWatcher({
    ...config,
    router: {
      route: (relPath) =>
        isProbe(relPath) ? nameRouter.route(relPath) : config.router.route(relPath),
    },
    onBatch: (batch) => {
      const own = batch.filter((event) => !isProbe(event.relPath));
      return own.length > 0 ? config.onBatch(own) : undefined;
    },
    onAssetTouch: (relPaths, unlinked) => {
      if (relPaths.some(isProbe)) ready = true;
      const own = relPaths.filter((relPath) => !isProbe(relPath));
      if (own.length > 0)
        config.onAssetTouch(
          own,
          unlinked.filter((relPath) => !isProbe(relPath)),
        );
    },
  });
  for (let attempt = 0; !ready; attempt++) {
    if (attempt === 50) {
      await handle.close();
      throw new Error('the watcher never reported a probe write');
    }
    const probe = join(config.folder, `${PROBE_PREFIX}${attempt}.png`);
    writeFileSync(probe, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const deadline = Date.now() + 500;
    while (!ready && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    rmSync(probe, { force: true });
  }
  return handle;
}

function writeTree(root: string): void {
  for (const relPath of TREE) {
    mkdirSync(dirname(join(root, relPath)), { recursive: true });
    writeFileSync(join(root, relPath), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  }
}

describe('lane routing symmetry between the watcher and the walk', () => {
  let folder: string;
  let handle: FolderWatcherHandle | null;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-walk-')));
    handle = null;
  });

  afterEach(async () => {
    await handle?.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a wide directory walk lets another event-loop task run before enumeration finishes', async () => {
    for (let index = 0; index < 256; index++)
      writeFileSync(join(folder, `page-${index}.md`), '# Synthetic page\n');
    let routed = 0;
    let observed = 0;
    let pending: ReturnType<typeof setImmediate> | undefined;
    try {
      const walk = await walkFolder(
        folder,
        {
          route: (path) => {
            routed++;
            pending ??= setImmediate(() => {
              observed = routed;
            });
            return nameRouter.route(path);
          },
        },
        OPEN_SCOPE,
      );
      expect(walk.document).toHaveLength(256);
      expect(observed).toBeGreaterThan(0);
      expect(observed).toBeLessThan(256);
    } finally {
      if (pending !== undefined) clearImmediate(pending);
    }
  });

  test('files created after the watcher starts land in the same lane the walk assigns', async () => {
    const outOfScopeSeen = new Set<string>();
    const recordingRouter: LaneRouter = {
      route: (relPath) => {
        const routed = nameRouter.route(relPath);
        if (routed.lane === 'out-of-scope') outOfScopeSeen.add(relPath);
        return routed;
      },
    };
    const watchedDocuments = new Set<string>();
    const watchedAssets = new Set<string>();
    handle = await startReadyWatcher({
      folder,
      router: recordingRouter,
      onBatch: (batch) => {
        for (const event of batch) {
          if (event.kind === 'add' || event.kind === 'change') watchedDocuments.add(event.relPath);
        }
      },
      onAssetTouch: (relPaths) => {
        for (const relPath of relPaths) watchedAssets.add(relPath);
      },
    });

    writeTree(folder);
    await waitFor(
      () =>
        watchedDocuments.size === EXPECTED_DOCUMENTS.length &&
        watchedAssets.size === EXPECTED_ASSETS.length &&
        outOfScopeSeen.size === EXPECTED_OUT_OF_SCOPE.length,
    );

    expect([...watchedDocuments].sort()).toEqual(EXPECTED_DOCUMENTS);
    expect([...watchedAssets].sort()).toEqual(EXPECTED_ASSETS);
    expect([...outOfScopeSeen].sort()).toEqual(EXPECTED_OUT_OF_SCOPE);

    expect(await walkFolder(folder, nameRouter, OPEN_SCOPE)).toEqual({
      document: EXPECTED_DOCUMENTS,
      asset: EXPECTED_ASSETS,
      links: [],
      skipped: EXPECTED_SECRET_SKIPS,
      outOfScope: EXPECTED_OUT_OF_SCOPE.length,
      entryFailures: [],
      unlisted: [],
    });
  });

  test.skipIf(process.platform === 'win32')(
    'a backslash in a file name is part of the name for the watcher and the walk, on a disk whose paths use slashes',
    async () => {
      const watchedAssets = new Set<string>();
      handle = await startReadyWatcher({
        folder,
        router: nameRouter,
        onBatch: () => {},
        onAssetTouch: (relPaths) => {
          for (const relPath of relPaths) watchedAssets.add(relPath);
        },
      });
      mkdirSync(join(folder, 'docs'));
      writeFileSync(join(folder, 'docs', 'c\\d.bin'), 'backslash\n');
      await waitFor(() => watchedAssets.size > 0);

      expect([...watchedAssets]).toEqual(['docs/c\\d.bin']);
      expect((await walkFolder(folder, nameRouter, OPEN_SCOPE)).asset).toEqual(['docs/c\\d.bin']);
    },
  );

  test('staging copies named by the shared atomic temp rule are routed out of scope by the watcher and the walk, and a folder with such a name still syncs', async () => {
    const routed = new Map<string, Lane>();
    const recordingRouter: LaneRouter = {
      route: (relPath) => {
        const result = nameRouter.route(relPath);
        routed.set(relPath, result.lane);
        return result;
      },
    };
    const watchedAssets = new Set<string>();
    handle = await startReadyWatcher({
      folder,
      router: recordingRouter,
      onBatch: () => undefined,
      onAssetTouch: (relPaths) => {
        for (const relPath of relPaths) watchedAssets.add(relPath);
      },
    });

    const stagingDir = toPosix(relative(folder, atomicTempPath(join(folder, 'stash'))));
    mkdirSync(join(folder, 'images'), { recursive: true });
    mkdirSync(join(folder, stagingDir));
    const staging = [
      atomicTempPath(join(folder, 'images/photo.png')),
      atomicTempPath(join(folder, 'images/.upload')),
    ].map((absPath) => toPosix(relative(folder, absPath)));
    for (const relPath of staging) {
      writeFileSync(join(folder, relPath), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    const inside = `${stagingDir}/inner.png`;
    for (const relPath of ['images/real.png', inside]) {
      writeFileSync(join(folder, relPath), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    await waitFor(
      () => watchedAssets.size === 2 && staging.every((relPath) => routed.has(relPath)),
    );

    expect([...watchedAssets].sort()).toEqual([inside, 'images/real.png'].sort());
    expect(staging.map((relPath) => routed.get(relPath))).toEqual(['out-of-scope', 'out-of-scope']);
    routed.clear();
    expect(await walkFolder(folder, recordingRouter, OPEN_SCOPE)).toEqual({
      document: [],
      asset: [inside, 'images/real.png'].sort(),
      links: [],
      skipped: [],
      outOfScope: 2,
      entryFailures: [],
      unlisted: [],
    });
    expect(staging.map((relPath) => routed.get(relPath))).toEqual(['out-of-scope', 'out-of-scope']);
  });

  test('macOS AppleDouble sidecars are routed out of scope by the watcher and the walk in both lanes, and a folder named like one still syncs', async () => {
    const sidecars = ['images/._photo.png', 'notes/._page.md'];
    const claimedSidecar = createLaneRouter({
      scope: {
        ...NAME_ONLY_SCOPE,
        claimedRoute: (relPath) => (relPath === 'images/._photo.png' ? 'file' : undefined),
      },
    });
    const routed = new Map<string, Lane>();
    const recordingRouter: LaneRouter = {
      route: (relPath) => {
        const result = claimedSidecar.route(relPath);
        routed.set(relPath, result.lane);
        return result;
      },
    };
    const watchedDocuments = new Set<string>();
    const watchedAssets = new Set<string>();
    handle = await startReadyWatcher({
      folder,
      router: recordingRouter,
      onBatch: (batch) => {
        for (const event of batch) {
          if (event.kind === 'add' || event.kind === 'change') watchedDocuments.add(event.relPath);
        }
      },
      onAssetTouch: (relPaths) => {
        for (const relPath of relPaths) watchedAssets.add(relPath);
      },
    });

    for (const dir of ['images', 'notes', '._stash']) mkdirSync(join(folder, dir));
    const real = ['images/photo.png', 'notes/page.md', '._stash/inner.png'];
    for (const relPath of [...real, ...sidecars]) {
      writeFileSync(join(folder, relPath), Buffer.from([0x00, 0x05, 0x16, 0x07]));
    }
    await waitFor(
      () =>
        watchedAssets.size === 2 &&
        watchedDocuments.size === 1 &&
        sidecars.every((relPath) => routed.has(relPath)),
    );

    expect([...watchedAssets].sort()).toEqual(['._stash/inner.png', 'images/photo.png']);
    expect([...watchedDocuments]).toEqual(['notes/page.md']);
    expect(sidecars.map((relPath) => routed.get(relPath))).toEqual([
      'out-of-scope',
      'out-of-scope',
    ]);
    routed.clear();
    expect(await walkFolder(folder, recordingRouter, OPEN_SCOPE)).toEqual({
      document: ['notes/page.md'],
      asset: ['._stash/inner.png', 'images/photo.png'],
      links: [],
      skipped: [],
      outOfScope: 2,
      entryFailures: [],
      unlisted: [],
    });
    expect(sidecars.map((relPath) => routed.get(relPath))).toEqual([
      'out-of-scope',
      'out-of-scope',
    ]);
  });

  test('the watcher and the walk keep the .openknowledge state, former folder templates included, out of both lanes', async () => {
    const tree: Record<string, string | Buffer> = {
      '.openknowledge/skills/example/SKILL.md': '---\nname: example\ndescription: Example\n---\n',
      '.openknowledge/skills/example/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      'blogs/.openknowledge/templates/blog.md': '# Blog post template\n',
      'blogs/post.md': '# A post\n',
    };
    const scope = createFolderScope(folder);
    const scoped = scopedRouter(nameRouter, scope);
    const routed = new Map<string, Lane>();
    const refused = new Set<string>();
    const documents = new Set<string>();
    const assets = new Set<string>();
    handle = await startReadyWatcher({
      folder,
      router: {
        route: (relPath) => {
          const result = scoped.route(relPath);
          routed.set(relPath, result.lane);
          return result;
        },
      },
      onBatch: (batch) => {
        for (const event of batch) {
          if (event.kind === 'add' || event.kind === 'change') documents.add(event.relPath);
        }
      },
      onAssetTouch: (relPaths) => {
        for (const relPath of relPaths) assets.add(relPath);
      },
      ignored: (relPath, _absPath, isDirectory) => {
        if (isDirectory === null) return false;
        if (isDirectory) return scope.isDirExcluded(relPath);
        const ignore = !mayAdmitFile(scope, relPath);
        if (ignore) refused.add(relPath);
        return ignore;
      },
    });

    for (const [relPath, body] of Object.entries(tree)) {
      mkdirSync(dirname(join(folder, relPath)), { recursive: true });
      writeFileSync(join(folder, relPath), body);
    }
    await waitFor(
      () =>
        Object.keys(tree)
          .filter((relPath) => !relPath.startsWith('blogs/.openknowledge/'))
          .every((relPath) => routed.has(relPath) || refused.has(relPath)) &&
        documents.has('blogs/post.md'),
    );

    expect([...documents].sort()).toEqual(['blogs/post.md']);
    expect([...assets]).toEqual([]);
    expect(await walkFolder(folder, nameRouter, scope)).toEqual({
      document: ['blogs/post.md'],
      asset: [],
      links: [],
      skipped: [],
      outOfScope: 2,
      entryFailures: [],
      unlisted: [],
    });
  });

  test('a discovery snapshot cannot authorize reads after an ignore rule changes during enumeration', async () => {
    mkdirSync(join(folder, 'notes'));
    writeFileSync(join(folder, 'notes/private.md'), '# Synthetic private document');
    writeFileSync(join(folder, 'notes/control.md'), '# Admitted control');
    writeFileSync(join(folder, '.gitignore'), '');
    const scope = createFolderScope(folder);
    const discovery = scope.createDiscoverySnapshot();
    const walk = await walkFolder(folder, nameRouter, discovery, async (dir) => {
      if (dir === join(folder, 'notes'))
        writeFileSync(join(folder, '.gitignore'), 'notes/private.md\n');
      return readdir(dir, { withFileTypes: true });
    });
    expect(walk.document).toContain('notes/private.md');
    expect(mayReadFile(scope, 'notes/private.md')).toBe(false);
    expect(mayReadFile(scope, 'notes/control.md')).toBe(true);
    expect(
      (await walkFolder(folder, nameRouter, scope.createDiscoverySnapshot())).document,
    ).not.toContain('notes/private.md');
    writeFileSync(join(folder, '.gitignore'), '');
    expect(
      (await walkFolder(folder, nameRouter, scope.createDiscoverySnapshot())).document,
    ).toContain('notes/private.md');
    expect(mayReadFile(scope, 'notes/private.md')).toBe(true);
  });

  test('routing faults on files stay distinct from directory-list failures', async () => {
    const skill = '.agents/skills/synthetic';
    mkdirSync(join(folder, skill, 'references'), { recursive: true });
    writeFileSync(
      join(folder, skill, 'SKILL.md'),
      '---\nname: synthetic\ndescription: Synthetic fixture\n---\n# Synthetic\n',
    );
    writeFileSync(join(folder, 'control.md'), '# Control');
    const scope = createFolderScope(folder);
    mkdirSync(join(folder, skill, 'references/.gitignore'));
    for (const name of ['one.md', 'two.md'])
      writeFileSync(join(folder, skill, 'references', name), '# Withheld');
    const discovery = scope.createDiscoverySnapshot();
    const router = createFolderRouter(folder, scope);
    const walk = await walkFolder(folder, router, discovery);
    expect(walk.unlisted).toEqual([]);
    expect(walk.entryFailures.map((entry) => entry.relPath).sort()).toEqual([
      `${skill}/references/one.md`,
      `${skill}/references/two.md`,
    ]);
    expect(walk.document).toEqual([`${skill}/SKILL.md`, 'control.md']);
    expect(walk.asset).toEqual([]);
  });

  test('the walk applies the folder scope to both lanes and reports an unlistable directory', async () => {
    writeTree(folder);
    mkdirSync(join(folder, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(folder, 'node_modules/pkg/readme.md'), '# vendored');
    writeFileSync(join(folder, 'node_modules/pkg/logo.png'), 'png');
    const refused = new Error('EACCES: permission denied');

    const walk = await walkFolder(folder, nameRouter, createFolderScope(folder), async (absDir) => {
      if (absDir === join(folder, 'config')) throw refused;
      const { readdir } = await import('node:fs/promises');
      return readdir(absDir, { withFileTypes: true });
    });

    expect(walk).toEqual({
      document: EXPECTED_DOCUMENTS.filter((relPath) => !relPath.startsWith('config/')),
      asset: EXPECTED_ASSETS.filter((relPath) => !relPath.startsWith('config/')),
      links: [],
      skipped: EXPECTED_SECRET_SKIPS,
      outOfScope: EXPECTED_OUT_OF_SCOPE.length,
      entryFailures: [],
      unlisted: [{ dir: join(folder, 'config'), err: refused }],
    });
  });

  test('a walk from a subdirectory lists only that subtree, keyed from the folder root, with the same scope', async () => {
    writeTree(folder);
    mkdirSync(join(folder, 'notes/deep/node_modules/pkg'), { recursive: true });
    writeFileSync(join(folder, 'notes/deep/child.md'), '# child');
    writeFileSync(join(folder, 'notes/deep/diagram.svg'), '<svg/>');
    writeFileSync(join(folder, 'notes/deep/node_modules/pkg/readme.md'), '# vendored');

    const walk = await walkFolder(
      folder,
      nameRouter,
      createFolderScope(folder),
      undefined,
      join(folder, 'notes'),
    );

    expect(walk).toEqual({
      document: ['notes/deep/child.md', 'notes/page.md', 'notes/todo.txt'],
      asset: ['notes/deep/diagram.svg'],
      links: [],
      skipped: [],
      outOfScope: 0,
      entryFailures: [],
      unlisted: [],
    });
  });

  test('a walk lists each link inside the folder once under its own path, never its target again, skips outside and looping links and withheld secrets, and leaves out what the folder ignore rules skip', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-walk-outside-')));
    try {
      writeFileSync(join(outside, 'elsewhere.txt'), 'outside');
      const files: Record<string, string> = {
        'notes.md': '# Notes\n',
        'scripts/ok.sh': '#!/bin/sh\n',
        '.gitignore': 'ignored-link.md\n.env\nprivate/\n.kube/\n',
        '.envrc': 'export TOKEN=1\n',
        '.env': 'TOKEN=1\n',
        'deploy/prod.tfvars': 'token = "1"\n',
        '.aws/credentials': '[default]\n',
        'private/.envrc': 'export TOKEN=2\n',
        '.kube/config': 'apiVersion: v1\n',
      };
      for (const [relPath, body] of Object.entries(files)) {
        mkdirSync(dirname(join(folder, relPath)), { recursive: true });
        writeFileSync(join(folder, relPath), body);
      }
      symlinkSync(join(folder, 'notes.md'), join(folder, 'alias.md'));
      symlinkSync('scripts', join(folder, 'scripts-link'));
      symlinkSync('not-yet', join(folder, 'dangling'));
      symlinkSync('loop-b', join(folder, 'loop-a'));
      symlinkSync('loop-a', join(folder, 'loop-b'));
      symlinkSync(join(outside, 'elsewhere.txt'), join(folder, 'scripts/outside-link.txt'));
      symlinkSync(join(folder, 'notes.md'), join(folder, 'ignored-link.md'));
      symlinkSync('notes.md', join(folder, '.env.production'));
      const scope = createFolderScope(folder);

      const walk = await walkFolder(folder, createFolderRouter(folder, scope), scope);

      expect(walk.skipped).toEqual([
        { relPath: '.aws', reason: 'secret-floor' },
        { relPath: '.env.production', reason: 'secret-floor' },
        { relPath: '.envrc', reason: 'secret-floor' },
        { relPath: 'deploy/prod.tfvars', reason: 'secret-floor' },
        { relPath: 'loop-a', reason: 'symlink' },
        { relPath: 'loop-b', reason: 'symlink' },
        { relPath: 'scripts/outside-link.txt', reason: 'symlink' },
      ]);
      expect(walk.links).toEqual(['alias.md', 'dangling', 'scripts-link']);
      expect(walk.asset).toEqual([]);
      expect(walk.document).toEqual(['.gitignore', 'notes.md', 'scripts/ok.sh']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a walk lists a tool skills folder that is a link, and the per-skill links inside a tool skills folder, though the tool folder itself is not synced', async () => {
    mkdirSync(join(folder, '.agents/skills/pdf'), { recursive: true });
    writeFileSync(join(folder, '.agents/skills/pdf/SKILL.md'), '---\nname: pdf\n---\n');
    mkdirSync(join(folder, '.claude'));
    symlinkSync('../.agents/skills', join(folder, '.claude/skills'));
    mkdirSync(join(folder, '.cursor/skills'), { recursive: true });
    symlinkSync('../../.agents/skills/pdf', join(folder, '.cursor/skills/pdf'));
    mkdirSync(join(folder, '.cursor/rules'));
    symlinkSync('../../.agents/skills/pdf', join(folder, '.cursor/rules/pdf'));
    mkdirSync(join(folder, '.codex'));
    symlinkSync('../.agents/skills', join(folder, '.codex/skills'));
    const scope = createFolderScope(folder);

    const walk = await walkFolder(folder, createFolderRouter(folder, scope), scope);

    expect(scope.isDirExcluded('.claude')).toBe(true);
    expect([...walk.links].sort()).toEqual([
      '.claude/skills',
      '.codex/skills',
      '.cursor/skills/pdf',
    ]);
    expect(walk.document).toEqual(['.agents/skills/pdf/SKILL.md']);
    expect(walk.skipped).toEqual([]);
  });

  test('a walk from a linked directory lists nothing, whether the link points inside the folder or out of it', async () => {
    writeTree(folder);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-walk-outside-')));
    try {
      writeFileSync(join(outside, 'secret.md'), '# outside');
      symlinkSync(join(folder, 'notes'), join(folder, 'inner-link'));
      symlinkSync(outside, join(folder, 'outer-link'));

      for (const link of ['inner-link', 'outer-link']) {
        const walk = await walkFolder(
          folder,
          nameRouter,
          createFolderScope(folder),
          undefined,
          join(folder, link),
        );
        expect(walk).toEqual({
          document: [],
          asset: [],
          links: [],
          skipped: [],
          outOfScope: 0,
          unlisted: [],
          entryFailures: [],
        });
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a .md whose bytes cannot be read stays in the document lane, never the file lane, while a readable Latin-1 .md is a file',
    async () => {
      writeFileSync(join(folder, 'locked.md'), '# Locked\n');
      writeFileSync(join(folder, 'latin.md'), Buffer.from([0x23, 0x20, 0xe9, 0x0a]));
      chmodSync(join(folder, 'locked.md'), 0o000);
      try {
        const scope = createFolderScope(folder);

        const walk = await walkFolder(folder, createFolderRouter(folder, scope), scope);

        expect(walk.document).toEqual(['locked.md']);
        expect(walk.asset).toEqual(['latin.md']);
      } finally {
        chmodSync(join(folder, 'locked.md'), 0o644);
      }
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a link the walk cannot read is an entry failure, never a skipped link',
    async () => {
      mkdirSync(join(folder, 'locked'));
      symlinkSync('../elsewhere', join(folder, 'locked', 'link'));
      chmodSync(join(folder, 'locked'), 0o600);
      try {
        const scope = createFolderScope(folder);

        const walk = await walkFolder(folder, createFolderRouter(folder, scope), scope);

        expect(
          walk.entryFailures.map(({ relPath, err }) => [
            relPath,
            (err as NodeJS.ErrnoException).code,
          ]),
        ).toEqual([['locked/link', 'EACCES']]);
        expect(walk.skipped).toEqual([]);
        expect(walk.links).toEqual([]);
      } finally {
        chmodSync(join(folder, 'locked'), 0o755);
      }
    },
  );
});
