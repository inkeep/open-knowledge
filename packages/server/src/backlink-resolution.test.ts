import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { skillLivePath } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { BacklinkIndex } from './backlink-index.ts';
import { getLocalDir } from './config/paths.ts';
import { SNAPSHOT_VERSION } from './link-graph-index.ts';

const roots: string[] = [];
function createIndex(): { index: BacklinkIndex; projectDir: string } {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-resolved-links-'));
  roots.push(brainDir);
  return {
    index: new BacklinkIndex({ projectDir: brainDir, contentDir: brainDir }),
    projectDir: brainDir,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('resolved document relationships', () => {
  test('slug-collision targets stay stable when file inventory order changes', () => {
    for (const pages of [
      ['a/b', 'a-b'],
      ['a-b', 'a/b'],
    ]) {
      const { index } = createIndex();
      for (const name of pages) index.updateDocumentFromMarkdown(name, '# Target');
      index.updateDocumentFromMarkdown('source', '[[A B]]');
      expect(index.getForwardLinks('source')).toEqual(['a-b']);
      expect(index.getBacklinkCount('a-b')).toBe(1);
      expect(index.getBacklinkCount('a/b')).toBe(0);
    }
  });

  test('all graph views merge spelling variants and retain the representative source metadata', () => {
    const { index } = createIndex();
    index.updateDocumentFromMarkdown('notes/beta.md', '# Beta');
    index.updateDocumentFromMarkdown('source', 'See [[beta#intro]] and [[NOTES/BETA.md|Beta]].');
    index.updateDocumentFromMarkdown('second', 'See [[beta.md]].');
    expect(index.getBacklinks('notes/beta.md')).toEqual([
      { source: 'second', anchor: null, snippet: 'See beta.md.' },
      { source: 'source', anchor: 'intro', snippet: 'See beta#intro and Beta.' },
    ]);
    expect(index.getBacklinkCount('notes/beta.md')).toBe(2);
    expect(index.getBacklinks('beta.md')).toEqual([]);
    expect(index.getForwardLinks('source')).toEqual(['notes/beta.md']);
    expect(index.getForwardLinkEntries('source')).toEqual([
      {
        kind: 'doc',
        target: 'notes/beta.md',
        resolved: true,
        anchor: 'intro',
        snippet: 'See beta#intro and Beta.',
      },
    ]);
    expect(index.getOrphans(['notes/beta.md', 'source', 'second'], 'incoming')).toEqual([
      'second',
      'source',
    ]);
    expect(index.getOrphans(['notes/beta.md', 'source', 'second'], 'outgoing')).toEqual([
      'notes/beta.md',
    ]);
    expect(index.getHubs()).toEqual([{ documentPath: 'notes/beta.md', count: 2 }]);
    expect(index.getLinkGraph().links).toEqual([
      { source: 'source', target: 'notes/beta.md' },
      { source: 'second', target: 'notes/beta.md' },
    ]);
    expect(index.getLinkGraphNeighborhood('notes/beta.md', 1).nodes.map((node) => node.id)).toEqual(
      ['notes/beta.md', 'second', 'source'],
    );
  });

  test('literal Markdown and JSX targets remain literal while wiki assets stay out of the graph', () => {
    const { index } = createIndex();
    index.updateDocumentFromMarkdown('notes/beta.md', '# Beta');
    index.updateDocumentFromMarkdown('wiki.md', '[[beta]] [[logo.png]]');
    index.updateDocumentFromMarkdown('markdown.md', '[Beta](/beta.md)');
    index.updateDocumentFromMarkdown('jsx.md', '<Mirror src="beta" anchor="intro" />');
    expect(index.getForwardLinks('wiki.md')).toEqual(['notes/beta.md']);
    expect(index.getForwardLinks('markdown.md')).toEqual(['beta.md']);
    expect(index.getForwardLinks('jsx.md')).toEqual(['beta']);
    expect(index.getBacklinks('notes/beta.md').map((entry) => entry.source)).toEqual(['wiki.md']);
    expect(index.getBacklinks('beta').map((entry) => entry.source)).toEqual(['jsx.md']);
    expect(index.getBacklinks('beta.md').map((entry) => entry.source)).toEqual(['markdown.md']);
    expect(index.getLinkGraph().nodes.map((node) => node.id)).not.toContain('logo.png');
  });

  test('same-source wiki and literal keys keep separate identities before and after warm snapshot reconciliation', async () => {
    const { index, projectDir: brainDir } = createIndex();
    mkdirSync(join(brainDir, 'notes'));
    writeFileSync(join(brainDir, 'notes/beta.md'), '# Beta');
    writeFileSync(join(brainDir, 'source.md'), '[[beta#intro]] and [literal](/beta.md#literal)');
    await index.rebuildFromDisk();
    const verify = (current: BacklinkIndex) => {
      expect(current.getForwardLinkEntries('source.md')).toEqual([
        expect.objectContaining({ kind: 'doc', target: 'beta.md', anchor: 'literal' }),
        expect.objectContaining({ kind: 'doc', target: 'notes/beta.md', anchor: 'intro' }),
      ]);
      expect(current.getBacklinkCount('notes/beta.md')).toBe(1);
      expect(current.getBacklinkCount('beta.md')).toBe(1);
      expect(current.getDeadLinks(['source.md', 'notes/beta.md'])).toEqual([
        {
          target: 'beta.md',
          sources: [expect.objectContaining({ source: 'source.md', sourceForm: 'markdown' })],
        },
      ]);
    };
    verify(index);
    await index.saveToDisk();
    const reloaded = new BacklinkIndex({ projectDir: brainDir, contentDir: brainDir });
    expect(await reloaded.loadFromDisk()).toBe(true);
    const diff = await reloaded.reconcileWithDisk();
    expect(diff).toMatchObject({
      added: 0,
      updated: 0,
      deleted: 0,
      changedDocs: [],
    });
    expect(
      reloaded.getRenameSourceInventory().find((entry) => entry.documentPath === 'source.md'),
    ).toEqual(expect.objectContaining({ wikiTargets: ['beta'] }));
    verify(reloaded);
    reloaded.updateDocumentFromMarkdown('source.md', '[literal](/beta.md#literal)');
    expect(reloaded.getForwardLinks('source.md')).toEqual(['beta.md']);
    expect(reloaded.getBacklinkCount('notes/beta.md')).toBe(0);
  });

  test('warm snapshot reconciliation preserves forward links, dead links and later fuzzy winners', async () => {
    const { index, projectDir: brainDir } = createIndex();
    mkdirSync(join(brainDir, 'notes'));
    const docs = {
      'notes/beta.md': '# Beta',
      'jsx.md': '<Mirror src="beta" anchor="intro" />',
      'complete.md': '[Beta](/beta.md#intro)\n<Mirror src="beta" />',
      'incomplete.md': '[](/beta.md)\n<Mirror src="beta" />',
      'mixed.md': '[[beta#intro]] and [literal](/beta.md#literal)',
    };
    for (const [name, body] of Object.entries(docs)) writeFileSync(join(brainDir, name), body);
    await index.rebuildFromDisk();
    const expected = Object.fromEntries(
      Object.keys(docs).map((name) => [name, index.getForwardLinkEntries(name)]),
    );
    const expectedDead = index.getDeadLinks(Object.keys(docs));
    await index.saveToDisk();
    const reloaded = new BacklinkIndex({ projectDir: brainDir, contentDir: brainDir });
    expect(await reloaded.loadFromDisk()).toBe(true);
    expect(await reloaded.reconcileWithDisk()).toMatchObject({
      added: 0,
      updated: 0,
      deleted: 0,
      changedDocs: [],
    });
    for (const name of Object.keys(docs))
      expect(reloaded.getForwardLinkEntries(name)).toEqual(expected[name]);
    expect(reloaded.getDeadLinks(Object.keys(docs))).toEqual(expectedDead);
    expect(reloaded.getForwardLinkEntries('incomplete.md')).toEqual([
      expect.objectContaining({ target: 'beta', anchor: null, snippet: '<Mirror src="beta" />' }),
      expect.objectContaining({ target: 'beta.md', anchor: null, snippet: null }),
    ]);
    expect(reloaded.getForwardLinks('mixed.md')).toEqual(['beta.md', 'notes/beta.md']);
    reloaded.updateDocumentFromMarkdown('archive/beta.md', '# New fuzzy winner');
    expect(reloaded.getForwardLinks('mixed.md')).toEqual(['archive/beta.md', 'beta.md']);
    expect(reloaded.getForwardLinks('jsx.md')).toEqual(['beta']);
    expect(reloaded.getForwardLinks('complete.md')).toEqual(['beta', 'beta.md']);
  });

  test('graph retains the lexically first incoming anchor under repeated fan-in', () => {
    const { index } = createIndex();
    index.updateDocumentFromMarkdown('target', '# Target');
    for (let i = 99; i >= 0; i--)
      index.updateDocumentFromMarkdown(
        `sources/${String(i).padStart(3, '0')}`,
        `[[target#anchor-${i}]]`,
      );
    const graph = index.getLinkGraph();
    expect(graph.nodes.filter((node) => node.id === 'target')).toEqual([
      { kind: 'doc', id: 'target', documentPath: 'target', anchor: 'anchor-0' },
    ]);
    expect(graph.links).toHaveLength(100);
    index.deleteDocument('sources/000');
    expect(index.getLinkGraph().nodes.find((node) => node.id === 'target')).toEqual({
      kind: 'doc',
      id: 'target',
      documentPath: 'target',
      anchor: 'anchor-1',
    });
  });

  test('snapshot v4 distinguishes wiki-only sources from colliding literal links', async () => {
    const snapshots: string[] = [];
    for (const [body, expectedTargets] of [
      ['[[beta]]', ['notes/beta.md']],
      ['[[beta]]\n[literal](/beta.md)', ['beta.md', 'notes/beta.md']],
    ] as const) {
      const { index, projectDir: brainDir } = createIndex();
      index.updateDocumentFromMarkdown('notes/beta.md', '# Beta');
      index.updateDocumentFromMarkdown('source.md', body);
      expect(index.getForwardLinks('source.md')).toEqual(expectedTargets);
      await index.saveToDisk();
      snapshots.push(
        readFileSync(join(getLocalDir(brainDir), 'cache', 'main', 'backlinks.json'), 'utf8'),
      );
    }
    expect(snapshots[0]).not.toBe(snapshots[1]);
  });

  test('a body-only update replaces edges without an inventory change', () => {
    const { index } = createIndex();
    for (const doc of ['notes/beta.md', 'notes/gamma.md'])
      index.updateDocumentFromMarkdown(doc, '# Target');
    index.updateDocumentFromMarkdown('source', '[[beta]]');
    expect(index.getBacklinkCount('notes/beta.md')).toBe(1);
    index.updateDocumentFromMarkdown('source', '[[GAMMA.md#next]]');
    expect(index.getBacklinks('notes/beta.md')).toEqual([]);
    expect(index.getBacklinkCount('notes/gamma.md')).toBe(1);
    expect(index.getForwardLinkEntries('source')).toEqual([
      {
        kind: 'doc',
        target: 'notes/gamma.md',
        resolved: true,
        anchor: 'next',
        snippet: 'GAMMA.md#next',
      },
    ]);
    expect(index.getOrphans(['notes/beta.md', 'notes/gamma.md'], 'incoming')).toEqual([
      'notes/beta.md',
    ]);
    expect(index.getHubs()).toEqual([{ documentPath: 'notes/gamma.md', count: 1 }]);
    expect(index.getLinkGraph().links).toEqual([{ source: 'source', target: 'notes/gamma.md' }]);
    expect(index.getLinkGraphNeighborhood('notes/beta.md', 1).nodes.map((node) => node.id)).toEqual(
      ['notes/beta.md'],
    );
  });

  test('incrementally maintained relationships equal a fresh rebuild after create, delete and edit walks', () => {
    const documentPaths = [
      'x.md',
      'x.md.md',
      'x.md.md.md',
      'x-md.md',
      'notes/x.md',
      'notes/x.md.md',
      'hub/index.md',
      'hub/hub.md',
      'hub.md/index.md',
      'hub.md/hub.md.md',
      'a/b.md',
      'a-b.md',
      'z/beta.md',
      'a/beta.md',
      'beta.md',
      'beta.md.md',
      'q/beta.md.md',
      '!!!.md',
    ];
    const targets = [
      'x',
      'x.md',
      'X.MD',
      'x.md.md',
      'x.mdx',
      'notes/x.md',
      'hub',
      'hub.md',
      'a/b',
      'A B',
      'a b.md',
      'beta',
      'beta.md',
      'BETA.mdx',
      'q/beta',
      '!!!',
      'x-md',
    ];
    let seed = 0x2f6b;
    const next = (bound: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % bound;
    };
    const names = [...new Set([...documentPaths, ...targets])];
    for (let walk = 0; walk < 40; walk++) {
      const { index } = createIndex();
      const docs = new Map<string, string>();
      for (let step = 0; step < 30; step++) {
        const name = documentPaths[next(documentPaths.length)] as string;
        if (docs.has(name) && next(4) === 0) {
          docs.delete(name);
          index.deleteDocument(name);
        } else {
          const body = Array.from(
            { length: next(3) },
            () => `[[${targets[next(targets.length)]}]]`,
          ).join(' ');
          docs.set(name, body || '# Page');
          index.updateDocumentFromMarkdown(name, body || '# Page');
        }
        index.getLinkGraph();
        const { index: fresh } = createIndex();
        for (const [doc, body] of docs) fresh.updateDocumentFromMarkdown(doc, body);
        for (const target of names) {
          const at = `walk ${walk} step ${step} ${target}`;
          expect(index.getForwardLinks(target), at).toEqual(fresh.getForwardLinks(target));
          expect(index.getBacklinks(target), at).toEqual(fresh.getBacklinks(target));
        }
      }
    }
  });

  test('inventory changes invalidate fuzzy winners, independently for each branch', () => {
    const { index } = createIndex();
    index.updateDocumentFromMarkdown('z/beta', '# Beta');
    index.updateDocumentFromMarkdown('source', '[[beta]]');
    expect(index.getForwardLinks('source')).toEqual(['z/beta']);
    index.updateDocumentFromMarkdown('a/beta', '# Beta');
    expect(index.getForwardLinks('source')).toEqual(['a/beta']);
    index.switchBranch('feature');
    index.updateDocumentFromMarkdown('f/beta', '# Beta');
    index.updateDocumentFromMarkdown('source', '[[beta]]');
    expect(index.getForwardLinks('source')).toEqual(['f/beta']);
    index.switchBranch('main');
    index.deleteDocument('a/beta');
    expect(index.getForwardLinks('source')).toEqual(['z/beta']);
    expect(index.getForwardLinks('source', 'feature')).toEqual(['f/beta']);
  });

  test('global skills cannot steal fuzzy targets while explicit and structural skill links survive', () => {
    const { index } = createIndex();
    const global = skillLivePath('global', 'guide');
    const globalReference = `${global}/references/beta`;
    index.registerGlobalSkillBundleNode(global);
    index.registerGlobalSkillBundleNode(globalReference);
    index.updateDocumentFromMarkdown('z/beta', '# Beta');
    index.updateDocumentFromMarkdown('source', `[[beta]] [[${global}]]`);
    index.updateDocumentFromMarkdown('.agents/skills/project/SKILL.md', '# Project');
    index.updateDocumentFromMarkdown('.agents/skills/project/references/gamma.md', '# Gamma');
    index.updateDocumentFromMarkdown('project-ref', '[[gamma]]');
    expect(index.getForwardLinks('source')).toEqual(
      [global, 'z/beta'].sort((a, b) => a.localeCompare(b)),
    );
    expect(index.getBacklinkCount('z/beta')).toBe(1);
    expect(index.getForwardLinks(global)).toContain(globalReference);
    expect(index.getBacklinks(globalReference)).toContainEqual({
      source: global,
      anchor: null,
      snippet: null,
    });
    expect(index.getForwardLinks('project-ref')).toEqual([
      '.agents/skills/project/references/gamma.md',
    ]);
    expect(index.getForwardLinks('.agents/skills/project/SKILL.md')).toContain(
      '.agents/skills/project/references/gamma.md',
    );
  });

  test('versioned raw-key snapshots query and reconcile without changing their persisted keys', async () => {
    const { index, projectDir: brainDir } = createIndex();
    const cache = join(getLocalDir(brainDir), 'cache/main/backlinks.json');
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(
      cache,
      JSON.stringify({
        version: SNAPSHOT_VERSION,
        backward: {
          beta: [{ source: 'source.md', anchor: 'intro', snippet: 'See Beta', sourceForm: 'wiki' }],
        },
        forward: { 'source.md': ['beta'], 'notes/beta.md': [] },
        externalForward: {},
        sourceLinks: {
          'source.md': [
            { target: 'beta', anchor: 'intro', snippet: 'See Beta', sourceForm: 'wiki' },
          ],
          'notes/beta.md': [],
        },
      }),
    );
    expect(await index.loadFromDisk()).toBe(true);
    expect(index.getBacklinkCount('notes/beta.md')).toBe(1);
    expect(index.getForwardLinks('source.md')).toEqual(['notes/beta.md']);
    await index.saveToDisk();
    const saved = JSON.parse(readFileSync(cache, 'utf8'));
    expect(saved.version).toBe(SNAPSHOT_VERSION);
    expect(saved.forward['source.md']).toEqual(['beta']);
    expect(Object.keys(saved.backward)).toEqual(['beta']);
    mkdirSync(join(brainDir, 'notes'));
    writeFileSync(join(brainDir, 'notes/beta.md'), '# Beta');
    writeFileSync(join(brainDir, 'source.md'), '[[BETA.md#changed]]');
    await index.reconcileWithDisk();
    expect(index.getBacklinks('notes/beta.md')).toEqual([
      { source: 'source.md', anchor: 'changed', snippet: 'BETA.md#changed' },
    ]);
  });
});
