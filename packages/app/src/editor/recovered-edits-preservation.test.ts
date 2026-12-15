import { randomUUID } from 'node:crypto';
import { MarkdownManager } from '@inkeep/openknowledge-core';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { readRecoveredEdits } from './recovered-edits';
import {
  captureReplacedLineage,
  captureRestartEdits,
  preserveDocument,
  preserveReplacedLineage,
  selectionFromDelta,
} from './recovered-edits-preservation';
import { localBrainScope } from './stored-names.test-helper';

vi.mock('./recovered-edits-notice', () => ({ showRecoveredEdit: vi.fn() }));

let scopeIndex = 0;
function freshScope() {
  scopeIndex += 1;
  return {
    namespace: `/projects/preservation-${scopeIndex}`,
    storageScope: localBrainScope(randomUUID()),
  };
}

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  content.insert(0, text);
  element.insert(0, [content]);
  return element;
}

function syncedDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getText('source').insert(0, 'Synced line.\n');
    doc.getXmlFragment('default').insert(0, [paragraph('Synced line.')]);
  });
  return doc;
}

afterEach(() => vi.clearAllMocks());

test('an offline edit made in the visual editor is saved once, with the edit', async () => {
  const scope = freshScope();
  const doc = syncedDoc();
  const baseline = Y.encodeStateVector(doc);
  doc.getXmlFragment('default').insert(1, [paragraph('Offline paragraph.')]);

  const saved = await preserveDocument(
    scope,
    'notes',
    'main',
    undefined,
    doc,
    undefined,
    true,
    'document-deleted',
    { baseline, unsentDeletions: new Set() },
  );

  expect(saved).toHaveLength(1);
  expect(saved[0]?.markdown).toContain('Offline paragraph.');
  expect(await readRecoveredEdits(scope)).toHaveLength(1);
});

test('an offline edit made in source mode is saved once, with the edit', async () => {
  const scope = freshScope();
  const doc = syncedDoc();
  const baseline = Y.encodeStateVector(doc);
  doc.getText('source').insert(doc.getText('source').length, '\nOffline source line.\n');

  const saved = await preserveDocument(
    scope,
    'notes',
    'main',
    undefined,
    doc,
    undefined,
    true,
    'document-deleted',
    { baseline, unsentDeletions: new Set() },
  );

  expect(saved).toHaveLength(1);
  expect(saved[0]?.markdown).toContain('Offline source line.');
});

test.each(['source', 'visual'])(
  'restart fallback saves one copy for a %s-only insertion on a page without deletions',
  async (mode) => {
    const scope = freshScope();
    const doc = syncedDoc();
    onTestFinished(() => doc.destroy());
    const baseline = Y.encodeStateVector(doc);
    if (mode === 'source') {
      const text = doc.getText('source');
      text.insert(text.length, '\nOffline line.\n');
    } else {
      doc.getXmlFragment('default').insert(1, [paragraph('Offline line.')]);
    }

    await captureRestartEdits(scope, 'notes', 'main', undefined, doc, baseline, 0);

    const copies = await readRecoveredEdits(scope);
    expect(copies.map(({ markdown }) => markdown)).toEqual(['Synced line.\n\nOffline line.\n']);
  },
);

test.each(['source', 'visual'])(
  'restart fallback saves both copies for a %s-only insertion when the other form has deletion history',
  async (mode) => {
    const scope = freshScope();
    const doc = syncedDoc();
    onTestFinished(() => doc.destroy());
    const text = doc.getText('source');
    const fragment = doc.getXmlFragment('default');
    if (mode === 'source') {
      fragment.insert(1, [paragraph('Removed line.')]);
      fragment.delete(1, 1);
    } else {
      text.insert(text.length, 'Removed line.\n');
      text.delete(text.length - 'Removed line.\n'.length, 'Removed line.\n'.length);
    }
    const baseline = Y.encodeStateVector(doc);
    if (mode === 'source') text.insert(text.length, '\nOffline line.\n');
    else fragment.insert(1, [paragraph('Offline line.')]);

    await captureRestartEdits(scope, 'notes', 'main', undefined, doc, baseline, 0);

    const copies = (await readRecoveredEdits(scope)).map(({ markdown }) => markdown).sort();
    expect(copies).toEqual(['Synced line.\n', 'Synced line.\n\nOffline line.\n']);
  },
);

test('the unsent delta identifies the edited version when no synced state vector is known', async () => {
  const scope = freshScope();
  const doc = syncedDoc();
  const before = Y.encodeStateVector(doc);
  doc.getXmlFragment('default').insert(1, [paragraph('Buffered paragraph.')]);
  const delta = Y.encodeStateAsUpdate(doc, before);
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));

  const saved = await preserveDocument(
    scope,
    'notes',
    'main',
    undefined,
    scratch,
    undefined,
    true,
    'document-changed',
    selectionFromDelta(scratch, delta),
  );

  expect(saved).toHaveLength(1);
  expect(saved[0]?.markdown).toContain('Buffered paragraph.');
});

