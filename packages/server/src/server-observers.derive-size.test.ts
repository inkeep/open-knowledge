import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { resetMetrics } from './metrics.ts';
import { OBSERVER_SYNC_ORIGIN, setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const SOURCE_EDIT_ORIGIN = { source: 'connection' as const, context: { origin: 'user-typing' } };

const sha = (n: number) => (Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, '0');
const commitRow = (n: number, author: string) =>
  `| 2026-10-${String(1 + (n % 28)).padStart(2, '0')} | [\`${sha(n)}\`](https://github.com/acme/example-project/commit/${sha(n)}) Fix tracker regression ${n} ([#${5000 + n}](https://github.com/acme/example-project/pull/${5000 + n})) | Web UI | ${author} |`;

interface TrackerEdits {
  readonly authors?: Record<number, string>;
  readonly cards?: Record<number, number>;
}

function tracker({ authors = {}, cards = {} }: TrackerEdits = {}): string {
  return [
    '# Launch tracker',
    '',
    '```html preview',
    '<div class="grid">',
    ...Array.from(
      { length: 60 },
      (_, i) =>
        `  <div class="card" data-id="w${i}"><span>Workstream ${i}</span><b>${cards[i] ?? 40 + (i % 50)}%</b></div>`,
    ),
    '</div>',
    '```',
    '',
    '## Recent work',
    '',
    '<details>',
    '<summary>Commits, newest first</summary>',
    '',
    '| Date | Commit | Area | Author |',
    '| - | - | - | - |',
    ...Array.from({ length: 120 }, (_, i) => commitRow(400 - i, authors[i] ?? 'Alex')),
    '',
    '</details>',
    '',
  ].join('\n');
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function attach(raw: string) {
  __resetBridgeWatchdogForTests();
  resetMetrics();
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  doc.transact(() => {
    composeAndWriteRawBody(doc, raw, 'file-watcher');
  }, FILE_WATCHER_ORIGIN);
  cleanups.push(
    setupServerObservers({
      doc,
      xmlFragment,
      ytext,
      mdManager,
      schema,
      documentPath: 'derive-size',
    }),
  );
  let derived = 0;
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === OBSERVER_SYNC_ORIGIN) derived += update.length;
  });
  return { doc, xmlFragment, ytext, derivedBytes: () => derived };
}

function editSourceLines(doc: Y.Doc, ytext: Y.Text, from: string, to: string): void {
  const before = from.split('\n');
  const after = to.split('\n');
  expect(after).toHaveLength(before.length);
  doc.transact(() => {
    let offset = 0;
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) {
        ytext.delete(offset, before[i]?.length ?? 0);
        ytext.insert(offset, after[i] ?? '');
      }
      offset += (after[i]?.length ?? 0) + 1;
    }
  }, SOURCE_EDIT_ORIGIN);
}

function expectFreshDerive(xmlFragment: Y.XmlFragment, ytext: Y.Text, md: string): void {
  const stored = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
  expect(ytext.toString()).toBe(md);
  expect(stored).toEqual(schema.nodeFromJSON(mdManager.parse(md)).toJSON());
  expect(mdManager.serialize(stored)).toBe(md);
}

test('editing three cells inside a 23 KB accordion derives the cells, not the accordion source', () => {
  const raw = tracker();
  const next = tracker({ authors: { 3: 'Mira', 40: 'Sam', 90: 'Lee' } });
  const { doc, xmlFragment, ytext, derivedBytes } = attach(raw);

  editSourceLines(doc, ytext, raw, next);

  expect(derivedBytes()).toBeLessThan(1_000);
  expectFreshDerive(xmlFragment, ytext, next);
});

test('editing three distant lines of a code block derives those lines, not the span between them', () => {
  const raw = tracker();
  const next = tracker({ cards: { 4: 49, 31: 12, 57: 3 } });
  const { doc, xmlFragment, ytext, derivedBytes } = attach(raw);

  editSourceLines(doc, ytext, raw, next);

  expect(derivedBytes()).toBeLessThan(500);
  expectFreshDerive(xmlFragment, ytext, next);
});
