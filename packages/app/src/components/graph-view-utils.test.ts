import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import {
  buildGraphLinkSignature,
  type GraphDocDisplayState,
  getGraphNodeCanvasRadius,
  getGraphNodePointerRadius,
  getGraphNodeTooltipLabel,
  getGraphNodeVisualState,
  getHashForGraphDocSelection,
  graphDataOf,
  haveSameGraphObjects,
  reconcileGraphData,
  resolveGraphNodeClickAction,
} from './graph-view-utils';

const INDEX = documentIndexOf(
  new Set([storedDocumentPath('notes/alpha.mdx'), storedDocumentPath('foo.mdx')]),
  true,
);

type GraphPhysicsFixture = {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
  __indexColor?: string;
};

type GraphNodeFixture = {
  id: string;
  label: string;
  cluster?: string | null;
} & GraphPhysicsFixture;

type GraphLinkFixture = {
  source: string | { id: string };
  target: string | { id: string };
  __indexColor?: string;
};

describe('getGraphNodeTooltipLabel', () => {
  test('returns plain label for doc nodes without metadata', () => {
    expect(
      getGraphNodeTooltipLabel({
        kind: 'doc',
        id: 'notes/alpha.mdx',
        label: 'Alpha',
        documentPath: 'notes/alpha.mdx',
        anchor: null,
      }),
    ).toBe('Alpha');
  });

  test('falls back to node id when a document label is missing', () => {
    expect(
      getGraphNodeTooltipLabel({
        kind: 'doc',
        id: 'notes/alpha.mdx',
        label: undefined as unknown as string,
        documentPath: 'notes/alpha.mdx',
        anchor: null,
      }),
    ).toBe('notes/alpha.mdx');
  });

  test('returns full URL for external nodes', () => {
    expect(
      getGraphNodeTooltipLabel({
        kind: 'external',
        id: 'external:https://example.com/path',
        label: 'example.com',
        url: 'https://example.com/path',
      }),
    ).toBe('https://example.com/path');
  });

  test('returns HTML with all metadata fields', () => {
    const html = getGraphNodeTooltipLabel({
      kind: 'doc',
      id: 'notes/rag',
      label: 'RAG Patterns',
      documentPath: 'notes/rag',
      anchor: null,
      cluster: 'retrieval',
      category: 'method',
      tags: ['rag', 'embeddings', 'search'],
    });
    expect(html).toContain('RAG Patterns');
    expect(html).toContain('retrieval');
    expect(html).toContain('method');
    expect(html).toContain('rag, embeddings, search');
    expect(html).toContain('<div');
  });

  test('returns HTML with only cluster field', () => {
    const html = getGraphNodeTooltipLabel({
      kind: 'doc',
      id: 'notes/x',
      label: 'X Doc',
      documentPath: 'notes/x',
      anchor: null,
      cluster: 'planning',
    });
    expect(html).toContain('X Doc');
    expect(html).toContain('planning');
    expect(html).not.toContain('category:');
    expect(html).not.toContain('tags:');
  });

  test('returns HTML with only tags field', () => {
    const html = getGraphNodeTooltipLabel({
      kind: 'doc',
      id: 'notes/y',
      label: 'Y Doc',
      documentPath: 'notes/y',
      anchor: null,
      tags: ['alpha', 'beta'],
    });
    expect(html).toContain('Y Doc');
    expect(html).toContain('alpha, beta');
    expect(html).not.toContain('cluster:');
  });

  test('returns plain label when metadata fields are null', () => {
    expect(
      getGraphNodeTooltipLabel({
        kind: 'doc',
        id: 'notes/z',
        label: 'Z Doc',
        documentPath: 'notes/z',
        anchor: null,
        cluster: null,
        category: null,
        tags: null,
      }),
    ).toBe('Z Doc');
  });

  test('returns plain label when tags is empty array', () => {
    expect(
      getGraphNodeTooltipLabel({
        kind: 'doc',
        id: 'notes/w',
        label: 'W Doc',
        documentPath: 'notes/w',
        anchor: null,
        tags: [],
      }),
    ).toBe('W Doc');
  });

  test('escapes HTML characters in metadata values', () => {
    const html = getGraphNodeTooltipLabel({
      kind: 'doc',
      id: 'notes/xss',
      label: '<script>alert("xss")</script>',
      documentPath: 'notes/xss',
      anchor: null,
      cluster: 'a<b',
      tags: ['x&y'],
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('a&lt;b');
    expect(html).toContain('x&amp;y');
  });

  test.each([
    {
      displayState: 'missing' as GraphDocDisplayState,
      heading: 'Broken link',
      detail: 'Create this page, then open it in the editor.',
    },
    {
      displayState: 'folder' as GraphDocDisplayState,
      heading: 'Folder',
      detail: 'Open folder overview',
    },
  ])(
    'returns status-rich HTML for $displayState doc targets',
    ({ displayState, heading, detail }) => {
      const html = getGraphNodeTooltipLabel(
        {
          kind: 'doc',
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
        },
        { displayState },
      );

      expect(html).toContain('<div');
      expect(html).toContain(heading);
      expect(html).toContain(detail);
      expect(html).toContain('Alpha');
    },
  );
});

describe('resolveGraphNodeClickAction', () => {
  test('selects fullscreen document nodes without losing anchor metadata', () => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: 'deep-link',
        },
        'select',
        INDEX,
      ),
    ).toEqual({
      kind: 'select',
      selection: {
        kind: 'doc',
        id: 'notes/alpha.mdx',
        documentPath: 'notes/alpha.mdx',
        label: 'Alpha',
        anchor: 'deep-link',
      },
    });
  });

  test('selects fullscreen document nodes without anchors', () => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
        },
        'select',
        INDEX,
      ),
    ).toEqual({
      kind: 'select',
      selection: {
        kind: 'doc',
        id: 'notes/alpha.mdx',
        documentPath: 'notes/alpha.mdx',
        label: 'Alpha',
        anchor: null,
      },
    });
  });

  test('navigates docked document nodes through fragment anchor hashes', () => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: 'deep-link',
        },
        'navigate',
        INDEX,
      ),
    ).toEqual({
      kind: 'navigate',
      documentPath: 'notes/alpha.mdx',
      hash: '#/notes/alpha.mdx#deep-link',
    });
  });

  test.each([
    ['a listed same-stem owner at its own path', 'document', 'foo.mdx', '#/foo.mdx'],
    ['a folder at its folder address', 'folder', 'notes', '#/notes/'],
    [
      'a missing page at the path a new page would take',
      'missing_document',
      'notes/new',
      '#/notes/new.md',
    ],
  ] as const)('navigates %s', (_case, linkKind, documentPath, hash) => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          linkKind,
          id: documentPath,
          label: documentPath,
          documentPath,
          anchor: null,
        },
        'navigate',
        INDEX,
      ),
    ).toEqual({ kind: 'navigate', documentPath, hash });
  });

  test('navigates a document node to the path the server sent, before the listing names it', () => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          linkKind: 'document',
          id: 'config.yaml',
          label: 'config.yaml',
          documentPath: 'config.yaml',
          path: storedDocumentPath('config.yaml'),
          anchor: null,
        },
        'navigate',
        INDEX,
      ),
    ).toEqual({ kind: 'navigate', documentPath: 'config.yaml', hash: '#/config.yaml' });
  });

  test('does not navigate to a document whose path neither the server nor the listing gave', () => {
    expect(
      resolveGraphNodeClickAction(
        {
          kind: 'doc',
          linkKind: 'document',
          id: 'notes/renamed',
          label: 'Renamed',
          documentPath: 'notes/renamed',
          anchor: null,
        },
        'navigate',
        INDEX,
      ),
    ).toEqual({ kind: 'unresolved' });
  });

  test.each([
    { hashPath: 'notes/alpha.mdx', hash: null, expectedHash: '#/notes/alpha.mdx#deep-link' },
    {
      hashPath: 'project/skill/references/guide.md',
      hash: '#/__skill-file__/project/skill/references/guide.md',
      expectedHash: '#/__skill-file__/project/skill/references/guide.md',
    },
  ])(
    'uses the resolved destination $hashPath for docked navigation',
    ({ hashPath, hash, expectedHash }) => {
      expect(
        resolveGraphNodeClickAction(
          {
            kind: 'doc',
            id: 'alpha',
            label: 'Alpha',
            documentPath: 'alpha',
            anchor: 'deep-link',
          },
          'navigate',
          INDEX,
          { hashPath, hash },
        ),
      ).toEqual({
        kind: 'navigate',
        documentPath: hashPath,
        hash: expectedHash,
      });
    },
  );

  test('keeps external nodes on the new-tab path in both modes', () => {
    const externalNode = {
      kind: 'external' as const,
      id: 'external:https://example.com/docs',
      label: 'example.com',
      url: 'https://example.com/docs',
    };

    expect(resolveGraphNodeClickAction(externalNode, 'navigate', INDEX)).toEqual({
      kind: 'external',
      url: 'https://example.com/docs',
    });
    expect(resolveGraphNodeClickAction(externalNode, 'select', INDEX)).toEqual({
      kind: 'select',
      selection: {
        kind: 'external',
        id: 'external:https://example.com/docs',
        label: 'example.com',
        url: 'https://example.com/docs',
      },
    });
  });
});

