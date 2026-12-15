import { ok } from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVER_SYNC_ORIGIN, readObservedBridgeState } from '@inkeep/openknowledge-server';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { xmlTextContaining } from '../../../server/src/fragment-text.test-helper';
import { PARSER_OVERFLOW_NEST } from '../../../server/src/parser-overflow-nest.test-helper';
import { createApproxResolver } from '../../src/editor/mode-switch-position-resolver';
import {
  awaitConvergedServerText,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  mdManager,
  schema,
  type TestClient,
  type TestServer,
  unloadDocument,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function filePage(source: string) {
  const name = `page-head-${crypto.randomUUID()}`;
  const path = join(server.contentDir, `${name}.md`);
  writeFileSync(path, source);
  return {
    name,
    path,
    async visit(read: (editor: TestClient, peer: TestClient) => Promise<void>) {
      const clients: TestClient[] = [];
      try {
        for (let i = 0; i < 2; i++) {
          clients.push(await createTestClient(server.port, name, { resetOnCleanup: false }));
        }
        await read(clients[0], clients[1]);
      } finally {
        for (const client of clients) await client.cleanup();
      }
    },
    async unload() {
      await unloadDocument(server, name, { whenLoaded: true });
      expect(server.hocuspocus.documents.has(name)).toBe(false);
    },
    async check(stage: string, clients: TestClient[], expected: string, leading?: number) {
      for (const client of clients) await awaitConvergedServerText(server, client);
      await server.settleLocalFiles();
      expect.soft(readFileSync(path, 'utf8'), `${stage} on disk`).toBe(expected);
      for (const client of clients) {
        expect
          .soft(client.ytext.toString(), `${stage} on peer ${client.doc.clientID}`)
          .toBe(expected);
        if (leading !== undefined) {
          const firstContent = client.fragment
            .toArray()
            .findIndex(
              (node) =>
                !(
                  node instanceof Y.XmlElement &&
                  node.nodeName === 'paragraph' &&
                  node.length === 0
                ),
            );
          expect
            .soft(firstContent, `${stage} editable head on peer ${client.doc.clientID}`)
            .toBe(leading);
        }
      }
    },
  };
}

function editLaterParagraph(client: TestClient) {
  client.doc.transact(() => xmlTextContaining(client.fragment, 'Another').insert(0, 'ZZ '));
}

const metadata = '---\r\ntitle: T\r\n---\r\n\r\n';

test.for([
  { label: 'two CRLF breaks', prefix: '\r\n\r\n', first: 'Intro', eol: '\r\n', leading: 2 },
  {
    label: 'three CRLF breaks below frontmatter',
    prefix: `${metadata}\r\n\r\n\r\n`,
    first: 'Intro',
    eol: '\r\n',
    leading: 3,
  },
  { label: 'two LF breaks', prefix: '\n\n', first: 'Intro', eol: '\n', leading: 2 },
  {
    label: 'one CRLF break below frontmatter',
    prefix: `${metadata}\r\n`,
    first: '# Intro',
    eol: '\r\n',
    leading: 0,
  },
  {
    label: 'an indented CRLF heading',
    prefix: '\r\n\r\n',
    first: '  # Intro',
    eol: '\r\n',
    leading: 0,
  },
  {
    label: 'a space-only CRLF line',
    prefix: '\r\n\r\n \r\n',
    first: 'Intro',
    eol: '\r\n',
    leading: 0,
  },
  {
    label: 'mixed LF and CRLF breaks',
    prefix: '\n\r\n',
    first: 'Intro',
    eol: '\r\n',
    leading: undefined,
  },
])(
  'a later paragraph edit preserves $label through reopen',
  async ({ prefix, first, eol, leading }) => {
    const source = prefix + [first, '', 'Another', ''].join(eol);
    const edited = source.replace('Another', 'ZZ Another');
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, leading);
      editLaterParagraph(editor);
      await page.check('edited', [editor, peer], edited, leading);
    });
    await page.unload();
    await page.visit((editor, peer) => page.check('reopened', [editor, peer], edited, leading));
  },
);

