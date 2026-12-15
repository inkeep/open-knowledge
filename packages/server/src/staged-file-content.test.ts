import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { stageFileContent, stageFileContentInto } from './staged-file-content.ts';

test('staged file content preserves source bytes and derives a populated editor fragment', () => {
  const content = '﻿---\r\ntitle: Exact\r\n---\r\n# Heading\r\n\r\nBody\\*\r\n';
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, stageFileContent(undefined, content));
    expect(doc.getText('source').toString()).toBe(content);
    expect(doc.getXmlFragment('default').length).toBeGreaterThan(0);
    const changed = `${content}\r\nMore\r\n`;
    Y.applyUpdate(doc, stageFileContent(Y.encodeStateAsUpdate(doc), changed));
    expect(doc.getText('source').toString()).toBe(changed);
    expect(doc.getXmlFragment('default').toString()).toContain('More');
  } finally {
    doc.destroy();
  }
});

test('staging into a document returns only that edit, which brings a peer at the prior state to the same document', () => {
  const paragraphs = Array.from(
    { length: 200 },
    (_, index) => `Paragraph ${index} of a long note.`,
  );
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  try {
    stageFileContentInto(doc, paragraphs.join('\n\n'));
    for (let round = 0; round < 20; round++) {
      paragraphs[round * 7] = `Paragraph ${round * 7} rewritten in round ${round}.`;
      stageFileContentInto(doc, paragraphs.join('\n\n'));
    }
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    paragraphs.splice(150, 1, '**Bold** replacement');
    const content = paragraphs.join('\n\n');
    const update = stageFileContentInto(doc, content);
    expect(update.byteLength).toBeLessThan(Y.encodeStateAsUpdate(doc).byteLength / 20);
    Y.applyUpdate(peer, update);
    expect(peer.store.pendingStructs).toBeNull();
    expect(peer.getText('source').toString()).toBe(content);
    expect(peer.getXmlFragment('default').toString()).toBe(
      doc.getXmlFragment('default').toString(),
    );
    expect(Y.equalSnapshots(Y.snapshot(peer), Y.snapshot(doc))).toBe(true);
  } finally {
    doc.destroy();
    peer.destroy();
  }
});

test('staging without a precomputed parse resolves wiki embeds through the given resolver', () => {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(
      doc,
      stageFileContent(undefined, '![[pic.png]]\n', undefined, {
        resolveEmbed: (basename) => (basename === 'pic.png' ? 'media/pic.png' : null),
        sourcePath: 'journal/today',
      }),
    );
    const embed = doc.getXmlFragment('default').get(0);
    expect(embed).toBeInstanceOf(Y.XmlElement);
    expect((embed as Y.XmlElement).getAttribute('props')).toMatchObject({ src: '/media/pic.png' });
  } finally {
    doc.destroy();
  }
});
