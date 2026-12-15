import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  type LinkGraphNode,
  type LinkGraphResolvedDocumentNode,
  type LinkGraphSuccess,
  LinkGraphSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { createTestServer, fetchLinkGraph, type TestServer } from './test-harness';

const makeTempDir = createTempDirFactory((cleanup) => {
  afterAll(() =>
    runTeardownPhases(async () => {
      await server?.cleanup();
    }, cleanup),
  );
});

let server: TestServer;

beforeAll(async () => {
  const contentDir = realpathSync(makeTempDir('ok-linkgraph-meta-'));

  writeFileSync(
    join(contentDir, 'hub.md'),
    '---\ntitle: Hub Page\ncluster: retrieval\ncategory: concept\ntags: [search, vectors]\n---\n\n# Hub\n\nLinks to [[spoke-a]] and [[spoke-b]], plus [Example](https://example.com/reference).\n',
    'utf-8',
  );
  writeFileSync(
    join(contentDir, 'spoke-a.md'),
    '---\ntitle: Spoke A\ncluster: retrieval\ncategory: method\ntags: [dense, embedding]\n---\n\n# Spoke A\n\nLinks to [[hub]].\n',
    'utf-8',
  );
  writeFileSync(
    join(contentDir, 'spoke-b.md'),
    '---\ntitle: Spoke B\ncluster: planning\ncategory: tool\n---\n\n# Spoke B\n\nLinks to [[hub]].\n',
    'utf-8',
  );
  writeFileSync(
    join(contentDir, 'no-frontmatter.md'),
    '# No Frontmatter\n\nLinks to [[hub]].\n',
    'utf-8',
  );

  server = await createTestServer({ contentDir, keepContentDir: true });
  await wait(1500);
}, HARNESS_BOOT_TIMEOUT_MS);

async function readLinkGraph(): Promise<LinkGraphSuccess> {
  const res = await fetchLinkGraph(server.port);
  return LinkGraphSuccessSchema.parse(await res.json());
}

function documentNode(
  nodes: readonly LinkGraphNode[],
  path: string,
): LinkGraphResolvedDocumentNode | undefined {
  return nodes.find(
    (node): node is LinkGraphResolvedDocumentNode => node.kind === 'document' && node.path === path,
  );
}

describe('link graph metadata enrichment', () => {
  test('doc nodes include cluster, category, tags from frontmatter', async () => {
    const data = await readLinkGraph();
    expect(Array.isArray(data.nodes)).toBe(true);

    const hubNode = documentNode(data.nodes, 'hub.md');
    expect(hubNode).toBeDefined();
    expect(hubNode?.cluster).toBe('retrieval');
    expect(hubNode?.category).toBe('concept');
    expect(hubNode?.tags).toEqual(['search', 'vectors']);

    const spokeA = documentNode(data.nodes, 'spoke-a.md');
    expect(spokeA).toBeDefined();
    expect(spokeA?.cluster).toBe('retrieval');
    expect(spokeA?.category).toBe('method');
    expect(spokeA?.tags).toEqual(['dense', 'embedding']);
  });

  test('doc nodes without tags return an empty tag list', async () => {
    const data = await readLinkGraph();

    const spokeB = documentNode(data.nodes, 'spoke-b.md');
    expect(spokeB).toBeDefined();
    expect(spokeB?.cluster).toBe('planning');
    expect(spokeB?.category).toBe('tool');
    expect(spokeB?.tags).toEqual([]);
  });

  test('doc nodes without frontmatter return no cluster, no category and no tags', async () => {
    const data = await readLinkGraph();

    const noFm = documentNode(data.nodes, 'no-frontmatter.md');
    expect(noFm).toBeDefined();
    expect(noFm?.cluster).toBeNull();
    expect(noFm?.category).toBeNull();
    expect(noFm?.tags).toEqual([]);
  });

  test('external nodes do not have metadata fields', async () => {
    const data = await readLinkGraph();

    const externals = data.nodes.filter((n) => n.kind === 'external');
    expect(externals.map((node) => node.url)).toEqual(['https://example.com/reference']);
    for (const ext of externals) {
      expect(ext).not.toHaveProperty('cluster');
      expect(ext).not.toHaveProperty('category');
      expect(ext).not.toHaveProperty('tags');
    }
  });

  test('multiple distinct cluster values in response', async () => {
    const data = await readLinkGraph();

    const clusters = new Set(
      data.nodes.flatMap((n) => (n.kind === 'document' && n.cluster !== null ? [n.cluster] : [])),
    );
    expect(clusters.size).toBeGreaterThanOrEqual(2);
  });
});