test.for([
  {
    label: 'CRLF before a clean first block',
    eol: '\r\n',
    first: 'Intro\r\n\r\n<Foo>broken</Bar>',
  },
  { label: 'CRLF before a recovered first block', eol: '\r\n', first: '<Foo>broken</Bar>' },
  { label: 'LF before a recovered first block', eol: '\n', first: '<Foo>broken</Bar>' },
])(
  'inserting one blank above two on a recovered page persists three ($label)',
  async ({ eol, first }) => {
    const source = ['', '', first, '', 'Another', ''].join(eol);
    const inserted = eol + source;
    const edited = inserted.replace('Another', 'ZZ Another');
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      expect(
        editor.fragment
          .toArray()
          .some((node) => node instanceof Y.XmlElement && node.nodeName === 'rawMdxFallback'),
      ).toBe(true);
      editor.doc.transact(() => editor.fragment.insert(0, [new Y.XmlElement('paragraph')]));
      await page.check('inserted', [editor, peer], inserted, 3);
      editLaterParagraph(peer);
      await page.check('edited', [peer, editor], edited, 3);
    });
    await page.unload();
    await page.visit((editor, peer) => page.check('reopened', [editor, peer], edited, 3));
  },
);

test('a peer can delete the new rich-text blank below frontmatter', async () => {
  const body = 'Intro\r\n\r\nAnother\r\n';
  const source = `${metadata}\r\n\r\n${body}`;
  const page = filePage(source);
  await page.visit(async (editor, peer) => {
    await page.check('open', [editor, peer], source, 2);
    editor.doc.transact(() => editor.fragment.insert(0, [new Y.XmlElement('paragraph')]));
    await page.check('inserted', [editor, peer], `${metadata}\r\n\r\n\r\n${body}`, 3);
    peer.doc.transact(() => peer.fragment.delete(0, 1));
    await page.check('deleted', [peer, editor], source, 2);
  });
});

test.for([
  { label: 'LF', eol: '\n' },
  { label: 'CRLF', eol: '\r\n' },
])(
  'deleting one of two head paragraphs keeps a leading thematic break intact ($label)',
  async ({ eol }) => {
    const rest = ['---', '', 'x', '', '---', '', 'y', ''].join(eol);
    const source = `${eol}${eol}${rest}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      peer.doc.transact(() => peer.fragment.delete(0, 1));
      await page.check('deleted', [peer, editor], `${eol}${rest}`, 1);
      for (const client of [editor, peer]) {
        expect
          .soft(
            client.fragment
              .toArray()
              .map((node) => (node instanceof Y.XmlElement ? node.nodeName : 'text')),
            `deleted fragment on peer ${client.doc.clientID}`,
          )
          .toEqual(['paragraph', 'thematicBreak', 'paragraph', 'thematicBreak', 'paragraph']);
      }
    });
  },
);

test.for([
  { label: 'LF', eol: '\n' },
  { label: 'CRLF', eol: '\r\n' },
])(
  'deleting both head paragraphs keeps a leading thematic break out of frontmatter ($label)',
  async ({ eol }) => {
    const rest = ['x', '', '---', '', 'y', ''].join(eol);
    const source = `${eol}${eol}---${eol}${eol}${rest}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      peer.doc.transact(() => peer.fragment.delete(0, 2));
      await page.check('deleted', [peer, editor], `***${eol}${eol}${rest}`, 0);
      for (const client of [editor, peer]) {
        expect
          .soft(
            client.fragment
              .toArray()
              .map((node) => (node instanceof Y.XmlElement ? node.nodeName : 'text')),
            `deleted fragment on peer ${client.doc.clientID}`,
          )
          .toEqual(['thematicBreak', 'paragraph', 'thematicBreak', 'paragraph']);
      }
    });
  },
);

test.for([
  { label: 'LF', eol: '\n' },
  { label: 'CRLF', eol: '\r\n' },
])(
  'deleting the two head paragraphs one at a time removes one break each ($label)',
  async ({ eol }) => {
    const body = ['Intro', '', 'Another', ''].join(eol);
    const source = `${eol}${eol}${body}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      peer.doc.transact(() => peer.fragment.delete(0, 1));
      await page.check('first deleted', [peer, editor], `${eol}${body}`, 1);
      editor.doc.transact(() => editor.fragment.delete(0, 1));
      await page.check('second deleted', [editor, peer], body, 0);
    });
  },
);

test.for([
  { label: 'LF', eol: '\n' },
  { label: 'CRLF', eol: '\r\n' },
])(
  'deleting the last head paragraph after a reopen removes its break ($label)',
  async ({ eol }) => {
    const body = ['Intro', '', 'Another', ''].join(eol);
    const source = `${eol}${eol}${body}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      peer.doc.transact(() => peer.fragment.delete(0, 1));
      await page.check('first deleted', [peer, editor], `${eol}${body}`, 1);
    });
    await page.unload();
    await page.visit(async (editor, peer) => {
      await page.check('reopened', [editor, peer], `${eol}${body}`, 1);
      editor.doc.transact(() => editor.fragment.delete(0, 1));
      await page.check('second deleted', [editor, peer], body, 0);
    });
  },
);

