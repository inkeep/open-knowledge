import {
  BridgeMergeContentLossError,
  DOCUMENT_OPEN_BYTE_LIMIT,
  mergeThreeWay,
} from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';

const large = 300 * 1024;
const editor = 'a'.repeat(large);
const raw = `\r\n${'b'.repeat(large)}\r\n`;

function conflictingWrites(source: string, fragment: string) {
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  doc.transact(
    () => composeAndWriteRawBody(doc, 'Original\n', 'file-watcher'),
    FILE_WATCHER_ORIGIN,
  );
  const paragraph = xmlFragment.get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('missing paragraph');
  const node = paragraph.get(0);
  if (!(node instanceof Y.XmlText)) throw new Error('missing text');
  const cleanup = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema,
    documentPath: 'page-limit.md',
    maxMergedSourceBytes: DOCUMENT_OPEN_BYTE_LIMIT,
  });
  const publications: number[] = [];
  ytext.observe(() => publications.push(Buffer.byteLength(ytext.toString())));
  return {
    apply: () =>
      doc.transact(
        () => {
          ytext.delete(0, ytext.length);
          ytext.insert(0, source);
          node.delete(0, node.length);
          node.insert(0, fragment);
        },
        { source: 'connection', context: { origin: 'concurrent' } },
      ),
    ytext,
    publications,
    xmlFragment,
    cleanup: () => {
      cleanup();
      doc.destroy();
    },
  };
}

test('reports a refused merge result that duplicates a line as growth and as a page refusal', ({
  onTestFinished,
}) => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
  vi.stubEnv('OK_TELEMETRY_VERBOSE', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  resetMetrics();
  onTestFinished(resetMetrics);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const repeated = 'A duplicated paragraph of substantive length here';
  const source = `${'b'.repeat(large)}\n\n${repeated}\n`;
  const rig = conflictingWrites(source, `${editor}\n${repeated}`);
  onTestFinished(rig.cleanup);
  rig.apply();
  expect(rig.ytext.toString()).toBe(source);
  const verdicts = warning.mock.calls
    .filter(([msg]) => String(msg).includes('"bridge-merge-content-loss"'))
    .map(([msg]) => JSON.parse(String(msg)).which);
  expect(verdicts).toEqual(['growth', 'page-limit']);
  expect(getMetrics().bridgeMergeContentGrowth).toBe(1);
  expect(getMetrics().bridgeMergeContentLoss).toBe(0);
});

test.for(['test', 'production'])(
  'keeps the source through incompatible 300 KiB rewrites in %s',
  (mode, { onTestFinished }) => {
    vi.stubEnv('NODE_ENV', mode);
    vi.stubEnv('OK_RETHROW_BRIDGE_LOSS', undefined);
    vi.stubEnv('OK_TELEMETRY_VERBOSE', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    resetMetrics();
    onTestFinished(resetMetrics);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());
    const rig = conflictingWrites(raw, editor);
    onTestFinished(rig.cleanup);
    expect(Buffer.byteLength(mergeThreeWay('Original', editor, 'b'.repeat(large)))).toBe(
      2 * large + 1,
    );
    if (mode === 'test') {
      expect(rig.apply).toThrow(
        expect.objectContaining({
          name: BridgeMergeContentLossError.name,
          info: expect.objectContaining({ result: raw }),
        }),
      );
    } else rig.apply();
    expect(rig.publications).toEqual([Buffer.byteLength(raw)]);
    expect(rig.ytext.toString()).toBe(raw);
    const losses = warning.mock.calls.filter(([msg]) =>
      String(msg).includes('"bridge-merge-content-loss"'),
    );
    expect(losses).toHaveLength(1);
    expect(JSON.parse(losses[0][0])).toMatchObject({
      docName: 'page-limit.md',
      which: 'page-limit',
      candidateBytes: Buffer.byteLength(`\r\n${editor}\r\n${raw.slice(2)}`),
      redacted: true,
      lostSubstrings: [],
    });
    expect(getMetrics().bridgeMergeContentGrowth).toBe(0);
    expect(getMetrics().bridgeMergeContentLoss).toBe(0);
    if (mode === 'production') {
      const live = () => yXmlFragmentToProseMirrorRootNode(rig.xmlFragment, schema);
      expect(live().eq(schema.nodeFromJSON(mdManager.parse(raw)))).toBe(true);
      const paragraph = rig.xmlFragment.get(0);
      if (!(paragraph instanceof Y.XmlElement)) throw new Error('missing derived paragraph');
      const text = paragraph.get(0);
      if (!(text instanceof Y.XmlText)) throw new Error('missing derived text');
      text.insert(text.length, '!');
      const expected = raw.replace(/\r\n$/, '!\r\n');
      expect(rig.ytext.toString()).toBe(expected);
      expect(live().eq(schema.nodeFromJSON(mdManager.parse(expected)))).toBe(true);
    }
  },
);

test.for([0, 1])(
  'counts UTF-8 bytes after restoring CRLF at the limit plus %i',
  (extra, { onTestFinished }) => {
    onTestFinished(resetMetrics);
    const source = 'é'.repeat(128 * 1024);
    const fragment = 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT - Buffer.byteLength(source) - 4 + extra);
    const current = `${source}\r\n`;
    const rig = conflictingWrites(current, fragment);
    onTestFinished(rig.cleanup);
    const candidate = `${fragment}\r\n${current}`;
    expect(Buffer.byteLength(candidate)).toBe(DOCUMENT_OPEN_BYTE_LIMIT + extra);
    if (extra) {
      expect(rig.apply).toThrow(
        expect.objectContaining({
          name: BridgeMergeContentLossError.name,
          info: expect.objectContaining({
            which: 'page-limit',
            candidateBytes: DOCUMENT_OPEN_BYTE_LIMIT + 1,
          }),
        }),
      );
      expect(rig.ytext.toString()).toBe(current);
    } else {
      rig.apply();
      expect(rig.ytext.toString()).toBe(candidate);
    }
  },
);

test('accepts a shrinking merge while the page is still above the line', ({ onTestFinished }) => {
  onTestFinished(resetMetrics);
  const tail = 'z'.repeat(DOCUMENT_OPEN_BYTE_LIMIT);
  const current = `Original\n\n${tail}\n`;
  const rig = conflictingWrites(current, 'New');
  onTestFinished(rig.cleanup);
  rig.apply();
  expect(rig.ytext.toString()).toBe(`New\n\n${tail}\n`);
});
