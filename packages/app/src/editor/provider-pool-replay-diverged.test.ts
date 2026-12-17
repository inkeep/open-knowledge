import { randomUUID } from 'node:crypto';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
  MarkdownManager,
  parsedBodyOf,
} from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { ProviderPool } from './provider-pool.test-helper';

const DUMMY_WS = 'ws://localhost:1/collab';
const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const BASE_MD = '# Notes\n\nSettled paragraph.\n';
const BUFFERED_MD = '# Notes\n\nSettled paragraph.\n\nUnsynced source-mode line.\n';
const BUFFERED_MARKER = 'Unsynced source-mode line.';
const MOVED_MD = '# Notes\n\nA different paragraph, authored elsewhere.\n';
const MOVED_MARKER = 'authored elsewhere';

function buildTwoSurfaceState(
  baseMd: string,
  editedMd: string,
): { delta: Uint8Array; fullState: Uint8Array } {
  const doc = new Y.Doc();
  doc.transact(() => {
    doc.getText('source').insert(0, editedMd);
    updateYFragment(
      doc,
      doc.getXmlFragment('default'),
      schema.nodeFromJSON(mdManager.parse(baseMd)),
      {
        mapping: new Map(),
        isOMark: new Map(),
      },
    );
  });
  const fullState = Y.encodeStateAsUpdate(doc);
  const delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(new Y.Doc()));
  doc.destroy();
  return { delta, fullState };
}

function emittedEvents(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.flatMap(([first]) => {
    if (typeof first !== 'string') return [];
    try {
      const parsed = JSON.parse(first) as { event?: unknown };
      return typeof parsed.event === 'string' ? [parsed.event] : [];
    } catch {
      return [];
    }
  });
}

let pool: ProviderPool;
let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;

function replaySettled(): boolean {
  const seen = [...emittedEvents(warn), ...emittedEvents(info)];
  return (
    seen.includes('ok-buffer-replay-content-applied') ||
    seen.includes('ok-pool-buffer-replay-delta-applied')
  );
}

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  pool?.dispose();
  vi.restoreAllMocks();
});

function armReplay(serverContent: string): { documentPath: string; ytext: Y.Text } {
  const documentPath = `pp-diverged-${randomUUID()}`;
  const { delta, fullState } = buildTwoSurfaceState(BASE_MD, BUFFERED_MD);
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(documentPath);
  if (!entry) throw new Error('expected entry');
  entry.observerCleanup = () => {};
  const ytext = entry.provider.document.getText('source');
  ytext.insert(0, serverContent);
  pool.__test_seedBufferedUpdate(documentPath, delta, { fullState, durable: false });
  entry.provider.emit('synced', { state: true });
  return { documentPath, ytext };
}

describe('content-level replay against content the server has moved past', () => {
  it('refuses the splice and reports the divergence', async () => {
    const { ytext } = armReplay(MOVED_MD);

    await vi.waitFor(() => {
      expect(replaySettled()).toBe(true);
    });

    expect(ytext.toString()).toContain(MOVED_MARKER);
    expect(emittedEvents(warn)).toContain('ok-buffer-replay-diverged');
    expect(emittedEvents(warn)).not.toContain('ok-buffer-replay-content-applied');
    expect(emittedEvents(info)).toContain('ok-pool-buffer-replay-delta-applied');
  });

  it('splices the same buffer when the server content has NOT moved', async () => {
    const { ytext } = armReplay(BASE_MD);

    await vi.waitFor(() => {
      expect(emittedEvents(warn)).toContain('ok-buffer-replay-content-applied');
    });
    expect(ytext.toString()).toContain(BUFFERED_MARKER);
    expect(emittedEvents(warn)).not.toContain('ok-buffer-replay-diverged');
  });
});

describe('content-level replay of an edit the comparator cannot see', () => {
  const BLANK_RUN_MD = '# Notes\n\n\n\nSettled paragraph.\n';

  it('recovers buffered blank lines the server state lacks', async () => {
    const documentPath = `pp-blank-${randomUUID()}`;
    const { delta, fullState } = buildTwoSurfaceState(BASE_MD, BLANK_RUN_MD);
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    const ytext = entry.provider.document.getText('source');
    ytext.insert(0, BASE_MD);
    pool.__test_seedBufferedUpdate(documentPath, delta, { fullState, durable: false });
    entry.provider.emit('synced', { state: true });

    await vi.waitFor(() => {
      expect(emittedEvents(warn)).toContain('ok-buffer-replay-content-applied');
    });
    expect(ytext.toString()).toContain('# Notes\n\n\n\nSettled paragraph.');
    expect(emittedEvents(warn)).not.toContain('ok-buffer-replay-diverged');
  });
});