test.for([
  { label: 'LF', eol: '\n' },
  { label: 'CRLF', eol: '\r\n' },
])(
  'a source edit removing the last head break after a rich-text head deletion removes its paragraph ($label)',
  async ({ eol }) => {
    const body = ['Intro', '', 'Another', ''].join(eol);
    const source = `${eol}${eol}${body}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, 2);
      peer.doc.transact(() => peer.fragment.delete(0, 1));
      await page.check('paragraph deleted', [peer, editor], `${eol}${body}`, 1);
      editor.doc.transact(() => editor.ytext.delete(0, eol.length));
      await page.check('source break removed', [editor, peer], body, 0);
    });
  },
);

test('a later edit keeps the surviving mixed head break after one head paragraph is deleted', async () => {
  const rest = '<Foo>broken</Bar>\r\n\r\nAnother\r\n';
  const original = `\r\n\n${rest}`;
  const page = filePage(original);
  await page.visit(async (editor, peer) => {
    await page.check('open', [editor, peer], original, 2);
    peer.doc.transact(() => peer.fragment.delete(0, 1));
    await page.check('deleted', [peer, editor], `\n${rest}`, 1);
    editLaterParagraph(editor);
    await page.check('edited', [editor, peer], `\n${rest.replace('Another', 'ZZ Another')}`, 1);
  });
});

test('a head paragraph deleted after a source respell of its break removes only that break', async () => {
  const body = 'Intro\r\n\r\nAnother\r\n';
  const source = `\r\n\r\n${body}`;
  const respelled = `\n\r\n${body}`;
  const page = filePage(source);
  await page.visit(async (editor, peer) => {
    await page.check('open', [editor, peer], source, 2);
    peer.doc.transact(() => peer.ytext.delete(0, 1));
    await page.check('respelled', [peer, editor], respelled, 2);
    editor.doc.transact(() => editor.fragment.delete(0, 1));
    await page.check('deleted', [editor, peer], `\r\n${body}`, 1);
  });
});

test('source edits below frontmatter add and remove two editable CRLF paragraphs', async () => {
  const body = 'Intro\r\n\r\nAnother\r\n';
  const source = metadata + body;
  const page = filePage(source);
  await page.visit(async (editor, peer) => {
    await page.check('open', [editor, peer], source, 0);
    editor.doc.transact(() => editor.ytext.insert(metadata.length, '\r\n\r\n'));
    await page.check('source added', [editor, peer], `${metadata}\r\n\r\n${body}`, 2);
    peer.doc.transact(() => peer.ytext.delete(metadata.length, 4));
    await page.check('source removed', [peer, editor], source, 0);
  });
});

test.for([
  { label: 'CRLF remainder', end: '\r\n', prefix: '\r\n\r\n', leading: undefined },
  { label: 'LF remainder', end: '\n', prefix: '\r\n\r\n', leading: 2 },
  { label: 'LF twin', end: '\n', prefix: '\n\n', leading: 2 },
])(
  'a recovered raw first block retains its original prefix exactly once ($label)',
  async ({ end, prefix, leading }) => {
    const rawBlock = `${PARSER_OVERFLOW_NEST}deep`;
    const source = `${prefix}${rawBlock}\n\nAnother${end}`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, leading);
      expect(
        editor.fragment
          .toArray()
          .some((node) => node instanceof Y.XmlElement && node.nodeName === 'rawMdxFallback'),
      ).toBe(true);
      editLaterParagraph(peer);
      await awaitConvergedServerText(server, peer);
      await awaitConvergedServerText(server, editor);
      await server.settleLocalFiles();
      const disk = readFileSync(join(server.contentDir, `${page.name}.md`), 'utf8');
      for (const saved of [disk, editor.ytext.toString(), peer.ytext.toString()]) {
        const [before, after, ...duplicates] = saved.split(rawBlock);
        expect(before).toBe(prefix);
        expect(duplicates).toEqual([]);
        expect(after).toMatch(/^(?:\r?\n){2}ZZ Another\r?\n$/);
        expect(saved.endsWith(`ZZ Another${end}`)).toBe(true);
      }
    });
  },
);

test('editor-aligned block positions refer to the original CRLF source', () => {
  const { children } = mdManager.parseToEditorMdast('\r\n\r\nIntro\r\n');
  expect(children.map((block) => block.position?.start)).toEqual([
    { line: 1, column: 1, offset: 0 },
    { line: 2, column: 1, offset: 2 },
    { line: 3, column: 1, offset: 4 },
  ]);
});

test.for([1, 2])(
  'a heading selection maps to its original source after %i authored CRLF breaks below frontmatter',
  async (count) => {
    const source = `${metadata}${'\r\n'.repeat(count)}# Intro\r\n\r\nAnother\r\n`;
    const page = filePage(source);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source);
      const doc = yXmlFragmentToProseMirrorRootNode(peer.fragment, schema);
      const headings: number[] = [];
      doc.forEach((node, offset) => {
        if (node.type.name === 'heading' && node.textContent === 'Intro') headings.push(offset);
      });
      expect(headings).toHaveLength(1);
      const resolver = createApproxResolver(mdManager);
      const anchor = resolver.captureFromWysiwyg(doc, headings[0] + 1 + 'In'.length, {
        refine: true,
      });
      ok(anchor);
      expect(
        resolver.resolveInSource(anchor, { doc, source: peer.ytext.toString() }),
      ).toMatchObject({
        blockStart: source.indexOf('# Intro'),
        point: source.indexOf('tro'),
      });
    });
  },
);

