import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import { makeFolderHostSandbox, onDisk } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const originalPath = 'Drafts/Trail Notes [summer] 0123456789abcdef0123456789abcdef.md';
const renamedPath = 'Drafts/Trail Notes [summer].md';
const pageContent = '# Trail Notes\n';
const bracketedLabel = 'Trail Notes [summer]';

async function openLinkIndex(host: LocalFolderHost, signal: AbortSignal) {
  await host.opening;
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  });
  await api.brains.links.hubs.list({ brainId: 'local' }, { signal });
}

async function indexedTargets(host: LocalFolderHost, source: string) {
  const result = await host.localBrain.project.db.query<{ target: string }>(
    'SELECT e.target FROM lg_edge e JOIN lg_doc d ON d.id = e.source_id WHERE d.name = ? ORDER BY e.target',
    [source],
  );
  return result.rows.map(({ target }) => target);
}

test.for([
  { description: 'a bracketed label', label: bracketedLabel },
  { description: 'a leading bracket pair', label: '[draft] Guide' },
  { description: 'repeated bracket pairs', label: 'A [b] C [d] E' },
  { description: 'a nested bracket pair', label: 'A [b [c] d] E' },
  { description: 'a plain label and a bracketed filename', label: 'Trail Notes' },
])(
  'folder exec rewrites an incoming Markdown link with $description',
  async ({ label }, { onTestFinished, signal }) => {
    const sandbox = await makeFolderHostSandbox({
      'Index.md': `[${label}](${encodeURI(originalPath)})\n`,
      [originalPath]: pageContent,
    });
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await openLinkIndex(host, signal);
    await expect
      .poll(
        async () =>
          (
            await host.localBrain.project.db.query(
              'SELECT k.key FROM lg_dep k JOIN lg_doc d ON d.id = k.source_id WHERE d.name = ? AND k.key = ?',
              ['Index.md', 'r:0123456789abcdef0123456789abcdef'],
            )
          ).rowCount,
      )
      .toBe(1);

    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
    onTestFinished(() => client.close());
    const moved = await client.callTool(
      { name: 'exec', arguments: { command: `mv "${originalPath}" "${renamedPath}"` } },
      undefined,
      { signal },
    );
    expect(moved.isError, JSON.stringify(moved)).not.toBe(true);
    expect(moved.structuredContent).toMatchObject({ exitCode: 0 });
    expect(await host.settleProjection(10_000), 'folder projection after the move').toBe(true);
    expect(await readFile(join(sandbox.folder, renamedPath), 'utf8')).toBe(pageContent);
    expect(await onDisk(join(sandbox.folder, originalPath))).toBeNull();
    expect(await readFile(join(sandbox.folder, 'Index.md'), 'utf8')).toBe(
      `[${label}](${encodeURI(renamedPath)})\n`,
    );
  },
);

test('folder link graph includes bracketed labels in backlinks and dead links', async ({
  onTestFinished,
  signal,
}) => {
  const sandbox = await makeFolderHostSandbox({
    'Index.md': [
      `[${bracketedLabel}](Drafts/Trail%20Notes%20%5Bsummer%5D.md)`,
      '[Trail Notes [winter]](Drafts/Trail%20Notes%20%5Bwinter%5D.md)',
      '[Plain](Plain.md)',
      '[Missing control](Absent.md)',
      '',
    ].join('\n'),
    [renamedPath]: pageContent,
    'Plain.md': '# Plain\n',
  });
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await openLinkIndex(host, signal);
  await expect
    .poll(() => indexedTargets(host, 'Index.md'))
    .toEqual([
      'Absent.md',
      'Drafts/Trail Notes [summer].md',
      'Drafts/Trail Notes [winter].md',
      'Plain.md',
    ]);
  const { links } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;

  const plain = await links.backlinks.list({ brainId: 'local', path: 'Plain.md' }, { signal });
  const bracketed = await links.backlinks.list(
    { brainId: 'local', path: 'Drafts/Trail Notes [summer].md' },
    { signal },
  );
  const { items: deadLinks } = await links.dead.list(
    { params: { brainId: 'local' }, query: {}, body: { sourcePaths: ['Index.md'] } },
    { signal },
  );
  const deadTargets = deadLinks.map(({ target, sources }) => [
    target,
    sources.map(({ path }) => path),
  ]);

  expect(
    plain.items.map(({ path }) => path),
    'backlink control',
  ).toEqual(['Index.md']);
  expect(deadTargets, 'dead link control').toContainEqual(['Absent.md', ['Index.md']]);
  expect
    .soft(
      bracketed.items.map(({ path }) => path),
      'backlink to the bracketed page',
    )
    .toEqual(['Index.md']);
  expect
    .soft(deadTargets, 'missing bracketed page and its source')
    .toContainEqual(['Drafts/Trail Notes [winter].md', ['Index.md']]);
});