describe('getGraphNodeVisualState', () => {
  test('distinguishes active, selected, and active-and-selected document states', () => {
    const node = {
      kind: 'doc' as const,
      id: 'notes/alpha.mdx',
      label: 'Alpha',
      documentPath: 'notes/alpha.mdx',
      anchor: null,
    };

    expect(
      getGraphNodeVisualState(node, {
        activePath: 'notes/current',
        selectedNodeId: null,
      }),
    ).toBe('default');

    expect(
      getGraphNodeVisualState(node, {
        activePath: 'notes/alpha.mdx',
        selectedNodeId: null,
      }),
    ).toBe('active');

    expect(
      getGraphNodeVisualState(node, {
        activePath: 'notes/current',
        selectedNodeId: 'notes/alpha.mdx',
      }),
    ).toBe('selected');

    expect(
      getGraphNodeVisualState(node, {
        activePath: 'notes/alpha.mdx',
        selectedNodeId: 'notes/alpha.mdx',
      }),
    ).toBe('active-selected');
  });

  test('keeps external nodes on their own visual path until selected', () => {
    expect(
      getGraphNodeVisualState(
        {
          kind: 'external',
          id: 'external:https://example.com',
          label: 'example.com',
          url: 'https://example.com',
        },
        {
          activePath: 'notes/alpha.mdx',
          selectedNodeId: null,
        },
      ),
    ).toBe('external');

    expect(
      getGraphNodeVisualState(
        {
          kind: 'external',
          id: 'external:https://example.com',
          label: 'example.com',
          url: 'https://example.com',
        },
        {
          activePath: 'notes/alpha.mdx',
          selectedNodeId: 'external:https://example.com',
        },
      ),
    ).toBe('external-selected');
  });
});