test.for([
  { label: 'mixed', head: '\r\n\n' },
  { label: 'LF', head: '\n\n' },
])(
  'editing the first content paragraph preserves the $label head on a CRLF page',
  async ({ head }) => {
    const body = 'Intro\r\n\r\nAnother\r\n';
    const page = filePage(head + body);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], head + body, 2);
      editor.doc.transact(() => xmlTextContaining(editor.fragment, 'Intro').insert(0, 'ZZ '));
      await page.check('edited', [editor, peer], `${head}ZZ ${body}`, 2);
    });
  },
);

test.for([
  { label: 'at the top of the file', above: '' },
  { label: 'below frontmatter', above: metadata },
])(
  'editing the first content paragraph below a mixed head leaves every other byte unchanged ($label)',
  async ({ above }) => {
    const head = '\r\n\n';
    const body = 'Intro\r\n\r\nAnother\n\nLast\r\n';
    const page = filePage(above + head + body);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], above + head + body, 2);
      editor.doc.transact(() => xmlTextContaining(editor.fragment, 'Intro').insert(0, 'ZZ '));
      await page.check('edited', [editor, peer], `${above}${head}ZZ ${body}`, 2);
    });
  },
);

test('a recovered head insertion preserves each existing mixed line ending', async () => {
  const original = '\r\n\n<Foo>broken</Bar>\r\n\r\nAnother\r\n';
  const inserted = `\r\n${original}`;
  const edited = inserted.replace('Another', 'ZZ Another');
  const page = filePage(original);
  await page.visit(async (editor, peer) => {
    await page.check('open', [editor, peer], original, 2);
    expect(
      editor.fragment
        .toArray()
        .some((node) => node instanceof Y.XmlElement && node.nodeName === 'rawMdxFallback'),
    ).toBe(true);
    editor.doc.transact(() => editor.fragment.insert(0, [new Y.XmlElement('paragraph')]));
    await page.check('inserted', [editor, peer], inserted, 3);
    editLaterParagraph(peer);
    await page.check('edited', [peer, editor], edited, 3);
  });
  await page.unload();
  await page.visit((editor, peer) => page.check('reopened', [editor, peer], edited, 3));
});

test('a positionless recovered block starts after its two editable CRLF paragraphs', () => {
  const broken = `${PARSER_OVERFLOW_NEST}deep`;
  const head = '\r\n\r\n';
  const source = `${head}${broken}\n\nAnother\n`;
  const doc = mdManager.parseWithFallback(source);
  expect
    .soft(doc.content?.map((node) => node.type))
    .toEqual(['paragraph', 'paragraph', 'rawMdxFallback', 'paragraph']);
  expect(doc.content?.find((node) => node.type === 'rawMdxFallback')).toMatchObject({
    attrs: { originalSpan: { start: head.length, end: head.length + broken.length } },
    content: [{ type: 'text', text: broken }],
  });
});

