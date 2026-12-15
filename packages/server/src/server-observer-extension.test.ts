import { Document, Hocuspocus } from '@hocuspocus/server';
import {
  applyFastDiff,
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRangesByThread,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody, deriveFragmentFromYtext } from './bridge-intake.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { EMPTY_FRAGMENT_SEED_ORIGIN } from './empty-fragment-seed-origin.ts';
import { mdManager, schema, structureMdManager } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import {
  createParseEquivalenceMemo,
  type ParseEquivalenceVerdictStore,
} from './parse-equivalence-memo.ts';
import {
  createServerObserverExtension,
  readBridgeAttachCheck,
  readBridgeAttachment,
  readBridgeParseEquivalence,
  reattachBridgeObservers,
  type ServerObserverExtensionOptions,
} from './server-observer-extension.ts';
import { OBSERVER_SYNC_ORIGIN, setupServerObservers } from './server-observers.ts';

const docExtensions = createDocExtensions();

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function load(
  source: string,
  renderedSource: string,
  name = 'notes',
  markdown: typeof mdManager = mdManager,
  extension: Partial<ServerObserverExtensionOptions> = {},
  seeded: (document: Y.Doc) => void = () => {},
) {
  const updates: unknown[] = [];
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          document.transact(() => {
            composeAndWriteRawBody(document, renderedSource, 'agent');
            applyFastDiff(document.getText('source'), renderedSource, source);
          });
          document.on('update', (_update: Uint8Array, origin: unknown) => updates.push(origin));
          seeded(document);
        },
      },
      createServerObserverExtension({ docExtensions, mdManager: markdown, schema, ...extension }),
    ],
  });
  cleanups.push(() =>
    Promise.all(
      [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
    ),
  );
  const connection = await hocuspocus.openDirectConnection(name);
  cleanups.push(() => connection.disconnect());
  return { document: connection.document, updates, hocuspocus };
}

function rendered(document: Y.Doc): string {
  return mdManager.serialize(
    yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema).toJSON(),
  );
}

test('attach derives a stale fragment while preserving exact source and frontmatter bytes', async () => {
  const source = '---\r\ntitle: Notes\r\n---\r\n\n# Current\n\nBody  \n';
  const { document, updates } = await load(source, '# Previous\n');
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document)).toContain('# Current');
  expect(rendered(document)).not.toContain('Previous');
  expect(updates).toEqual([OBSERVER_SYNC_ORIGIN]);
});

test.each([
  ['empty source', '', 'Old body\n'],
  ['text-only stored state', 'New body\n', ''],
])('attach repairs %s', async (_label, source, previous) => {
  const { document, updates } = await load(source, previous);
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document).trim()).toBe(source.trim());
  expect(updates).toEqual([OBSERVER_SYNC_ORIGIN]);
});

function blockNames(document: Y.Doc): string[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((node) => (node instanceof Y.XmlElement ? node.nodeName : 'text'));
}

test.each([
  ['a self-closing unknown component', '<UnknownWidget foo="bar" />\n'],
  ['an unknown component with a body', '<UnknownWidget>\n\nBody.\n\n</UnknownWidget>\n'],
  ['a flow expression', '{/* a note */}\n'],
])(
  'attach turns a stored structural block for %s into one source block with the same bytes',
  async (_label, source) => {
    const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
      writeStructuralFragment(stored, source);
      expect(blockNames(stored)).toEqual(['jsxComponent']);
    });
    expect(blockNames(document)).toEqual(['rawMdxFallback']);
    expect(document.getText('source').toString()).toBe(source);
    expect(rendered(document)).toBe(source);
  },
);

function writeStructuralFragment(stored: Y.Doc, source: string) {
  updateYFragment(
    stored,
    stored.getXmlFragment('default'),
    schema.nodeFromJSON(structureMdManager.parse(source)),
    { mapping: new Map(), isOMark: new Map() },
  );
}

function firstElementNamed(document: Y.Doc, name: string): Y.XmlElement {
  const found = document
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === name)
    .next().value;
  if (!(found instanceof Y.XmlElement)) throw new Error(`no ${name} in the fragment`);
  return found;
}