describe('graph node radii', () => {
  test('keeps canvas radii in sync with the visual node states', () => {
    expect(getGraphNodeCanvasRadius('default')).toBe(5);
    expect(getGraphNodeCanvasRadius('external')).toBe(5);
    expect(getGraphNodeCanvasRadius('external-selected')).toBe(7);
    expect(getGraphNodeCanvasRadius('selected')).toBe(7);
    expect(getGraphNodeCanvasRadius('active')).toBe(8);
    expect(getGraphNodeCanvasRadius('active-selected')).toBe(8);
  });

  test('expands pointer radii to include the visible selection ring', () => {
    expect(getGraphNodePointerRadius('default', 2)).toBe(5);
    expect(getGraphNodePointerRadius('external-selected', 2)).toBe(8);
    expect(getGraphNodePointerRadius('selected', 2)).toBe(8);
    expect(getGraphNodePointerRadius('active', 2)).toBe(9);
    expect(getGraphNodePointerRadius('active-selected', 2)).toBe(9);
  });
});

describe('graphDataOf', () => {
  test('keeps the path the server sent for a document node', () => {
    const { nodes } = graphDataOf({
      nodes: [
        {
          key: 'n1',
          kind: 'document',
          target: 'guides/guide.mdx',
          id: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
          path: 'guides/guide.mdx',
          title: 'Guide',
          anchor: null,
          cluster: null,
          category: null,
          tags: [],
          managed: false,
        },
      ],
      links: [],
      truncated: false,
    } as Parameters<typeof graphDataOf>[0]);

    expect(nodes[0]).toMatchObject({ documentPath: 'guides/guide.mdx', path: 'guides/guide.mdx' });
  });

  const document = (key: string) => ({
    kind: 'document' as const,
    id: `doc-${key}`,
    key,
    path: `${key}.md`,
    title: key,
    target: key,
    anchor: null,
    cluster: null,
    category: null,
    tags: [],
    managed: false,
  });

  test('leaves out a node of a kind the app does not know, and every link that touches it', () => {
    const graph = graphDataOf({
      nodes: [
        document('a'),
        { kind: 'unknown', raw: { kind: 'tag', key: 'tag:x' } },
        document('b'),
      ],
      links: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'tag:x' },
        { from: 'tag:x', to: 'b' },
      ],
      truncated: false,
    });
    expect(graph.nodes.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(graph.links).toEqual([{ source: 'a', target: 'b' }]);
  });
});