for (const paragraphHistory of ['', ' that was edited before'] as const) {
  test(`an unsent delta that empties the source keeps no copy of the paragraph${paragraphHistory} it left behind`, async () => {
    const scope = freshScope();
    const server = new Y.Doc();
    server.getText('source').insert(0, 'saved page');
    const text = new Y.XmlText();
    const block = new Y.XmlElement('paragraph');
    block.insert(0, [text]);
    server.getXmlFragment('default').insert(0, [block]);
    text.insert(0, paragraphHistory === '' ? 'saved page' : 'saved page!');
    if (paragraphHistory !== '') text.delete('saved page'.length, 1);
    const live = new Y.Doc();
    Y.applyUpdate(live, Y.encodeStateAsUpdate(server));
    const edited = new Y.Doc();
    Y.applyUpdate(edited, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(edited);
    edited.getText('source').delete(0, edited.getText('source').length);
    const delta = Y.encodeStateAsUpdate(edited, before);
    const scratch = new Y.Doc();
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(edited));

    expect(selectionFromDelta(scratch, delta, live).unsentDeletions).toEqual(new Set(['source']));
    expect(
      await preserveDocument(
        scope,
        'notes',
        'main',
        undefined,
        scratch,
        undefined,
        true,
        'document-changed',
        selectionFromDelta(scratch, delta, live),
      ),
      'an emptied page has no text to keep, and the old paragraph is not the edit',
    ).toEqual([]);
  });
}

function serverWithPrefixDeleted(): Y.Doc {
  const server = new Y.Doc();
  server.getText('source').insert(0, 'Xsaved page');
  server.getText('source').delete(0, 1);
  const text = new Y.XmlText();
  const block = new Y.XmlElement('paragraph');
  block.insert(0, [text]);
  server.getXmlFragment('default').insert(0, [block]);
  text.insert(0, 'saved page');
  return server;
}

function editedFrom(server: Y.Doc, edit: (doc: Y.Doc) => void) {
  const live = new Y.Doc();
  Y.applyUpdate(live, Y.encodeStateAsUpdate(server));
  const edited = new Y.Doc();
  Y.applyUpdate(edited, Y.encodeStateAsUpdate(server));
  const before = Y.encodeStateVector(edited);
  edit(edited);
  const delta = Y.encodeStateAsUpdate(edited, before);
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(edited));
  return { live, delta, scratch };
}

test('a deletion joined to a part the server already deleted still counts as unsent', () => {
  const { live, delta, scratch } = editedFrom(serverWithPrefixDeleted(), (doc) =>
    doc.getText('source').delete(0, doc.getText('source').length),
  );
  expect(selectionFromDelta(scratch, delta, live).unsentDeletions).toEqual(new Set(['source']));
});

test('deletions in the source and the paragraph next to an earlier deleted part both count as unsent', () => {
  const { live, delta, scratch } = editedFrom(serverWithPrefixDeleted(), (doc) => {
    doc.getText('source').delete(0, 'saved '.length);
    const paragraph = doc.getXmlFragment('default').get(0);
    if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
    const text = paragraph.get(0);
    if (!(text instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
    text.delete(text.length - 1, 1);
  });
  expect(selectionFromDelta(scratch, delta, live).unsentDeletions).toEqual(
    new Set(['source', 'default']),
  );
});

test('a deletion the server already holds is not counted as unsent', () => {
  const { live, delta, scratch } = editedFrom(serverWithPrefixDeleted(), (doc) =>
    doc.getText('source').insert(doc.getText('source').length, ' and mine'),
  );
  expect(Y.decodeUpdate(delta).ds.clients.size, 'the update lists the earlier deletion').toBe(1);
  expect(selectionFromDelta(scratch, delta, live).unsentDeletions).toEqual(new Set());
});

test('without any sync information both differing versions are kept', async () => {
  const scope = freshScope();
  const doc = syncedDoc();
  doc.getXmlFragment('default').insert(1, [paragraph('Unknown origin.')]);

  const saved = await preserveDocument(scope, 'notes', 'main', undefined, doc);

  expect(saved).toHaveLength(2);
  expect(saved.some((edit) => edit.markdown.includes('Unknown origin.'))).toBe(true);
});

function documentWithLineage(epoch: string, line: string): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
    doc.getText('source').insert(0, `${line}\n`);
    doc.getXmlFragment('default').insert(0, [paragraph(line)]);
  });
  return doc;
}

function textContaining(doc: Y.Doc, needle: string): Y.XmlText {
  for (const node of doc.getXmlFragment('default').toArray()) {
    const text = node instanceof Y.XmlElement ? node.get(0) : null;
    if (text instanceof Y.XmlText && text.toString().includes(needle)) return text;
  }
  throw new Error(`no paragraph contains ${needle}`);
}