test('attach upgrades a stored unknown component and leaves the other blocks and their attributes as they were', async () => {
  const source = 'Intro.\n\n<UnknownWidget foo="bar" />\n\n| a | b |\n| - | - |\n| c | d |\n';
  let storedParagraph: Y.XmlElement | undefined;
  const { document, updates } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, source);
    firstElementNamed(stored, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
    storedParagraph = firstElementNamed(stored, 'paragraph');
  });
  expect(blockNames(document)).toEqual(['paragraph', 'rawMdxFallback', 'table']);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
  expect(updates.filter((origin) => origin === OBSERVER_SYNC_ORIGIN)).toHaveLength(1);
});

function writeFragment(stored: Y.Doc, node: PmNode) {
  updateYFragment(stored, stored.getXmlFragment('default'), node, {
    mapping: new Map(),
    isOMark: new Map(),
  });
}

test('attach keeps a source block between two stored unknown components with the same bytes at its place', async () => {
  const source = '<UnknownWidget />\n\n<UnknownWidget />\n\n<UnknownWidget />\n';
  let storedMiddle: unknown;
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    const structural = schema.nodeFromJSON(structureMdManager.parse(source));
    const current = schema.nodeFromJSON(mdManager.parse(source));
    writeFragment(
      stored,
      schema.node('doc', null, [structural.child(0), current.child(1), structural.child(2)]),
    );
    expect(blockNames(stored)).toEqual(['jsxComponent', 'rawMdxFallback', 'jsxComponent']);
    storedMiddle = stored.getXmlFragment('default').get(1);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback', 'rawMdxFallback', 'rawMdxFallback']);
  expect(document.getXmlFragment('default').get(1)).toBe(storedMiddle);
  expect(rendered(document)).toBe(source);
});

test('attach takes the bytes of an unknown component from the source when the stored block is older', async () => {
  const older = '<UnknownWidget>\n\n**`code`**\n\n</UnknownWidget>\n';
  const source = '<UnknownWidget>\n\n`code`\n\n</UnknownWidget>\n';
  const { document } = await load(source, older, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, older);
    expect(blockNames(stored)).toEqual(['jsxComponent']);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback']);
  expect(document.getText('source').toString()).toBe(source);
  expect(rendered(document)).toBe(source);
});

function rangeOf(doc: PmNode, phrase: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) found = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (found === null) throw new Error(`phrase not found: ${phrase}`);
  return found;
}

function withThread(doc: PmNode, phrase: string, threadId: string): PmNode {
  const { from, to } = rangeOf(doc, phrase);
  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  return transform.doc;
}

function threadPassages(document: Y.Doc): Record<string, string[]> {
  const doc = yXmlFragmentToProseMirrorRootNode(document.getXmlFragment('default'), schema);
  return Object.fromEntries(
    [...findCommentThreadRangesByThread(doc)].map(([threadId, pieces]) => [
      threadId,
      pieces.map((piece) => doc.textBetween(piece.from, piece.to)),
    ]),
  );
}

test('attach leaves the comment marks outside a stored unknown component as they were', async () => {
  const source =
    'Intro.\n\n<UnknownWidget>\n\nBody text with **bold** end.\n\n</UnknownWidget>\n\nAfter.\n';
  let storedParagraph: Y.XmlElement | undefined;
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    let marked = schema.nodeFromJSON(structureMdManager.parse(source));
    marked = withThread(marked, 'Intro', 'on-a-neighbor');
    marked = withThread(marked, 'Body', 'in-the-component');
    marked = withThread(marked, 'text', 'across-the-edge');
    marked = withThread(marked, 'After', 'across-the-edge');
    writeFragment(stored, marked);
    expect(blockNames(stored)).toEqual(['paragraph', 'jsxComponent', 'paragraph']);
    storedParagraph = firstElementNamed(stored, 'paragraph');
  });
  expect(blockNames(document)).toEqual(['paragraph', 'rawMdxFallback', 'paragraph']);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(threadPassages(document)).toEqual({
    'on-a-neighbor': ['Intro'],
    'across-the-edge': ['After'],
  });
});

test('attach takes the bytes of an unknown component from its place in the source when the old bytes are elsewhere on the page', async () => {
  const fence = '```mdx\n<UnknownWidget>\n\n**`code`**\n\n</UnknownWidget>\n```\n';
  const older = `<UnknownWidget>\n\n**\`code\`**\n\n</UnknownWidget>\n\n${fence}`;
  const source = `<UnknownWidget>\n\n\`code\`\n\n</UnknownWidget>\n\n${fence}`;
  const { document } = await load(source, older, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, older);
    expect(blockNames(stored)).toEqual(['jsxComponent', 'codeBlock']);
  });
  expect(blockNames(document)).toEqual(['rawMdxFallback', 'codeBlock']);
  expect(rendered(document)).toBe(source);
});

