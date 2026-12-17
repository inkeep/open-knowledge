import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentPatchRequest,
  agentWriteMdRequest,
  awaitFileWatcherIndexed,
  type BrainApiBase,
  createTestServer,
  type TestServer,
} from './test-harness.ts';

interface LocalTargetEvidence {
  href: string;
  targetKind: string;
  role: string;
  sourceForm: string;
  resolvedTarget: string | null;
  reason: string;
  resolutionMethod: string;
  fallbackTarget: string | null;
  definition?: { line: number; label: string };
}
interface BrokenLink {
  href: string;
  resolvedTo: string | null;
  reason: 'no_such_document' | 'no_such_asset' | 'unresolvable' | 'excluded';
  localTarget?: LocalTargetEvidence;
}
interface EditAnswer {
  brokenLinks: BrokenLink[];
  warnings?: Array<{ kind: string }>;
}

async function answerOf(response: Response): Promise<EditAnswer> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as EditAnswer;
}

function writeDoc(base: BrainApiBase | TestServer, documentPath: string, markdown: string) {
  return agentWriteMdRequest(base, { documentPath, markdown, position: 'replace' }).then(answerOf);
}

function patchDoc(
  base: BrainApiBase | TestServer,
  documentPath: string,
  find: string,
  replace: string,
) {
  return agentPatchRequest(base, { documentPath, find, replace }).then(answerOf);
}

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 50, maxDebounce: 200 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

test('write surfaces broken outbound links (doubling + escape-root + broken wiki) in the same response', async () => {
  const folder = `wiki-${randomUUID().slice(0, 8)}`;
  const documentPath = `${folder}/OVERVIEW`;
  const content = [
    '# Wiki Overview',
    '',
    `See [tasks](./${folder}/modules/tasks) for the task module.`,
    'A bad [escape](../../../way-out.md) link.',
    'And a [[Ghost Page]] wiki reference.',
    '',
  ].join('\n');

  const { brokenLinks } = await writeDoc(server, documentPath, content);
  expect(brokenLinks).toEqual([
    {
      href: `./${folder}/modules/tasks`,
      resolvedTo: `${folder}/${folder}/modules/tasks`,
      reason: 'no_such_document',
    },
    { href: '../../../way-out.md', resolvedTo: null, reason: 'unresolvable' },
    { href: '[[Ghost Page]]', resolvedTo: 'Ghost Page', reason: 'no_such_document' },
  ]);

  const stored = readFileSync(join(server.contentDir, `${documentPath}.md`), 'utf-8');
  expect(stored).toContain(`[tasks](./${folder}/modules/tasks)`);
  expect(stored).toContain('[escape](../../../way-out.md)');
  expect(stored).toContain('[[Ghost Page]]');
});

test('a write whose links all resolve returns brokenLinks: [] (positive confirmation)', async () => {
  const documentPath = `clean-${randomUUID().slice(0, 8)}`;
  const content = [
    '# Clean',
    '',
    `Back to [self](./${documentPath.split('/').pop()}.md).`,
    'An [external](https://example.com) site and an [anchor](#clean).',
    '',
  ].join('\n');

  const { brokenLinks } = await writeDoc(server, documentPath, content);
  expect(brokenLinks).toEqual([]);
});

test('write validates links to any file on disk, not just docs (source-file depth)', async () => {
  const uid = randomUUID().slice(0, 8);
  const relFile = `src/probe-${uid}.py`;
  mkdirSync(join(server.contentDir, 'src'), { recursive: true });
  writeFileSync(join(server.contentDir, relFile), 'def probe(): ...\n');

  const documentPath = `wiki-${uid}/modules/m`;
  const content = [
    '# Module',
    '',
    `Correct depth: [probe](../../${relFile}).`,
    `Over-deep: [probe again](../../../${relFile}).`,
    `Missing: [gone](../../src/missing-${uid}.py).`,
    '',
  ].join('\n');

  const { brokenLinks } = await writeDoc(server, documentPath, content);
  expect(brokenLinks).toEqual([
    { href: `../../../${relFile}`, resolvedTo: null, reason: 'unresolvable' },
    {
      href: `../../src/missing-${uid}.py`,
      resolvedTo: `src/missing-${uid}.py`,
      reason: 'no_such_asset',
    },
  ]);
});

