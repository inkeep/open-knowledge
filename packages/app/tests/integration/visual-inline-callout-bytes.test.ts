import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { plainText, xmlTextContaining } from '../../../server/src/fragment-text.test-helper.ts';
import {
  agentWriteMd,
  awaitConvergedServerText,
  createDocument,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  schema,
  serializeFragment,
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

const CALLOUT = '<Callout\n  title="small" />';

function pageWithLinks(link: string): string {
  return [link, '', `Before ${CALLOUT} Ready.`, '', 'Plain paragraph.', '', link, ''].join('\r\n');
}

async function publishClosedPage(source: string): Promise<string> {
  const documentPath = `test-${crypto.randomUUID()}.md`;
  await createDocument(server, documentPath);
  await agentWriteMd(server, source, { documentPath, position: 'replace' });
  await server.sessionManager.closeAll(documentPath);
  await unloadDocument(server, documentPath, { whenLoaded: true });
  return documentPath;
}

async function visitPage(
  documentPath: string,
  visit: (editor: TestClient, peer: TestClient) => Promise<void>,
): Promise<void> {
  const clients: TestClient[] = [];
  try {
    const editor = await createTestClient(server.port, documentPath, { resetOnCleanup: false });
    clients.push(editor);
    const peer = await createTestClient(server.port, documentPath, { resetOnCleanup: false });
    clients.push(peer);
    await visit(editor, peer);
  } finally {
    await Promise.all(clients.map((client) => client.cleanup()));
  }
}

function typeAfter(editor: TestClient, prose: string, input: string): void {
  const text = xmlTextContaining(editor.fragment, prose);
  text.insert(plainText(text).indexOf(prose) + prose.length, input);
}

async function readSource(editor: TestClient, peer: TestClient) {
  await awaitConvergedServerText(server, editor);
  const live = await awaitConvergedServerText(server, peer);
  await server.settleLocalFiles();
  return {
    live,
    saved: await server.readStoredHead(editor.documentPath),
    editingPeer: editor.ytext.toString(),
    readingPeer: peer.ytext.toString(),
  };
}

async function expectSource(editor: TestClient, peer: TestClient, expected: string): Promise<void> {
  expect(await readSource(editor, peer)).toEqual({
    live: expected,
    saved: expected,
    editingPeer: expected,
    readingPeer: expected,
  });
}

describe('Visual edits on mixed-ending pages', () => {
  test.each([
    ['inside', '[*Guide*](guide.md)'],
    ['outside', '*[Guide](guide.md)*'],
  ])(
    'typing beside a Callout preserves its LF with emphasis %s the links',
    async (_where, link) => {
      const source = pageWithLinks(link);
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        const document = yXmlFragmentToProseMirrorRootNode(editor.fragment, schema);
        const inlineSources: unknown[] = [];
        document.descendants((node) => {
          if (node.type.name === 'jsxInline') inlineSources.push(node.attrs.sourceRaw);
        });
        expect(inlineSources).toEqual([CALLOUT]);
        typeAfter(editor, 'Ready.', 'x');
        await expectSource(editor, peer, source.replace('Ready.', 'Ready.x'));
      });
    },
  );

  test.each([
    [
      'after it with emphasis earlier in its paragraph',
      `Before *bold* ${CALLOUT} Ready.`,
      1,
      'Ready.',
    ],
    ['between emphasis and it', `Before *bold* and ${CALLOUT} Ready.`, 1, ' and'],
    ['after it with two blank lines above its paragraph', `Before ${CALLOUT} Ready.`, 2, 'Ready.'],
    [
      'after it with inline math beside it',
      `Before ${CALLOUT} Ready. <InlineMath formula="x^2" id="eq-1" />`,
      1,
      'Ready.',
    ],
    ['after it with an escaped character before it', `\\!${CALLOUT} Ready.`, 1, 'Ready.'],
    ['after it with an entity before it', `&amp;${CALLOUT} Ready.`, 1, 'Ready.'],
  ])('typing %s preserves the Callout LF', async (_layout, paragraph, blankLines, prose) => {
    const above = Array.from({ length: blankLines }, () => '');
    const source = ['Intro.', ...above, paragraph, '', 'Plain paragraph.', ''].join('\r\n');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, prose, 'x');
      await expectSource(editor, peer, source.replace(prose, `${prose}x`));
    });
  });

  test.each([
    { edit: 'deleting', replacement: '', expected: 'Read.' },
    { edit: 'replacing', replacement: 'er', expected: 'Reader.' },
  ])(
    '$edit a letter beside a Callout preserves the surrounding source',
    async ({ replacement, expected }) => {
      const source = pageWithLinks('[*Guide*](guide.md)');
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        const text = xmlTextContaining(editor.fragment, 'Ready.');
        const offset = plainText(text).indexOf('y.');
        editor.doc.transact(() => {
          text.delete(offset, 1);
          text.insert(offset, replacement);
        });
        await expectSource(editor, peer, source.replace('Ready.', expected));
      });
    },
  );

  test('typing beside a Callout saves on a page with a malformed tag and an over-indented list', async () => {
    const source = [
      `Before ${CALLOUT} Ready.`,
      '',
      '- item',
      '      over-indented cont',
      '',
      'Odd </Bar> tag.',
      '',
      'Plain paragraph.',
      '',
    ].join('\r\n');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Plain paragraph.', 'x');
      const saved = expect.stringMatching(
        /^(?=[\s\S]*\r\n- item\r\n {6}over-indented cont\r\n)(?=[\s\S]*\r\nOdd <\/Bar> tag\.\r\n)[\s\S]*\r\nPlain paragraph\.x\r\n$/,
      );
      expect(await readSource(editor, peer)).toEqual({
        live: saved,
        saved,
        editingPeer: saved,
        readingPeer: saved,
      });
    });
  });

  test('typing before a Callout moves the intact tag and preserves the authored links', async () => {
    const source = pageWithLinks('[*Guide*](guide.md)');
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Before', 'x');
      await expectSource(editor, peer, source.replace('Before ', 'Beforex '));
    });
  });

  test.each([
    [
      'an inline Callout beside it',
      pageWithLinks('[*Guide*](guide.md)').replace(
        'Ready.',
        'and <Callout title="other" /> Ready.',
      ),
    ],
    [
      'a block Callout below it',
      pageWithLinks('[*Guide*](guide.md)').replace(
        'Plain paragraph.',
        'Plain paragraph.\r\n\r\n<Callout title="other" />',
      ),
    ],
  ])(
    'typing before a Callout preserves its LF with %s left untouched',
    async (_sibling, source) => {
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        typeAfter(editor, 'Before', 'x');
        await expectSource(editor, peer, source.replace('Before ', 'Beforex '));
      });
    },
  );

  test.each([
    ['inside', '[*Guide*](guide.md)'],
    ['outside', '*[Guide](guide.md)*'],
  ])(
    'typing twice before a Callout preserves the tag with emphasis %s the links',
    async (_where, link) => {
      const source = pageWithLinks(link);
      const documentPath = await publishClosedPage(source);

      await visitPage(documentPath, async (editor, peer) => {
        await expectSource(editor, peer, source);
        typeAfter(editor, 'Before', 'x');
        await expectSource(editor, peer, source.replace('Before', 'Beforex'));
        typeAfter(editor, 'Beforex', 'z');
        await expectSource(editor, peer, source.replace('Before', 'Beforexz'));
      });
    },
  );

  test('typing in the next paragraph preserves the Callout and authored links', async () => {
    const initial = 'Plain paragraph.\r\n';
    const documentPath = await publishClosedPage(initial);
    const original = pageWithLinks('[*Guide*](guide.md)');
    const latest = original.replace('small', 'tiny');

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, initial);
      await agentWriteMd(server, original, { documentPath, position: 'replace' });
      await expectSource(editor, peer, original);
      await agentWriteMd(server, latest, { documentPath, position: 'replace' });
      await expectSource(editor, peer, latest);
      typeAfter(editor, 'Plain paragraph.', 'x');
      await expectSource(editor, peer, latest.replace('Plain paragraph.', 'Plain paragraph.x'));
    });
  });

  test('typing after reopening uses the dominant ending for a blank separator', async () => {
    const source = 'One\r\n\r\nTwo\n\n[*Guide*](guide.md)\n\nReady.x\n';
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, (editor, peer) => expectSource(editor, peer, source));
    await unloadDocument(server, documentPath, { whenLoaded: true });
    expect(server.hocuspocus.documents.has(documentPath)).toBe(false);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      typeAfter(editor, 'Ready.x', 'y');
      await expectSource(editor, peer, 'One\n\nTwo\n\n[*Guide*](guide.md)\n\nReady.xy\n');
    });
  });

  test('retargeting a link beside a Callout saves the new destination', async () => {
    const source = pageWithLinks('*[Guide](guide.md)*').replace(
      'Ready.',
      'Ready. [Details](old.md)',
    );
    const documentPath = await publishClosedPage(source);

    await visitPage(documentPath, async (editor, peer) => {
      await expectSource(editor, peer, source);
      const document = yXmlFragmentToProseMirrorRootNode(editor.fragment, schema);
      const edit = new Transform(document);
      document.descendants((node, position) => {
        const link = node.marks.find(
          (mark) => mark.type.name === 'link' && mark.attrs.href === 'old.md',
        );
        if (node.isText && link) {
          edit.addMark(
            position,
            position + node.nodeSize,
            link.type.create({ ...link.attrs, href: 'new.md' }),
          );
        }
      });
      expect(edit.docChanged).toBe(true);
      editor.doc.transact(() => {
        updateYFragment(editor.doc, editor.fragment, edit.doc, {
          mapping: new Map(),
          isOMark: new Map(),
        });
      });

      const newLink = '[Details](new.md)';
      const containsNewLink = expect.stringContaining(newLink);
      expect(await readSource(editor, peer)).toEqual({
        live: containsNewLink,
        saved: containsNewLink,
        editingPeer: containsNewLink,
        readingPeer: containsNewLink,
      });
      expect(serializeFragment(peer.fragment)).toContain(newLink);
    });
  });
});