describe('getHashForGraphDocSelection', () => {
  test('preserves anchors when opening a fullscreen selection', () => {
    expect(
      getHashForGraphDocSelection(INDEX, {
        linkKind: 'document',
        documentPath: 'notes/alpha.mdx',
        label: 'Alpha',
        anchor: 'deep-link',
      }),
    ).toBe('#/notes/alpha.mdx#deep-link');
  });

  test('generates a hash without fragments when anchor is null', () => {
    expect(
      getHashForGraphDocSelection(INDEX, {
        linkKind: 'document',
        documentPath: 'notes/alpha.mdx',
        label: 'Alpha',
        anchor: null,
      }),
    ).toBe('#/notes/alpha.mdx');
  });
});

describe('reconcileGraphData', () => {
  test('preserves settled node physics for unchanged ids while refreshing metadata', () => {
    const previous: {
      nodes: Array<
        {
          kind: 'doc';
          documentPath: string;
          anchor: null;
        } & GraphNodeFixture
      >;
      links: GraphLinkFixture[];
    } = {
      nodes: [
        {
          kind: 'doc',
          id: 'notes/alpha.mdx',
          label: 'Alpha (old)',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
          x: 120,
          y: -40,
          vx: 0.25,
          vy: -0.5,
          fx: null,
          fy: null,
          __indexColor: '#123456',
        },
      ],
      links: [
        {
          source: { id: 'notes/alpha.mdx' },
          target: { id: 'notes/beta' },
          __indexColor: '#abcdef',
        },
      ],
    };

    const next = {
      nodes: [
        {
          kind: 'doc' as const,
          id: 'notes/alpha.mdx',
          label: 'Alpha (new)',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
          cluster: 'planning',
        },
        {
          kind: 'doc' as const,
          id: 'notes/beta',
          label: 'Beta',
          documentPath: 'notes/beta',
          anchor: null,
        },
      ],
      links: [{ source: 'notes/alpha.mdx', target: 'notes/beta' }],
    };

    const reconciled = reconcileGraphData(
      previous as unknown as Parameters<typeof reconcileGraphData>[0],
      next,
    );
    const alpha = reconciled.nodes[0] as GraphNodeFixture;
    const beta = reconciled.nodes[1] as GraphNodeFixture;
    const link = reconciled.links[0] as unknown as GraphLinkFixture;

    expect(alpha.label).toBe('Alpha (new)');
    expect(alpha.cluster).toBe('planning');
    expect(alpha.x).toBe(120);
    expect(alpha.y).toBe(-40);
    expect(alpha.vx).toBe(0.25);
    expect(alpha.vy).toBe(-0.5);
    expect(alpha.__indexColor).toBe('#123456');
    expect(beta.x).toBeUndefined();
    expect(beta.y).toBeUndefined();
    expect(link.__indexColor).toBe('#abcdef');
  });

  test('does not carry physics state forward for nodes absent from next', () => {
    const previous = {
      nodes: [
        {
          kind: 'doc' as const,
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
          x: 10,
          y: 20,
        },
        {
          kind: 'doc' as const,
          id: 'notes/removed',
          label: 'Removed',
          documentPath: 'notes/removed',
          anchor: null,
          x: 99,
          y: 99,
        },
      ],
      links: [],
    };

    const next = {
      nodes: [
        {
          kind: 'doc' as const,
          id: 'notes/alpha.mdx',
          label: 'Alpha',
          documentPath: 'notes/alpha.mdx',
          anchor: null,
        },
        {
          kind: 'doc' as const,
          id: 'notes/new',
          label: 'New',
          documentPath: 'notes/new',
          anchor: null,
        },
      ],
      links: [],
    };

    const reconciled = reconcileGraphData(
      previous as unknown as Parameters<typeof reconcileGraphData>[0],
      next,
    );

    expect(reconciled.nodes).toHaveLength(2);
    const ids = reconciled.nodes.map((n) => n.id);
    expect(ids).not.toContain('notes/removed');
    const alpha = reconciled.nodes.find((n) => n.id === 'notes/alpha.mdx') as GraphNodeFixture;
    expect(alpha.x).toBe(10);
    expect(alpha.y).toBe(20);
    const newNode = reconciled.nodes.find((n) => n.id === 'notes/new') as GraphNodeFixture;
    expect(newNode.x).toBeUndefined();
    expect(newNode.y).toBeUndefined();
  });
});