test('a tab that typed offline keeps the document it had, with everything it typed, when the server holds another document', async () => {
  const scope = freshScope();
  const tab = documentWithLineage('replaced-epoch', 'Old row.');
  const baseline = Y.encodeStateVector(tab);
  tab.getXmlFragment('default').insert(1, [paragraph('Offline paragraph.')]);
  const server = documentWithLineage('current-epoch', 'New row.');
  const serverSnapshot = Y.encodeStateAsUpdate(server, Y.encodeStateVector(tab));

  const replaced = captureReplacedLineage(tab, serverSnapshot, baseline, {
    baseline,
    unsentDeletions: new Set(),
  });
  Y.applyUpdate(tab, serverSnapshot);
  const oldRow = textContaining(tab, 'Old row.');
  oldRow.insert(oldRow.length, ' Typed after reconnecting.');
  if (replaced === null) throw new Error('the replacement was not captured');
  const saved = await preserveReplacedLineage(
    scope,
    'tracker',
    'main',
    undefined,
    tab,
    replaced,
    'document-changed',
  );

  expect(saved).toHaveLength(1);
  expect(saved[0]?.reason).toBe('document-changed');
  expect(saved[0]?.markdown).toContain('Old row. Typed after reconnecting.');
  expect(saved[0]?.markdown).toContain('Offline paragraph.');
  expect(saved[0]?.markdown).not.toContain('New row.');
  expect(await readRecoveredEdits(scope)).toHaveLength(1);
});

test('a tab that typed nothing notes the replacement but keeps no copy', async () => {
  const scope = freshScope();
  const tab = documentWithLineage('replaced-epoch', 'Old row.');
  const baseline = Y.encodeStateVector(tab);
  const server = documentWithLineage('current-epoch', 'New row.');
  const serverSnapshot = Y.encodeStateAsUpdate(server, Y.encodeStateVector(tab));

  const replaced = captureReplacedLineage(tab, serverSnapshot, baseline, {
    baseline,
    unsentDeletions: new Set(),
  });
  Y.applyUpdate(tab, serverSnapshot);
  if (replaced === null) throw new Error('the replacement was not captured');

  expect(replaced.unsentState).toBeNull();
  expect(
    await preserveReplacedLineage(
      scope,
      'tracker',
      'main',
      undefined,
      tab,
      replaced,
      'document-changed',
    ),
  ).toEqual([]);
  expect(await readRecoveredEdits(scope)).toEqual([]);
});

test('server state of the same document, or a first sync, is not a replacement', () => {
  const tab = documentWithLineage('shared-epoch', 'Shared row.');
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(tab));
  const baseline = Y.encodeStateVector(tab);
  tab.getText('source').insert(0, 'Offline line.\n');
  server.getText('source').insert(0, 'Collaborator line.\n');
  const fresh = new Y.Doc();

  expect(
    captureReplacedLineage(tab, Y.encodeStateAsUpdate(server, Y.encodeStateVector(tab)), baseline, {
      baseline,
      unsentDeletions: new Set(),
    }),
  ).toBeNull();
  expect(
    captureReplacedLineage(fresh, Y.encodeStateAsUpdate(server), null, {
      baseline: null,
      unsentDeletions: new Set(),
    }),
  ).toBeNull();
});

test('a page whose only content is its lineage epoch gets no recovery copy', async () => {
  const scope = freshScope();
  const doc = new Y.Doc();
  doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'epoch-only');

  expect(
    await preserveDocument(
      scope,
      'blank',
      'main',
      undefined,
      doc,
      undefined,
      true,
      'document-changed',
    ),
  ).toEqual([]);
  expect(await readRecoveredEdits(scope)).toEqual([]);
});

test.each([
  ['frontmatter followed directly by the body', '---\ntitle: Notes\n---\n'],
  ['one blank line after the frontmatter', '---\ntitle: Notes\n---\n\n'],
  ['two blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n'],
  ['three blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n\n'],
  ['no frontmatter and one leading blank line', '\n'],
  ['a byte-order mark', '\uFEFF'],
])(
  'the copy of an offline visual edit on a page with %s keeps the page head',
  async (_shape, head) => {
    const schema = getSchema(sharedExtensions);
    const mdManager = new MarkdownManager({ extensions: sharedExtensions });
    const fragmentHead = head.startsWith('---') ? head.slice(head.indexOf('---\n', 4) + 5) : head;
    const deriveFragment = (doc: Y.Doc, body: string) =>
      updateYFragment(
        doc,
        doc.getXmlFragment('default'),
        schema.nodeFromJSON(mdManager.parseWithFallback(`${fragmentHead}${body}`)),
        { mapping: new Map(), isOMark: new Map() },
      );
    const doc = new Y.Doc();
    doc.transact(() => {
      doc.getText('source').insert(0, `${head}# Notes\n\nSynced line.\n`);
      deriveFragment(doc, '# Notes\n\nSynced line.\n');
    });
    const baseline = Y.encodeStateVector(doc);
    doc.transact(() => deriveFragment(doc, '# Notes\n\nSynced line, edited offline.\n'));

    const saved = await preserveDocument(
      freshScope(),
      'notes',
      'main',
      undefined,
      doc,
      undefined,
      true,
      'document-deleted',
      { baseline, unsentDeletions: new Set() },
    );

    expect(saved).toHaveLength(1);
    expect(saved[0]?.markdown).toBe(`${head}# Notes\n\nSynced line, edited offline.\n`);
  },
);