test.each(['write', 'edit'] as const)(
  '%s accepts a source-file link beneath a built-in skip directory',
  async (tool) => {
    const uid = randomUUID().slice(0, 8);
    const existing = `Applications/probe-${uid}.java`;
    const missing = `Applications/missing-${uid}.java`;
    const image = `dist/logo-${uid}.png`;
    const documents = [`Applications/readme-${uid}.md`, `Applications/readme-${uid}.mdx`];
    mkdirSync(join(server.contentDir, 'Applications'), { recursive: true });
    writeFileSync(join(server.contentDir, existing), 'class Probe {}\n');
    mkdirSync(join(server.contentDir, 'dist'), { recursive: true });
    writeFileSync(join(server.contentDir, image), 'image\n');
    for (const document of documents) {
      writeFileSync(join(server.contentDir, document), '# Reference\n');
    }
    const documentPath = `wiki-${uid}/index.md`;
    const links = [
      `See [source](../${existing}), [missing](../${missing}) and [image file](../${image}).`,
      ...documents.map((path) => `[document](../${path})`),
      `![image](../${image})`,
    ].join('\n');

    if (tool === 'edit') await writeDoc(server, documentPath, '# Module\n\nPlaceholder.\n');

    const { brokenLinks } =
      tool === 'write'
        ? await writeDoc(server, documentPath, `# Module\n\n${links}\n`)
        : await patchDoc(server, documentPath, 'Placeholder.', links);

    expect(brokenLinks).toEqual([
      { href: `../${missing}`, resolvedTo: missing, reason: 'no_such_asset' },
      ...documents.map((path) => ({
        href: `../${path}`,
        resolvedTo: path,
        reason: 'no_such_document',
      })),
      {
        href: `../${image}`,
        resolvedTo: image,
        reason: 'no_such_asset',
        localTarget: {
          href: `../${image}`,
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: image,
          reason: 'no_such_asset',
          resolutionMethod: 'source-relative',
          fallbackTarget: null,
        },
      },
    ]);
  },
);

test.each(['write', 'edit'] as const)(
  '%s retains excluded advisories for links and images hidden by ignore files',
  async (tool) => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-advisory-ignored-')));
    let ignoredServer: TestServer | undefined;
    try {
      mkdirSync(join(contentDir, '.ok'));
      writeFileSync(join(contentDir, '.ok', 'config.yml'), '');
      writeFileSync(join(contentDir, '.gitignore'), 'ignored-by-git/\n');
      writeFileSync(join(contentDir, '.okignore'), 'ignored-by-ok/\n');
      for (const folder of ['ignored-by-git', 'ignored-by-ok']) {
        mkdirSync(join(contentDir, folder));
        writeFileSync(join(contentDir, folder, 'notice.txt'), 'Notice\n');
      }
      ignoredServer = await createTestServer({ contentDir, debounce: 50, maxDebounce: 200 });
      const documentPath = `wiki-${randomUUID().slice(0, 8)}/index.md`;
      const links = [
        '[git](../ignored-by-git/notice.txt)',
        '[ok](../ignored-by-ok/notice.txt)',
        '![image](../ignored-by-git/notice.txt)',
      ].join('\n');
      if (tool === 'edit')
        await writeDoc(ignoredServer, documentPath, '# Module\n\nPlaceholder.\n');
      const { brokenLinks } =
        tool === 'write'
          ? await writeDoc(ignoredServer, documentPath, `# Module\n\n${links}\n`)
          : await patchDoc(ignoredServer, documentPath, 'Placeholder.', links);

      expect(
        brokenLinks.map(({ href, reason, localTarget }) => ({
          href,
          reason,
          role: localTarget?.role ?? 'link',
        })),
      ).toEqual([
        { href: '../ignored-by-git/notice.txt', reason: 'excluded', role: 'link' },
        { href: '../ignored-by-git/notice.txt', reason: 'excluded', role: 'image' },
      ]);
    } finally {
      try {
        await ignoredServer?.cleanup();
      } finally {
        rmSync(contentDir, { recursive: true, force: true });
      }
    }
  },
  HARNESS_BOOT_TIMEOUT_MS + 30_000,
);

test('edit (body find/replace) reports a broken link introduced by the edit', async () => {
  const documentPath = `edited-${randomUUID().slice(0, 8)}.md`;
  await writeDoc(server, documentPath, '# Edited\n\nPlaceholder.\n');

  const { brokenLinks } = await patchDoc(
    server,
    documentPath,
    'Placeholder.',
    'See [gone](./does-not-exist.md).',
  );
  expect(brokenLinks).toEqual([
    { href: './does-not-exist.md', resolvedTo: 'does-not-exist.md', reason: 'no_such_document' },
  ]);
});