describe('buildGraphLinkSignature', () => {
  test('normalizes force-graph object endpoints back to stable id signatures', () => {
    expect(
      buildGraphLinkSignature([
        { source: 'notes/alpha.mdx', target: 'notes/beta' },
        {
          source: { id: 'notes/beta' },
          target: { id: 'notes/gamma' },
        },
      ] as unknown as Parameters<typeof buildGraphLinkSignature>[0]),
    ).toBe('notes/alpha.mdx>notes/beta,notes/beta>notes/gamma');
  });
});

describe('reconcileGraphData birth times', () => {
  const doc = (id: string) => ({
    kind: 'doc' as const,
    id,
    label: id,
    documentPath: id,
    anchor: null,
  });
  const NOW = 1_000_000;

  test('surviving links keep their original bornAt across updates', () => {
    const first = reconcileGraphData(
      { nodes: [], links: [] },
      { nodes: [doc('a'), doc('b')], links: [{ source: 'a', target: 'b' }] },
      NOW,
    );
    const second = reconcileGraphData(
      first,
      { nodes: [doc('a'), doc('b'), doc('c'), doc('d')], links: [{ source: 'a', target: 'b' }] },
      NOW + 5_000,
    );
    expect(second.links[0]?.bornAt).toBe(first.links[0]?.bornAt);
  });

  test('new nodes and links receive the current birth time', () => {
    const merged = reconcileGraphData(
      { nodes: [], links: [] },
      { nodes: [doc('a'), doc('b')], links: [{ source: 'a', target: 'b' }] },
      NOW,
    );
    expect(merged.nodes.every((node) => node.bornAt === NOW)).toBe(true);
    expect(merged.links[0]?.bornAt).toBe(NOW);
  });
});

describe('haveSameGraphObjects', () => {
  test('recognizes unchanged graph objects across new view arrays', () => {
    const node = { kind: 'doc' as const, id: 'a', documentPath: 'a', label: 'A', anchor: null };
    const link = { source: 'a', target: 'a' };
    const data = { nodes: [node], links: [link] };
    expect(haveSameGraphObjects(data, { nodes: [...data.nodes], links: [...data.links] })).toBe(
      true,
    );
    expect(haveSameGraphObjects(data, { nodes: [{ ...node }], links: [link] })).toBe(false);
    expect(haveSameGraphObjects(data, { nodes: [node], links: [{ ...link }] })).toBe(false);
    expect(haveSameGraphObjects(data, { nodes: [], links: [] })).toBe(false);
  });
});
