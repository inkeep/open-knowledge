import type { Node as PMNode } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  loadBuiltInFixtures,
  loadGfmExamples,
  loadIndentedJsxFixtures,
} from '../../core/src/markdown/fixtures/index.ts';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';
import { mdManager, schema } from './md-manager.ts';

interface CorpusEntry {
  readonly name: string;
  readonly source: string;
}

interface Corpus {
  readonly corpus: string;
  readonly entries: readonly CorpusEntry[];
}

const CORPORA: readonly Corpus[] = [
  {
    corpus: 'GFM examples',
    entries: loadGfmExamples().map((example, i) => ({
      name: `[${example.section}] example ${i + 1}`,
      source: example.markdown,
    })),
  },
  {
    corpus: 'built-in JSX components',
    entries: loadBuiltInFixtures().map((fixture) => ({
      name: fixture.componentName,
      source: fixture.blockForm,
    })),
  },
  {
    corpus: 'indented JSX containers',
    entries: loadIndentedJsxFixtures().map((fixture) => ({
      name: fixture.name,
      source: fixture.source,
    })),
  },
];

function parse(markdown: string): PMNode {
  return schema.nodeFromJSON(mdManager.parseWithFallback(markdown));
}

function serialize(node: PMNode): string {
  return mdManager.serialize(node.toJSON());
}

const DERIVE_SOURCES = {
  drained: (typed: PMNode) => parse(serialize(typed)),
  original: (_typed: PMNode, source: string) => parse(source),
} as const satisfies Record<string, (typed: PMNode, source: string) => PMNode>;

type DeriveSource = keyof typeof DERIVE_SOURCES;

const DERIVE_SOURCE_NAMES = Object.keys(DERIVE_SOURCES) as DeriveSource[];

function typeSpaceAtEveryTextblockEnd(node: Y.XmlFragment | Y.XmlElement): void {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (!schema.nodes[child.nodeName]?.isTextblock) {
      typeSpaceAtEveryTextblockEnd(child);
      continue;
    }
    const last = child.length > 0 ? child.get(child.length - 1) : null;
    if (last instanceof Y.XmlText) last.insert(last.length, ' ', {});
    else child.insert(child.length, [new Y.XmlText(' ')]);
  }
}

interface TypedRederive {
  readonly derived: PMNode;
  readonly target: PMNode;
}

function rederiveTyped(source: string, from: DeriveSource): TypedRederive {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  doc.transact(() => {
    updateYFragment(doc, fragment, parse(source), { mapping: new Map(), isOMark: new Map() });
  });
  doc.transact(() => typeSpaceAtEveryTextblockEnd(fragment));
  const typed = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  const derived = DERIVE_SOURCES[from](typed, source);
  return { derived, target: withPreservedFragmentOnlyState(fragment, schema, derived) };
}

describe.each(CORPORA)(
  'a re-derive over the $corpus corpus after a space is typed at every textblock end',
  ({ entries }) => {
    describe.each(DERIVE_SOURCE_NAMES)('from the %s source', (from) => {
      test.each(entries)('$name serializes exactly like the derived document', ({ source }) => {
        const { derived, target } = rederiveTyped(source, from);
        expect(serialize(target)).toBe(serialize(derived));
      });

      test('keeps a typed space in at least one entry', () => {
        const carried = entries.filter(({ source }) => {
          const { derived, target } = rederiveTyped(source, from);
          return !target.eq(derived);
        });
        expect(carried.length).toBeGreaterThan(0);
      });
    });
  },
);