describe('content-level replay of a rich-text edit keeps the page head', () => {
  const EDITED_BODY = '# Notes\n\nSettled paragraph, edited in the editor.\n';

  it.each([
    ['frontmatter followed directly by the body', '---\ntitle: Notes\n---\n', '\n'],
    ['one blank line after the frontmatter', '---\ntitle: Notes\n---\n\n', '\n'],
    ['two blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n', '\n'],
    ['three blank lines after the frontmatter', '---\ntitle: Notes\n---\n\n\n\n', '\n'],
    ['no frontmatter and one leading blank line', '\n', '\n'],
    ['a byte-order mark', '\uFEFF', '\n'],
    ['CRLF line endings and one leading blank line', '\r\n', '\r\n'],
    ['CRLF line endings and two leading blank lines', '\r\n\r\n', '\r\n'],
    [
      'CRLF line endings and two blank lines after the frontmatter',
      '---\r\ntitle: Notes\r\n---\r\n\r\n\r\n',
      '\r\n',
    ],
  ])('a page with %s', async (_shape, head, eol) => {
    const documentPath = `pp-head-${randomUUID()}`;
    const serverPage = `${head}${BASE_MD.replaceAll('\n', eol)}`;
    const editedPage = `${head}${EDITED_BODY.replaceAll('\n', eol)}`;
    const buffered = new Y.Doc();
    buffered.transact(() => {
      buffered.getText('source').insert(0, serverPage);
      updateYFragment(
        buffered,
        buffered.getXmlFragment('default'),
        schema.nodeFromJSON(mdManager.parseWithFallback(parsedBodyOf(editedPage))),
        { mapping: new Map(), isOMark: new Map() },
      );
    });
    const fullState = Y.encodeStateAsUpdate(buffered);
    buffered.destroy();
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    const ytext = entry.provider.document.getText('source');
    ytext.insert(0, serverPage);
    pool.__test_seedBufferedUpdate(documentPath, fullState, { fullState, durable: false });
    entry.provider.emit('synced', { state: true });

    await vi.waitFor(() => {
      expect(emittedEvents(warn)).toContain('ok-buffer-replay-content-applied');
    });
    expect(ytext.toString()).toBe(editedPage);
  });
});

describe('content-level replay of a deletion onto a rebuilt page', () => {
  it('removes the deleted line the rebuilt page still shows', async () => {
    const documentPath = `pp-rebuilt-deletion-${randomUUID()}`;
    const buffered = new Y.Doc();
    buffered.transact(() => {
      buffered.getText('source').insert(0, BUFFERED_MD);
      updateYFragment(
        buffered,
        buffered.getXmlFragment('default'),
        schema.nodeFromJSON(mdManager.parse(BUFFERED_MD)),
        { mapping: new Map(), isOMark: new Map() },
      );
    });
    const beforeDeletion = Y.encodeStateVector(buffered);
    const source = buffered.getText('source');
    source.delete(BASE_MD.length, source.length - BASE_MD.length);
    const delta = Y.encodeStateAsUpdate(buffered, beforeDeletion);
    const fullState = Y.encodeStateAsUpdate(buffered);
    buffered.destroy();
    expect(Y.decodeUpdate(delta).structs, 'the saved edit only deletes').toHaveLength(0);
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    const ytext = entry.provider.document.getText('source');
    ytext.insert(0, BUFFERED_MD);
    pool.__test_seedBufferedUpdate(documentPath, delta, { fullState, durable: false });
    entry.provider.emit('synced', { state: true });

    await vi.waitFor(() => {
      expect(replaySettled()).toBe(true);
    });
    expect(ytext.toString()).toBe(BASE_MD);
    expect(emittedEvents(warn)).toContain('ok-buffer-replay-content-applied');
  });
});

describe('content-level replay of an edit typed into an empty page the server rebuilt', () => {
  it('writes the typed text into the rebuilt empty page', async () => {
    const documentPath = `pp-rebuilt-empty-${randomUUID()}`;
    const typed = 'Typed into an empty page.';
    const buffered = new Y.Doc();
    const paragraphText = new Y.XmlText();
    buffered.transact(() => {
      buffered.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, 'kept-lineage');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [paragraphText]);
      buffered.getXmlFragment('default').insert(0, [paragraph]);
    });
    const beforeTyping = Y.encodeStateVector(buffered);
    paragraphText.insert(0, typed);
    const delta = Y.encodeStateAsUpdate(buffered, beforeTyping);
    const fullState = Y.encodeStateAsUpdate(buffered);
    buffered.destroy();
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    const live = entry.provider.document;
    live.transact(() => {
      live.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, 'kept-lineage');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText()]);
      live.getXmlFragment('default').insert(0, [paragraph]);
    });
    const ytext = live.getText('source');
    pool.__test_seedBufferedUpdate(documentPath, delta, { fullState, durable: false });
    entry.provider.emit('synced', { state: true });

    await vi.waitFor(() => {
      expect(replaySettled()).toBe(true);
    });
    expect(ytext.toString()).toContain(typed);
    expect(emittedEvents(warn)).toContain('ok-buffer-replay-content-applied');
  });
});