test('attach upgrades a stored unknown component in a blockquote and leaves a column width as it was', async () => {
  const source =
    '> <UnknownWidget>\n>\n> Body.\n>\n> </UnknownWidget>\n\n| a | b |\n| - | - |\n| c | d |\n';
  const { document } = await load(source, source, 'notes', mdManager, {}, (stored) => {
    writeStructuralFragment(stored, source);
    expect(firstElementNamed(stored, 'jsxComponent').parent).toBe(
      firstElementNamed(stored, 'blockquote'),
    );
    firstElementNamed(stored, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
  });
  expect(firstElementNamed(document, 'rawMdxFallback').parent).toBe(
    firstElementNamed(document, 'blockquote'),
  );
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test('attach upgrades a stored unknown component when the source holds blank lines that the stored blocks do not', async () => {
  const stored = 'Intro.\n\n<UnknownWidget foo="bar" />\n\n| a | b |\n| - | - |\n| c | d |\n';
  const source = stored.replace('Intro.\n\n', 'Intro.\n\n\n\n');
  let storedParagraph: Y.XmlElement | undefined;
  const { document } = await load(source, source, 'notes', mdManager, {}, (storedDoc) => {
    writeStructuralFragment(storedDoc, stored);
    expect(blockNames(storedDoc)).toEqual(['paragraph', 'jsxComponent', 'table']);
    firstElementNamed(storedDoc, 'tableCell').setAttribute('colwidth', [120] as unknown as string);
    storedParagraph = firstElementNamed(storedDoc, 'paragraph');
  });
  expect(blockNames(document)).toEqual(['paragraph', 'rawMdxFallback', 'table']);
  expect(firstElementNamed(document, 'paragraph')).toBe(storedParagraph);
  expect(firstElementNamed(document, 'tableCell').getAttribute('colwidth')).toEqual([120]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test('attach upgrades a stored unknown component and leaves the stored empty paragraphs beside it as they were', async () => {
  const source = 'Intro.\n\n\n\n<UnknownWidget foo="bar" />\n\nAfter.\n';
  let storedBlocks: unknown[] = [];
  const { document } = await load(source, source, 'notes', mdManager, {}, (storedDoc) => {
    writeStructuralFragment(storedDoc, source);
    expect(blockNames(storedDoc)).toEqual([
      'paragraph',
      'paragraph',
      'paragraph',
      'jsxComponent',
      'paragraph',
    ]);
    storedBlocks = storedDoc.getXmlFragment('default').toArray();
  });
  const blocks = document.getXmlFragment('default').toArray();
  expect(blockNames(document)).toEqual([
    'paragraph',
    'paragraph',
    'paragraph',
    'rawMdxFallback',
    'paragraph',
  ]);
  for (const index of [0, 1, 2, 4]) expect(blocks[index]).toBe(storedBlocks[index]);
  expect(readBridgeAttachCheck(document)).toBe('bytes-match');
  expect(document.getText('source').toString()).toBe(source);
});

test.each([
  ['exact match', 'Current body\n'],
  ['bridge whitespace tolerance', '\nCurrent body\n\n'],
  ['parse equivalence', '> quote\nlazy continuation\n'],
  ['frontmatter', '---\ntitle: Notes\n---\n\nCurrent body\n'],
])('attach preserves matching fragment items for %s', async (_label, source) => {
  const { document, updates, hocuspocus } = await load(source, source);
  const before = Y.encodeStateAsUpdate(document);
  const second = await hocuspocus.openDirectConnection('notes');
  cleanups.push(() => second.disconnect());
  expect(second.document).toBe(document);
  expect(document.getText('source').toString()).toBe(source);
  expect(Y.encodeStateAsUpdate(document)).toEqual(before);
  expect(updates).toEqual([]);
});

function countingMarkdown() {
  const calls = { serialize: 0, parse: 0 };
  const counted = new Proxy(mdManager, {
    get(target, property) {
      if (property === 'serialize')
        return (json: Parameters<typeof mdManager.serialize>[0]) => {
          calls.serialize += 1;
          return target.serialize(json);
        };
      if (property === 'parseWithFallback')
        return (...args: Parameters<typeof mdManager.parseWithFallback>) => {
          calls.parse += 1;
          return target.parseWithFallback(...args);
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { calls, counted };
}

test.each([
  ['the serializer reproduces', '# Log\n\n- Current entry\n', { serialize: 1, parse: 0 }],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n', { serialize: 2, parse: 1 }],
])(
  'attaching a stored page whose source %s renders its fragment once and parses its source at most once',
  async (_label, source, expected) => {
    const { calls, counted } = countingMarkdown();
    const { document, updates } = await load(source, source, 'notes', counted);
    expect(readBridgeAttachment(document)).toBe('attached');
    expect(document.getText('source').toString()).toBe(source);
    expect(updates).toEqual([]);
    expect(calls).toEqual(expected);
  },
);

test.each([
  ['the serializer reproduces its source', '# Log\n\n- Current entry\n', undefined, 'bytes-match'],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n', undefined, 'parse-equivalent'],
  ['its fragment is stale', '# Current\n', '# Previous\n', 'rebuilt'],
  ['no fragment ever matches its source', 'Pasted\u0000output\n', undefined, 'rebuilt-no-change'],
] as const)(
  'a load of a page where %s records the attach check as %s',
  async (_label, source, previous, expected) => {
    const { document } = await load(source, previous ?? source);
    expect(readBridgeAttachCheck(document)).toBe(expected);
  },
);

function observerAMerges() {
  const metrics = getMetrics();
  return {
    divergedSourceMerges: metrics.observerAPathBFires + metrics.observerAPathBFiresSuppressed,
    settledSourceMerges: metrics.observerAResidualMergeRuns,
  };
}

function editEntry(document: Y.Doc, from: string, to: string) {
  const fragment = document.getXmlFragment('default');
  const body = rendered(document);
  const before = observerAMerges();
  updateYFragment(
    document,
    fragment,
    schema.nodeFromJSON(mdManager.parse(body.replace(from, to))),
    {
      mapping: new Map(),
      isOMark: new Map(),
    },
  );
  const after = observerAMerges();
  return {
    divergedSourceMerges: after.divergedSourceMerges - before.divergedSourceMerges,
    settledSourceMerges: after.settledSourceMerges - before.settledSourceMerges,
  };
}

function attachDirectly(source: string) {
  const document = new Y.Doc();
  document.transact(() => composeAndWriteRawBody(document, source, 'agent'));
  const detach = setupServerObservers({
    doc: document,
    xmlFragment: document.getXmlFragment('default'),
    ytext: document.getText('source'),
    mdManager,
    schema,
    docName: 'notes',
  });
  cleanups.push(async () => detach());
  return document;
}

test('the first edit to a loaded page whose stale rich text was rebuilt lands as it does after attaching the observers directly', async () => {
  const source = '# Log\n\n- Current entry\n';
  const { document } = await load(source, '# Log\n\n- Previous entry\n');
  expect(readBridgeAttachCheck(document)).toBe('rebuilt');
  const direct = attachDirectly(source);
  const loadedEdit = editEntry(document, 'Current entry', 'Current entry, edited');
  const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
  expect(loadedEdit).toEqual(directEdit);
  expect(document.getText('source').toString()).toBe(
    source.replace('Current entry', 'Current entry, edited'),
  );
  expect(rendered(document)).toBe(rendered(direct));
});

test.each([
  ['the serializer reproduces', '# Log\n\n- Current entry\n'],
  ['only parse equivalence accepts', '# Log\n\n-\tCurrent entry\n'],
])(
  'the first edit to a loaded page whose source %s lands as it does after attaching the observers directly',
  async (_label, source) => {
    const { document } = await load(source, source);
    const direct = attachDirectly(source);
    const loadedEdit = editEntry(document, 'Current entry', 'Current entry, edited');
    const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
    expect(loadedEdit).toEqual(directEdit);
    expect(document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(document.getText('source').toString()).toBe(
      source.replace('Current entry', 'Current entry, edited'),
    );
    expect(rendered(document)).toBe(rendered(direct));
  },
);

function verdictStore(): ParseEquivalenceVerdictStore {
  const entries = new Map<string, unknown>();
  return {
    get: (key) => structuredClone(entries.get(key)),
    put: (key, value) => {
      entries.set(key, structuredClone(value));
    },
  };
}

async function loadCounting(
  source: string,
  extension: Partial<ServerObserverExtensionOptions>,
  name = 'notes',
) {
  const { calls, counted } = countingMarkdown();
  const loaded = await load(source, source, name, counted, extension);
  return { ...loaded, calls };
}

const RESTING_ONLY_UNDER_PARSE_EQUIVALENCE = [
  ['a character the serializer escapes', '# Log\n\n- Current entry took ~1h44m\n', 'bytes-match'],
  ['a tab after its list marker', '# Log\n\n-\tCurrent entry\n', 'parse-equivalent'],
] as const;

test.each(RESTING_ONLY_UNDER_PARSE_EQUIVALENCE)(
  'a reload of a page with %s reuses the verdict the previous load remembered instead of parsing the page again',
  async (_label, source, attachCheck) => {
    const store = verdictStore();
    const first = await loadCounting(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(first.calls.parse).toBe(1);
    expect(readBridgeParseEquivalence(first.document)).toBe('computed');
    expect(readBridgeAttachCheck(first.document)).toBe(attachCheck);

    const second = await loadCounting(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(second.calls.parse).toBe(0);
    expect(readBridgeParseEquivalence(second.document)).toBe('recalled');
    expect(readBridgeAttachCheck(second.document)).toBe(attachCheck);
    expect(readBridgeAttachment(second.document)).toBe('attached');
    expect(second.updates).toEqual([]);
    expect(second.document.getText('source').toString()).toBe(source);

    const direct = attachDirectly(source);
    const recalledEdit = editEntry(second.document, 'Current entry', 'Current entry, edited');
    const directEdit = editEntry(direct, 'Current entry', 'Current entry, edited');
    expect(recalledEdit).toEqual(directEdit);
    expect(second.document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(rendered(second.document)).toBe(rendered(direct));
  },
);

test.each([
  ['under another build', 'build-2', '# Log\n\n- Current entry took ~1h44m\n', 'notes'],
  ['for other text', 'build-1', '# Log\n\n- Current entry took ~2h\n', 'notes'],
  ['for another page', 'build-1', '# Log\n\n- Current entry took ~1h44m\n', 'other'],
])('a verdict remembered %s is not reused', async (_label, build, source, name) => {
  const store = verdictStore();
  await loadCounting('# Log\n\n- Current entry took ~1h44m\n', {
    parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
  });
  const reload = await loadCounting(
    source,
    { parseEquivalenceMemo: createParseEquivalenceMemo(store, build) },
    name,
  );
  expect(reload.calls.parse).toBe(1);
  expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
});

test.each(RESTING_ONLY_UNDER_PARSE_EQUIVALENCE)(
  'a page with %s whose parse resolves an embed is checked again on every load',
  async (_label, page) => {
    const source = `${page}\n![[diagram.png]]\n`;
    const store = verdictStore();
    const resolved: string[] = [];
    const extension = {
      resolveEmbed: (basename: string) => {
        resolved.push(basename);
        return `assets/${basename}`;
      },
    };
    await loadCounting(source, {
      ...extension,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(resolved).toContain('diagram.png');
    const reload = await loadCounting(source, {
      ...extension,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1'),
    });
    expect(reload.calls.parse).toBeGreaterThan(0);
    expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
  },
);

test('a load whose verdict store fails checks the page and attaches as it would without one', async () => {
  const failures: string[] = [];
  const failing: ParseEquivalenceVerdictStore = {
    get: () => {
      failures.push('get');
      throw new Error('storage reset');
    },
    put: () => {
      failures.push('put');
      throw new Error('storage reset');
    },
  };
  const source = '# Log\n\n- Current entry took ~1h44m\n';
  const loaded = await loadCounting(source, {
    parseEquivalenceMemo: createParseEquivalenceMemo(failing, 'build-1'),
  });
  expect(failures).toContain('get');
  expect(failures).toContain('put');
  expect(loaded.calls.parse).toBe(1);
  expect(readBridgeAttachment(loaded.document)).toBe('attached');
  expect(loaded.document.getText('source').toString()).toBe(source);
});

test('a verdict an earlier release remembered for a page is still reused', async () => {
  const store = verdictStore();
  store.put('parse-equivalence:v1:q1qpcHTEVKBjIFfnBCINmmZ4-_dzoKWAb8CbgXOwcwk', [
    'rWwmwKRxkAh00D3KsCfwxISo7BHzwScoNDzmcZ57AiA',
  ]);
  const reload = await loadCounting('# Log\n\n- Current entry took ~1h44m\n', {
    parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
  });
  expect(reload.calls.parse).toBe(0);
  expect(readBridgeParseEquivalence(reload.document)).toBe('recalled');
});

async function loadCountingWholePageWork(
  source: string,
  extension: Partial<ServerObserverExtensionOptions>,
  seed: (document: Y.Doc) => void = () => {},
) {
  const parse = vi.spyOn(mdManager, 'parseWithFallback');
  const serialize = vi.spyOn(mdManager, 'serialize');
  const restore = () => {
    parse.mockRestore();
    serialize.mockRestore();
  };
  cleanups.push(async () => restore());
  const loaded = await load(source, source, 'notes', mdManager, extension, (document) => {
    seed(document);
    parse.mockClear();
    serialize.mockClear();
  });
  const work = { parse: parse.mock.calls.length, serialize: serialize.mock.calls.length };
  restore();
  return { ...loaded, work };
}

const NO_FRAGMENT_MATCHES = [
  ['a character no rich text can hold', 'Pasted\u0000output\n'],
  ['that character under frontmatter', '---\ntitle: Log\n---\n\nPasted\u0000output\n'],
] as const;

test.each(NO_FRAGMENT_MATCHES)(
  'a reload of a page with %s, which rebuilding from its source leaves unchanged, parses nothing once a previous load remembered that',
  async (_label, source) => {
    const store = verdictStore();
    const memo = () => createParseEquivalenceMemo(store, 'build-1', 'rebuild-1');
    const first = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
    expect(readBridgeAttachCheck(first.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(first.document)).toBe('computed');

    const second = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
    expect(second.work).toEqual({ parse: 0, serialize: 1 });
    expect(readBridgeAttachCheck(second.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(second.document)).toBe('recalled');
    expect(readBridgeAttachment(second.document)).toBe('attached');
    expect(second.updates).toEqual([]);
    expect(second.document.getText('source').toString()).toBe(source);

    const direct = attachDirectly(source);
    const recalledEdit = editEntry(second.document, 'output', 'output, edited');
    const directEdit = editEntry(direct, 'output', 'output, edited');
    expect(recalledEdit).toEqual(directEdit);
    expect(second.document.getText('source').toString()).toBe(direct.getText('source').toString());
    expect(rendered(second.document)).toBe(rendered(direct));
  },
);

test('a page no rich text can match, first loaded with stale rich text, is remembered once rebuilding it changes nothing and then loads without parsing', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  const memo = () => createParseEquivalenceMemo(store, 'build-1', 'rebuild-1');
  const stale = await load(source, 'Previous output\n', 'notes', mdManager, {
    parseEquivalenceMemo: memo(),
  });
  expect(readBridgeAttachCheck(stale.document)).toBe('rebuilt');
  expect(readBridgeParseEquivalence(stale.document)).toBe('computed');

  const rebuilt = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
  expect(readBridgeAttachCheck(rebuilt.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(rebuilt.document)).toBe('computed');

  const steady = await loadCountingWholePageWork(source, { parseEquivalenceMemo: memo() });
  expect(steady.work).toEqual({ parse: 0, serialize: 1 });
  expect(readBridgeAttachCheck(steady.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(steady.document)).toBe('recalled');
});

test('a page whose stale rich text a load rebuilt is rebuilt again when the same stale state loads a second time', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  for (const _load of [1, 2]) {
    const stale = await load(source, 'Previous output\n', 'notes', mdManager, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    expect(readBridgeAttachCheck(stale.document)).toBe('rebuilt');
    expect(rendered(stale.document)).not.toContain('Previous');
  }
});

test('a page whose parse check threw is checked again on its next load instead of being remembered', async () => {
  const source = 'Pasted\u0000output\n';
  const store = verdictStore();
  const failingParse = new Proxy(mdManager, {
    get(target, property) {
      if (property === 'parseWithFallback')
        return () => {
          throw new Error('parser unavailable');
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  for (const _load of [1, 2]) {
    const loaded = await load(source, source, 'notes', failingParse, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    expect(readBridgeAttachment(loaded.document)).toBe('attached');
    expect(readBridgeAttachCheck(loaded.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(loaded.document)).toBe('computed');
  }
});

test.each([
  ['under another rebuild code', 'build-1', 'rebuild-2', 'Pasted\u0000output\n'],
  ['under another parse code', 'build-2', 'rebuild-1', 'Pasted\u0000output\n'],
  ['for other text', 'build-1', 'rebuild-1', 'Pasted\u0000output, edited\n'],
  ['when the reload has no rebuild code', 'build-1', undefined, 'Pasted\u0000output\n'],
])(
  'a remembered verdict that rebuilding a page changes nothing is not reused %s',
  async (_label, build, rebuild, source) => {
    const store = verdictStore();
    await loadCountingWholePageWork('Pasted\u0000output\n', {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    });
    const reload = await loadCountingWholePageWork(source, {
      parseEquivalenceMemo: createParseEquivalenceMemo(store, build, rebuild),
    });
    expect(reload.work.parse).toBeGreaterThan(0);
    expect(readBridgeAttachCheck(reload.document)).toBe('rebuilt-no-change');
    expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
  },
);

test('a page no rich text can match whose parse resolves an embed is checked again on every load', async () => {
  const source = 'Pasted\u0000output\n\n![[diagram.png]]\n';
  const store = verdictStore();
  const resolved: string[] = [];
  const resolveEmbed = (basename: string) => {
    resolved.push(basename);
    return `assets/${basename}`;
  };
  const storedThroughTheResolver = (document: Y.Doc) => {
    document.transact(() =>
      deriveFragmentFromYtext(document, { resolveEmbed, sourcePath: 'notes' }),
    );
    resolved.length = 0;
  };
  const first = await loadCountingWholePageWork(
    source,
    {
      resolveEmbed,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    },
    storedThroughTheResolver,
  );
  expect(resolved).toContain('diagram.png');
  expect(readBridgeAttachCheck(first.document)).toBe('rebuilt-no-change');
  const reload = await loadCountingWholePageWork(
    source,
    {
      resolveEmbed,
      parseEquivalenceMemo: createParseEquivalenceMemo(store, 'build-1', 'rebuild-1'),
    },
    storedThroughTheResolver,
  );
  expect(reload.work.parse).toBeGreaterThan(0);
  expect(readBridgeAttachCheck(reload.document)).toBe('rebuilt-no-change');
  expect(readBridgeParseEquivalence(reload.document)).toBe('computed');
});

test.each(['__system__', 'diagram.mermaid', 'drawing.excalidraw', 'code.ts'])(
  'attach does not derive a fragment for %s',
  async (name) => {
    const { document, updates } = await load('Current body\n', 'Previous body\n', name);
    expect(rendered(document)).toBe('Previous body\n');
    expect(updates).toEqual([]);
  },
);

test('a failed observer attachment retries under a fresh admission and only for the resident it failed on', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 2;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const admitted = Promise.withResolvers<void>();
    const admissions: string[] = [];
    const exhausted: string[] = [];
    let finished = 0;
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          docExtensions,
          mdManager: flaky,
          schema,
          admitAttachRetry: async (name) => {
            admissions.push(name);
            await admitted.promise;
            return {
              finish: async () => {
                finished += 1;
              },
            };
          },
          attachExhausted: (name) => exhausted.push(name),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    const replaced = await hocuspocus.openDirectConnection('replaced');
    cleanups.push(async () => {
      await notes.disconnect();
      await replaced.disconnect();
    });
    expect(readBridgeAttachment(notes.document)).toBe('attach-failed');
    expect(readBridgeAttachment(replaced.document)).toBe('attach-failed');
    hocuspocus.documents.set('replaced', new Document('replaced'));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(admissions.sort()).toEqual(['notes', 'replaced']);
    expect(readBridgeAttachment(notes.document)).toBe('attach-failed');

    admitted.resolve();
    await vi.waitFor(() => expect(finished).toBe(2));
    expect(readBridgeAttachment(notes.document)).toBe('attached');
    expect(readBridgeAttachment(replaced.document)).toBe('attach-failed');
    expect(exhausted).toEqual([]);
    hocuspocus.documents.set('replaced', replaced.document);
  } finally {
    vi.useRealTimers();
  }
});

test('an observer attachment retry that admission refuses hands the document to recovery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 1;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const exhausted: Y.Doc[] = [];
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          docExtensions,
          mdManager: flaky,
          schema,
          admitAttachRetry: async () => {
            throw new Error('the document is recovering');
          },
          attachExhausted: (_name, document) => exhausted.push(document),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    cleanups.push(() => notes.disconnect());
    expect(readBridgeAttachment(notes.document)).toBe('attach-failed');
    expect(exhausted).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(exhausted).toEqual([notes.document]));
    expect(reattachBridgeObservers(notes.document)).toBe(true);
    expect(readBridgeAttachment(notes.document)).toBe('attached');
  } finally {
    vi.useRealTimers();
  }
});

test('an observer attachment that fails again on its retry is reported once, and recovery can attach it later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let failures = 2;
    const flaky = new Proxy(mdManager, {
      get(target, property) {
        if (property === 'serialize')
          return (json: Parameters<typeof mdManager.serialize>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('serializer unavailable');
            }
            return target.serialize(json);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const exhausted: Y.Doc[] = [];
    const hocuspocus = new Hocuspocus({
      quiet: true,
      extensions: [
        createServerObserverExtension({
          docExtensions,
          mdManager: flaky,
          schema,
          attachExhausted: (_name, document) => exhausted.push(document),
        }),
      ],
    });
    const notes = await hocuspocus.openDirectConnection('notes');
    cleanups.push(() => notes.disconnect());
    expect(readBridgeAttachment(notes.document)).toBe('attach-failed');
    expect(exhausted).toEqual([]);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(exhausted).toEqual([notes.document]));
    expect(readBridgeAttachment(notes.document)).toBe('attach-failed');

    expect(reattachBridgeObservers(notes.document)).toBe(true);
    expect(readBridgeAttachment(notes.document)).toBe('attached');
    expect(reattachBridgeObservers(notes.document)).toBe(true);
    expect(exhausted).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

async function loadEmptyPage(lineage?: { readonly id: string; readonly epoch: string }) {
  const updates: unknown[] = [];
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          if (lineage)
            document.transact(() => {
              const lifecycle = document.getMap('lifecycle');
              lifecycle.set(LINEAGE_DOC_ID_KEY, lineage.id);
              lifecycle.set(LINEAGE_EPOCH_KEY, lineage.epoch);
            });
          document.on('update', (_update: Uint8Array, origin: unknown) => updates.push(origin));
        },
      },
      createServerObserverExtension({ docExtensions, mdManager, schema }),
    ],
  });
  cleanups.push(() =>
    Promise.all(
      [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
    ),
  );
  const connection = await hocuspocus.openDirectConnection('notes');
  cleanups.push(() => connection.disconnect());
  return { document: connection.document, updates };
}

function blocks(document: Y.Doc): unknown[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((node) => node.toJSON());
}

function merged(...documents: Y.Doc[]): Y.Doc {
  const target = new Y.Doc();
  for (const document of documents) Y.applyUpdate(target, Y.encodeStateAsUpdate(document));
  return target;
}

test('an empty page loaded with its lineage opens with one empty paragraph and an empty source', async () => {
  const { document, updates } = await loadEmptyPage({ id: 'page', epoch: 'first' });
  expect(blocks(document)).toEqual(['<paragraph></paragraph>']);
  expect(document.getText('source').toString()).toBe('');
  expect(updates).toEqual([EMPTY_FRAGMENT_SEED_ORIGIN]);
});

test('every load of one lineage seeds the same paragraph, so a kept client and a reload merge to one', async () => {
  const first = await loadEmptyPage({ id: 'page', epoch: 'first' });
  const reload = await loadEmptyPage({ id: 'page', epoch: 'first' });
  expect(blocks(merged(first.document, reload.document))).toEqual(['<paragraph></paragraph>']);
});

test('a new epoch of the page seeds a paragraph of its own', async () => {
  const first = await loadEmptyPage({ id: 'page', epoch: 'first' });
  const recreated = await loadEmptyPage({ id: 'page', epoch: 'second' });
  expect(blocks(merged(first.document, recreated.document))).toEqual([
    '<paragraph></paragraph>',
    '<paragraph></paragraph>',
  ]);
});

test('an empty page loaded without its lineage keeps an empty fragment', async () => {
  const { document, updates } = await loadEmptyPage();
  expect(document.getXmlFragment('default').length).toBe(0);
  expect(updates).toEqual([]);
});
