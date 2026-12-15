import { describe, expect, test } from 'vitest';
import { createBrainSearchDocument, searchBrainDocuments } from './brain-search.ts';

const documents = [
  createBrainSearchDocument({
    kind: 'page',
    path: 'docs/api',
    title: 'API Reference',
    content: 'HTTP endpoint contracts',
    modifiedTs: 10,
  }),
  createBrainSearchDocument({
    kind: 'page',
    path: 'architecture/overview',
    title: 'Architecture Overview',
    content: 'Observer bridge and CRDT topology',
    modifiedTs: 30,
  }),
  createBrainSearchDocument({
    kind: 'folder',
    path: 'architecture',
    modifiedTs: 0,
  }),
  createBrainSearchDocument({
    kind: 'page',
    path: 'notes/graphing',
    title: 'Graphing Notes',
    content: 'Visual explorer notes',
    modifiedTs: 20,
  }),
];

describe('searchBrainDocuments', () => {
  test('searches page and folder entities for omnibar intent', () => {
    const results = searchBrainDocuments(documents, 'arch', { intent: 'omnibar' });

    expect(results.map((result) => result.document.path)).toEqual([
      'architecture/overview',
      'architecture',
    ]);
  });

  test('autocomplete intent searches pages only', () => {
    const results = searchBrainDocuments(documents, 'arch', { intent: 'autocomplete' });

    expect(results.map((result) => result.document.path)).toEqual(['architecture/overview']);
  });

  test('full_text intent can return content-only matches', () => {
    const results = searchBrainDocuments(documents, 'crdt', { intent: 'full_text' });

    expect(results[0]?.document.path).toBe('architecture/overview');
    expect(results[0]?.signals.fullText).toBeGreaterThan(0);
  });

  test('recency breaks otherwise comparable autocomplete matches', () => {
    const localDocuments = [
      createBrainSearchDocument({
        kind: 'page',
        path: 'old/research',
        title: 'Research',
        modifiedTs: 1,
      }),
      createBrainSearchDocument({
        kind: 'page',
        path: 'new/research',
        title: 'Research',
        modifiedTs: 100,
      }),
    ];

    const results = searchBrainDocuments(localDocuments, 'research', {
      intent: 'autocomplete',
    });

    expect(results.map((result) => result.document.path)).toEqual(['new/research', 'old/research']);
  });
});

describe('file-kind documents', () => {
  const mixed = [
    createBrainSearchDocument({
      kind: 'page',
      path: 'notes/data',
      title: 'Data Notes',
      content: 'analysis prose about spreadsheets',
      modifiedTs: 10,
    }),
    createBrainSearchDocument({ kind: 'file', path: 'data.csv', modifiedTs: 20 }),
    createBrainSearchDocument({
      kind: 'file',
      path: 'packages/server/src/file-watcher.ts',
      modifiedTs: 30,
    }),
  ];

  test('a file entry is findable by basename under the default omnibar scope', () => {
    const results = searchBrainDocuments(mixed, 'data.csv', { intent: 'omnibar' });
    const hit = results.find((result) => result.document.path === 'data.csv');
    expect(hit).toBeDefined();
    expect(hit?.document.kind).toBe('file');
  });

  test('a file entry is findable by a partial path segment under the default omnibar scope', () => {
    const results = searchBrainDocuments(mixed, 'file-watcher', { intent: 'omnibar' });
    expect(results.map((result) => result.document.path)).toContain(
      'packages/server/src/file-watcher.ts',
    );
  });

  test('the explicit file scope returns only file entries', () => {
    const results = searchBrainDocuments(mixed, 'data', {
      intent: 'omnibar',
      scopes: ['file'],
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.document.kind === 'file')).toBe(true);
    expect(results.map((result) => result.document.path)).toContain('data.csv');
  });

  test('file entries carry no content and never match on body text', () => {
    const fileDoc = mixed.find((document) => document.kind === 'file');
    expect(fileDoc?.content).toBe('');

    const results = searchBrainDocuments(mixed, 'analysis', { intent: 'full_text' });
    expect(results.map((result) => result.document.path)).toContain('notes/data');
    expect(results.map((result) => result.document.path)).not.toContain('data.csv');
  });

  test('autocomplete excludes kind:file rows even when the corpus contains them', () => {
    const corpus = [
      createBrainSearchDocument({
        kind: 'page',
        path: 'notes/data',
        title: 'Data Notes',
        modifiedTs: 10,
      }),
      createBrainSearchDocument({ kind: 'file', path: 'data.csv', modifiedTs: 20 }),
      createBrainSearchDocument({
        kind: 'file',
        path: 'data.json',
        modifiedTs: 30,
      }),
    ];
    const results = searchBrainDocuments(corpus, 'data', { intent: 'autocomplete' });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.document.kind === 'page')).toBe(true);
    expect(results.map((result) => result.document.path)).not.toContain('data.csv');
    expect(results.map((result) => result.document.path)).not.toContain('data.json');
  });
});