test('mixed head paragraphs have positions in the original source', () => {
  const { children } = mdManager.parseToEditorMdast('\n\r\nIntro\r\n');
  expect(children.map((block) => [block.type, block.position?.start])).toEqual([
    ['paragraph', { line: 1, column: 1, offset: 0 }],
    ['paragraph', { line: 2, column: 1, offset: 1 }],
    ['paragraph', { line: 3, column: 1, offset: 3 }],
  ]);
});

const storedPages = [
  { shape: 'plain', first: 'Intro', header: '' },
  { shape: 'frontmatter', first: 'Intro', header: metadata },
  { shape: 'recovered', first: '<Foo>broken</Bar>', header: '' },
];

function contentAnchors(fragment: Y.XmlFragment, first: string) {
  return [first, 'Another'].flatMap((text) => {
    const child = xmlTextContaining(fragment, text);
    const parent = child.parent;
    ok(parent instanceof Y.XmlElement);
    return [parent, child].map((node) => Y.createRelativePositionFromTypeIndex(node, 0, -1));
  });
}

test.for(storedPages.flatMap((page) => ['older', 'current'].map((state) => ({ ...page, state }))))(
  'opening the $state stored $shape page keeps its editable head through a later edit and reopen',
  async ({ first, header, state }) => {
    const source = `${header}\r\n\r\n${first}\r\n\r\nAnother\r\n`;
    const edited = source.replace('Another', 'ZZ Another');
    const page = filePage(source);
    await server.settleLocalFiles();

    const seed = await server.hocuspocus.openDirectConnection(page.name);
    let anchors: Y.RelativePosition[];
    try {
      const { document } = seed;
      ok(document);
      const fragment = document.getXmlFragment('default');
      expect(document.getText('source').toString()).toBe(source);
      expect(fragment.toArray().slice(0, 2).map(String)).toEqual([
        '<paragraph></paragraph>',
        '<paragraph></paragraph>',
      ]);
      anchors = contentAnchors(fragment, first);
      if (state === 'older') {
        document.transact(() => fragment.delete(0, 2), OBSERVER_SYNC_ORIGIN);
      }
    } finally {
      await seed.disconnect();
    }
    await page.unload();
    await server.settleLocalFiles();
    const storedWrites = () => server.readStoredWrites(page.name);
    const beforeOpen = await storedWrites();
    expect(beforeOpen.length).toBeGreaterThan(0);
    const fileVersion = () => {
      const { ino, mtimeNs } = statSync(page.path, { bigint: true });
      return [ino, mtimeNs];
    };
    const initialFile = fileVersion();
    await page.visit(async (editor, peer) => {
      await page.check('opened', [editor, peer], source, 2);
      expect.soft(await server.readStoredHead(page.name), 'stored source on open').toBe(source);
      expect.soft(fileVersion(), 'file unchanged on open').toEqual(initialFile);
      const sessions = (await storedWrites()).map((row) => row.session);
      const previous = beforeOpen.map((row) => row.session);
      expect
        .soft(sessions, 'writes through first attach')
        .toEqual(state === 'older' ? ['residual-derive', ...previous] : previous);
      for (const client of [editor, peer]) {
        expect
          .soft(contentAnchors(client.fragment, first), 'original content items')
          .toEqual(anchors);
      }
      editLaterParagraph(editor);
      await page.check('edited', [editor, peer], edited, 2);
      expect.soft(await server.readStoredHead(page.name), 'stored source after edit').toBe(edited);
    });
    await page.unload();
    await server.settleLocalFiles();
    const beforeReopen = await storedWrites();
    const editedFile = fileVersion();
    await page.visit(async (editor, peer) => {
      await page.check('reopened', [editor, peer], edited, 2);
      expect.soft(await server.readStoredHead(page.name), 'reopened stored source').toBe(edited);
      expect.soft(await storedWrites(), 'reopening added no update').toEqual(beforeReopen);
      expect.soft(fileVersion(), 'file unchanged on reopen').toEqual(editedFile);
    });
  },
);

test.for([
  { label: 'blank-only', source: '\r\n\r\n', leading: undefined },
  { label: 'BOM-prefixed', source: '\uFEFF\r\n\r\nIntro\r\n', leading: 2 },
])(
  'opening a current $label CRLF page leaves the stored document untouched',
  async ({ source, leading }) => {
    const page = filePage(source);
    await server.settleLocalFiles();
    await page.unload();
    const before = await server.readStoredWrites(page.name);
    expect(before.length).toBeGreaterThan(0);
    await page.visit(async (editor, peer) => {
      await page.check('open', [editor, peer], source, leading);
      expect(await server.readStoredHead(page.name)).toBe(source);
      expect(await server.readStoredWrites(page.name)).toEqual(before);
    });
  },
);