test('write surfaces missing image + reference-style targets with local-target evidence in brokenLinks alone', async () => {
  const documentPath = `pics-${randomUUID().slice(0, 8)}`;
  const content = [
    '# Pics',
    '',
    '![logo](./logo.png)',
    '',
    'See [the spec][spec].',
    '',
    '[spec]: ./spec.pdf',
    '',
  ].join('\n');

  const { brokenLinks: broken, warnings } = await writeDoc(server, documentPath, content);

  expect(broken.find((l) => l.href === './logo.png')).toEqual({
    href: './logo.png',
    resolvedTo: 'logo.png',
    reason: 'no_such_asset',
    localTarget: {
      href: './logo.png',
      targetKind: 'file',
      role: 'image',
      sourceForm: 'markdown-inline',
      resolvedTarget: 'logo.png',
      reason: 'no_such_asset',
      resolutionMethod: 'source-relative',
      fallbackTarget: null,
    },
  });
  expect(broken.find((l) => l.href === './spec.pdf')).toEqual({
    href: './spec.pdf',
    resolvedTo: 'spec.pdf',
    reason: 'no_such_asset',
    localTarget: {
      href: './spec.pdf',
      targetKind: 'file',
      role: 'link',
      sourceForm: 'markdown-reference',
      resolvedTarget: 'spec.pdf',
      reason: 'no_such_asset',
      resolutionMethod: 'source-relative',
      fallbackTarget: null,
      definition: { line: 6, label: 'spec' },
    },
  });

  expect((warnings ?? []).filter((w) => w.kind === 'lint_violation')).toEqual([]);

  const stored = readFileSync(join(server.contentDir, `${documentPath}.md`), 'utf-8');
  expect(stored).toContain('![logo](./logo.png)');
  expect(stored).toContain('[spec]: ./spec.pdf');
});

test('a link to a doc that actually exists is not flagged (admitted-set membership)', async () => {
  const suffix = randomUUID().slice(0, 8);
  const target = `guides-${suffix}/install.md`;
  const sourceDoc = `guides-${suffix}/index.md`;

  await writeDoc(server, target, '# Install\n\nSteps.\n');
  await awaitFileWatcherIndexed(server, target);

  const { brokenLinks } = await writeDoc(
    server,
    sourceDoc,
    `# Index\n\nSee [install](./install.md).\n`,
  );
  expect(brokenLinks).toEqual([]);
});

test('bare-name wiki links are validated the way the editor navigates them', async () => {
  const suffix = randomUUID().slice(0, 8);
  const folder = `vault-${suffix}`;
  const dotted = `${folder}/acp.daemon.md`;
  const plain = `${folder}/analysis.md`;
  const sourceDoc = `notes-${suffix}/index.md`;

  for (const target of [dotted, plain]) {
    await writeDoc(server, target, '# Target\n\nBody.\n');
    await awaitFileWatcherIndexed(server, target);
  }

  const { brokenLinks } = await writeDoc(
    server,
    sourceDoc,
    `# Index\n\nSee [[acp.daemon]], [[analysis]], and [[nowhere-${suffix}]].\n`,
  );
  expect(brokenLinks).toEqual([
    { href: `[[nowhere-${suffix}]]`, resolvedTo: `nowhere-${suffix}`, reason: 'no_such_document' },
  ]);
});

test('write-time wiki validation accepts explicit Markdown suffixes and keeps true misses', async () => {
  const suffix = randomUUID().slice(0, 8);
  const folder = `suffix-${suffix}`;
  const sourceDoc = `${folder}/source.md`;
  const beta = `beta-${suffix}`;
  mkdirSync(join(server.contentDir, folder), { recursive: true });
  for (const target of [`${folder}/${beta}`, `${folder}/dotted.md`, `${folder}/reports/index`]) {
    if (target.endsWith('.md')) {
      writeFileSync(join(server.contentDir, `${target}.md`), '# Target\n\nBody.\n');
      await awaitFileWatcherIndexed(server, `${target}.md`);
      continue;
    }
    await writeDoc(server, `${target}.md`, '# Target\n\nBody.\n');
    await awaitFileWatcherIndexed(server, `${target}.md`);
  }
  const missing = `${folder}/missing.md`;
  const { brokenLinks } = await writeDoc(
    server,
    sourceDoc,
    `# Source\n\n[[${folder}/${beta}.md]] [[${beta}.mdx#body|Alias]] [[${folder}/dotted.md.md]] [[${folder}/reports.md]] [[${missing}]].\n`,
  );
  expect(brokenLinks).toEqual([
    { href: `[[${missing}]]`, resolvedTo: missing, reason: 'no_such_document' },
  ]);
});