describe('hidden / dot-path ranking — searchable but rank-deprioritized', () => {
  const visible = createBrainSearchDocument({
    kind: 'page',
    path: 'notes/release',
    title: 'Release',
    modifiedTs: 50,
  });
  const hidden = createBrainSearchDocument({
    kind: 'page',
    path: '.changeset/release',
    title: 'Release',
    modifiedTs: 50,
  });

  test('a hidden dot-path document is still returned by search', () => {
    const results = searchBrainDocuments([hidden], 'release', { intent: 'omnibar' });
    expect(results.map((result) => result.document.path)).toContain('.changeset/release');
  });

  test('a hidden dot-path hit carries half the lexical bracket of an equivalent visible hit', () => {
    const results = searchBrainDocuments([visible, hidden], 'release', { intent: 'omnibar' });
    const v = results.find((result) => result.document.path === 'notes/release');
    const h = results.find((result) => result.document.path === '.changeset/release');
    expect(v?.signals.lexical).toBeGreaterThan(0);
    expect(h?.signals.lexical).toBe((v?.signals.lexical ?? 0) * 0.5);
  });

  test('the visible twin outranks the hidden one on an exact-stem collision', () => {
    const results = searchBrainDocuments([visible, hidden], 'release', { intent: 'omnibar' });
    const visibleRank = results.findIndex((result) => result.document.path === 'notes/release');
    const hiddenRank = results.findIndex((result) => result.document.path === '.changeset/release');
    expect(visibleRank).toBeGreaterThanOrEqual(0);
    expect(hiddenRank).toBeGreaterThanOrEqual(0);
    expect(visibleRank).toBeLessThan(hiddenRank);
  });

  const visibleConfigTwin = createBrainSearchDocument({
    kind: 'page',
    path: 'notes/opencode',
    title: 'opencode',
    modifiedTs: 50,
  });
  const hiddenConfig = createBrainSearchDocument({
    kind: 'page',
    path: 'opencode.json',
    title: 'opencode',
    modifiedTs: 50,
  });

  test('a non-dotted HIDDEN_CONFIG_BASENAMES path carries half the lexical bracket of its visible twin', () => {
    const results = searchBrainDocuments([visibleConfigTwin, hiddenConfig], 'opencode', {
      intent: 'omnibar',
    });
    const v = results.find((result) => result.document.path === 'notes/opencode');
    const h = results.find((result) => result.document.path === 'opencode.json');
    expect(v?.signals.lexical).toBeGreaterThan(0);
    expect(h?.signals.lexical).toBe((v?.signals.lexical ?? 0) * 0.5);
  });
});

describe('canonical-kind ranking — markdown outranks a same-stem file (D5)', () => {
  test('a markdown page ranks above a same-stem non-markdown file', () => {
    const docs = [
      createBrainSearchDocument({ kind: 'page', path: 'foo', title: 'foo', modifiedTs: 10 }),
      createBrainSearchDocument({ kind: 'file', path: 'foo.ts', modifiedTs: 10 }),
    ];
    const ranked = searchBrainDocuments(docs, 'foo', { intent: 'omnibar' });
    expect(ranked[0]?.document.path).toBe('foo');
  });

  test('a markdown page outranks a same-stem file at equal recency (kind is the within-tier tiebreaker)', () => {
    const page = createBrainSearchDocument({
      kind: 'page',
      path: 'config',
      title: 'config',
      modifiedTs: 10,
    });
    const file = createBrainSearchDocument({
      kind: 'file',
      path: 'sub/config',
      modifiedTs: 10,
    });
    const ranked = searchBrainDocuments([page, file], 'config', { intent: 'omnibar' });
    const pageRank = ranked.findIndex((r) => r.document.path === 'config');
    const fileRank = ranked.findIndex((r) => r.document.path === 'sub/config');
    expect(pageRank).toBeGreaterThanOrEqual(0);
    expect(fileRank).toBeGreaterThanOrEqual(0);
    expect(pageRank).toBeLessThan(fileRank);
  });
});

describe('alias / symlink handling — inode-dedup + alias paths searchable (D16)', () => {
  test('a file is findable by EITHER its canonical or an alias path segment, once', () => {
    const doc = createBrainSearchDocument({
      kind: 'file',
      path: 'canonical/report.csv',
      aliases: ['linked/report.csv'],
      modifiedTs: 10,
    });
    const byCanonical = searchBrainDocuments([doc], 'canonical', { intent: 'omnibar' });
    expect(byCanonical.map((r) => r.document.path)).toEqual(['canonical/report.csv']);
    const byAlias = searchBrainDocuments([doc], 'linked', { intent: 'omnibar' });
    expect(byAlias.map((r) => r.document.path)).toEqual(['canonical/report.csv']);
  });

  test('no aliases → pathSegments is byte-identical to the canonical-only form', () => {
    expect(createBrainSearchDocument({ kind: 'file', path: 'a/b/c.ts' }).pathSegments).toBe(
      'a b c.ts',
    );
    expect(createBrainSearchDocument({ kind: 'page', path: 'a/x/a' }).pathSegments).toBe('a x a');
  });
});