test('folder forward links place each balanced bracket label reference at its opening bracket', async ({
  onTestFinished,
  signal,
}) => {
  const linksToFile = [
    '[[draft] Guide](./notes.csv)',
    '[A [b] C [d] E](./notes.csv)',
    '[A [b [c] d] E](./notes.csv)',
  ];
  const source = linksToFile.join('\n\n');
  const sandbox = await makeFolderHostSandbox({ 'Index.md': source, 'notes.csv': 'value\n' });
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await openLinkIndex(host, signal);
  await expect
    .poll(async () => {
      const head = await host.runtime.application.documentCorpusReadService.readMirroredHead(
        storedDocumentPath('Index.md'),
      );
      return head.ok ? head.content : undefined;
    })
    .toBe(source);
  const { links } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;
  const { assets } = await links.forward.list({ brainId: 'local', path: 'Index.md' }, { signal });
  expect(assets).toEqual([
    {
      kind: 'resolved',
      target: 'notes.csv',
      id: expect.any(String),
      path: 'notes.csv',
      references: linksToFile.map((_, index) => ({ role: 'link', line: index * 2, column: 0 })),
    },
  ]);
  const lines = source.split('\n');
  expect(
    assets?.flatMap((asset) => {
      if (asset.kind === 'unknown') throw new Error('Expected a known asset');
      return asset.references.map(({ line, column }) => lines[line]?.slice(column));
    }),
  ).toEqual(linksToFile);
});

test('a folder brain with a version 7.3 index recovers a bracketed backlink on read', async ({
  onTestFinished,
  signal,
}) => {
  const sandbox = await makeFolderHostSandbox({
    'Index.md': '[[draft] Guide](Guide.md)\n',
    'Guide.md': '# Guide\n',
    'Witness.md': '[control](Guide.md)\n',
  });
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await openLinkIndex(host, signal);
  await expect.poll(() => indexedTargets(host, 'Witness.md')).toEqual(['Guide.md']);
  await expect
    .poll(
      async () =>
        (
          await host.localBrain.project.db.query(
            "SELECT id FROM lg_doc WHERE name = 'Index.md' AND indexed = 1",
          )
        ).rowCount,
    )
    .toBe(1);
  const { links } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;
  const baseline = await links.backlinks.list({ brainId: 'local', path: 'Guide.md' }, { signal });
  expect(baseline.items.map(({ path }) => path)).toContain('Witness.md');
  await host.localBrain.project.db.transaction((tx) => {
    const source = "SELECT id FROM lg_doc WHERE name = 'Index.md'";
    tx.query(`DELETE FROM lg_edge WHERE source_id = (${source})`);
    tx.query(`DELETE FROM lg_dep WHERE source_id = (${source})`);
    expect(
      tx.query(
        "UPDATE lg_doc SET links = '[]', deps = '[]' WHERE name = 'Index.md' AND indexed = 1",
      ).rowCount,
    ).toBe(1);
    expect(tx.query("UPDATE lg_state SET value = '7.3' WHERE key = 'built_version'").rowCount).toBe(
      1,
    );
  });
  const { items: backlinks } = await links.backlinks.list(
    { brainId: 'local', path: 'Guide.md' },
    { signal },
  );
  expect(backlinks.map(({ path }) => path)).toContain('Index.md');
});

test('folder moves rewrite only the destination selected inside or around a bracketed label', async ({
  onTestFinished,
  signal,
}) => {
  const uses = '[Guide [draft]](Guide.md)\n\n[[draft] Guide](Other.md)';
  const definition = '[draft]: <Draft.md> "original title"';
  const pages = {
    Defined: `${uses}\n\n${definition}\n`,
    Undefined: `${uses}\n`,
    PlainReference: `[draft]\n\n${definition}\n`,
    Inline: '[Guide [draft](Draft.md)](Guide.md)\n',
  };
  const sandbox = await makeFolderHostSandbox({
    ...Object.fromEntries(Object.entries(pages).map(([name, body]) => [`${name}.md`, body])),
    'Draft.md': '# Draft\n',
    'Guide.md': '# Guide\n',
    'Other.md': '# Other\n',
  });
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await openLinkIndex(host, signal);
  const { links } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;
  await expect
    .poll(
      async () =>
        (
          await host.localBrain.project.db.query(
            "SELECT name FROM lg_doc WHERE indexed = 1 AND name IN ('Defined.md', 'Undefined.md', 'PlainReference.md', 'Inline.md')",
          )
        ).rowCount,
    )
    .toBe(4);

  for (const [documentPath, expected] of Object.entries({
    Defined: ['Draft'],
    Undefined: ['Guide', 'Other'],
    PlainReference: ['Draft'],
    Inline: ['Draft'],
  })) {
    const { items: forwardLinks } = await links.forward.list(
      { brainId: 'local', path: `${documentPath}.md` },
      { signal },
    );
    expect
      .soft(
        forwardLinks
          .flatMap((link) =>
            link.kind === 'document'
              ? [link.path]
              : link.kind === 'missing_document'
                ? [`missing:${link.target}`]
                : [],
          )
          .sort(),
        documentPath,
      )
      .toEqual(expected.map((name) => `${name}.md`));
  }

  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());
  const moved = await client.callTool(
    {
      name: 'exec',
      arguments: {
        command: 'mv Draft.md Revised.md && mv Guide.md Manual.md && mv Other.md More.md',
      },
    },
    undefined,
    { signal },
  );
  expect(moved.isError, JSON.stringify(moved)).not.toBe(true);
  expect(moved.structuredContent).toMatchObject({ exitCode: 0 });
  expect(await host.settleProjection(10_000)).toBe(true);
  for (const [name, expected] of Object.entries({
    Defined: pages.Defined.replace('<Draft.md>', '<Revised.md>'),
    Undefined: pages.Undefined.replace('(Guide.md)', '(Manual.md)').replace(
      '(Other.md)',
      '(More.md)',
    ),
    PlainReference: pages.PlainReference.replace('<Draft.md>', '<Revised.md>'),
    Inline: pages.Inline.replace('(Draft.md)', '(Revised.md)'),
  })) {
    expect.soft(await readFile(join(sandbox.folder, `${name}.md`), 'utf8'), name).toBe(expected);
  }
});