async function olderMixedPage(source: string, deleted = 3) {
  const page = filePage(source);
  await server.settleLocalFiles();
  const seed = await server.hocuspocus.openDirectConnection(page.name);
  try {
    const { document } = seed;
    ok(document);
    const fragment = document.getXmlFragment('default');
    expect(fragment.toArray().slice(0, 3).map(String)).toEqual(
      Array(3).fill('<paragraph></paragraph>'),
    );
    document.transact(() => fragment.delete(0, deleted), OBSERVER_SYNC_ORIGIN);
  } finally {
    await seed.disconnect();
  }
  await page.unload();
  await server.settleLocalFiles();
  const beforeOpen = (await server.readStoredWrites(page.name)).map((row) => row.session);
  const expectHeadRepaired = async () =>
    expect
      .soft(
        (await server.readStoredWrites(page.name)).map((row) => row.session),
        'writes through first attach',
      )
      .toEqual(['residual-derive', ...beforeOpen]);
  return { page, expectHeadRepaired };
}

test('opening the older stored BOM page restores three mixed leading breaks', async () => {
  const source = '\uFEFF\n\r\n\nIntro\r\n\r\nAnother\r\n';
  const { page, expectHeadRepaired } = await olderMixedPage(source);
  await page.visit(async (editor, peer) => {
    await page.check('opened', [editor, peer], source, 3);
    await expectHeadRepaired();
  });
});

test.for(['fresh', 'repaired'])(
  'a later paragraph edit preserves each mixed break after the BOM on a %s page',
  async (state) => {
    const source = '\uFEFF\n\r\n\nIntro\r\n\r\nAnother\r\n';
    const edited = source.replace('Another', 'ZZ Another');
    const older = state === 'repaired' ? await olderMixedPage(source) : undefined;
    const page = older?.page ?? filePage(source);
    await server.settleLocalFiles();
    await page.visit(async (editor, peer) => {
      await page.check('opened', [editor, peer], source, 3);
      await older?.expectHeadRepaired();
      const document = server.hocuspocus.documents.get(page.name);
      ok(document);
      editLaterParagraph(editor);
      for (const client of [editor, peer]) {
        await expect.poll(() => client.ytext.toString(), { timeout: 5000 }).toContain('ZZ Another');
      }
      await server.settleLocalFiles();
      expect.soft(editor.ytext.toString(), 'editing peer').toBe(edited);
      expect.soft(peer.ytext.toString(), 'receiving peer').toBe(edited);
      expect.soft(await server.readStoredHead(page.name), 'durable source').toBe(edited);
      expect.soft(readFileSync(page.path), 'projected file').toEqual(Buffer.from(edited));
      await expect.poll(() => readObservedBridgeState(document), { timeout: 5000 }).toBe('clean');
    });
  },
);

test('opening the older stored page with mixed breaks below BOM-prefixed frontmatter preserves them on edit', async () => {
  const source = `\uFEFF${metadata}\n\r\n\nIntro\r\n\r\nAnother\r\n`;
  const { page, expectHeadRepaired } = await olderMixedPage(source);
  await page.visit(async (editor, peer) => {
    await page.check('opened', [editor, peer], source, 3);
    await expectHeadRepaired();
    editLaterParagraph(editor);
    await page.check('edited', [editor, peer], source.replace('Another', 'ZZ Another'), 3);
  });
});

test('opening an older recovered page that kept two of its three mixed head paragraphs restores the third', async () => {
  const source = '\n\n\r\n<Foo>broken</Bar>\r\n\r\nAnother\r\n';
  const { page, expectHeadRepaired } = await olderMixedPage(source, 1);
  const fileVersion = () => {
    const { ino, mtimeNs } = statSync(page.path, { bigint: true });
    return [ino, mtimeNs];
  };
  const initialFile = fileVersion();
  await page.visit(async (editor, peer) => {
    await page.check('opened', [editor, peer], source, 3);
    expect.soft(await server.readStoredHead(page.name), 'stored source on open').toBe(source);
    expect.soft(fileVersion(), 'file unchanged on open').toEqual(initialFile);
    await expectHeadRepaired();
    editLaterParagraph(editor);
    await page.check('edited', [editor, peer], source.replace('Another', 'ZZ Another'), 3);
  });
});
