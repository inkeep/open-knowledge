import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody, replaceRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { applyCommittedPublication } from './committed-publication.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { createDocExtensions } from './doc-extensions.ts';
import { plainText, xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { resetMetrics } from './metrics.ts';
import { destroyParsePool, precomputeParse } from './parse-pool.ts';
import { PARSER_OVERFLOW_NEST } from './parser-overflow-nest.test-helper.ts';
import { setupServerObservers } from './server-observers.ts';

const PEER_ORIGIN = { source: 'connection', context: { origin: 'peer-update' } };
const RICH_EDIT = 'ZZ ';
const UNPARSEABLE = `${PARSER_OVERFLOW_NEST}deep`;
const MISMATCHED = '<Foo>broken</Bar>';
const DOC_NAME = 'recovered-page-bytes.md';

interface Page {
  name: string;
  body: string;
  editBefore?: string;
  wholeDocument?: boolean;
}

const PAGES: Page[] = [
  {
    name: 'one newline before a first block that parses, recovered block by block',
    body: `\nIntro\n\n${UNPARSEABLE}\n\nAnother\n`,
  },
  {
    name: 'one newline before a broken first block, recovered around a positioned error',
    body: `\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'one newline before a first block that parses, recovered around a positioned error',
    body: `\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'several newlines before a broken first block, recovered around a positioned error',
    body: `\n\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark, recovered block by block',
    body: `\uFEFFIntro\n\n${UNPARSEABLE}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark before a broken first block, recovered around a positioned error',
    body: `\uFEFF${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark before a first block that parses, recovered around a positioned error',
    body: `\uFEFFIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'runs of extra blank lines around a block recovered around a positioned error',
    body: `Intro\n\n\n\n${MISMATCHED}\n\n\nAnother\n`,
  },
  {
    name: 'frontmatter before a block recovered around a positioned error',
    body: `---\ntitle: Recovered\n---\n\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'frontmatter and two blank lines before a block recovered around a positioned error',
    body: `---\ntitle: T\n---\n\n\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'frontmatter and two blank lines before a first block that parses, recovered block by block',
    body: `---\ntitle: T\n---\n\n\nIntro\n\n${UNPARSEABLE}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark before a single block that falls back whole',
    body: `\uFEFF${UNPARSEABLE}\n`,
    editBefore: 'deep',
    wholeDocument: true,
  },
  {
    name: 'a byte-order mark and one newline before a single block that falls back whole',
    body: `\uFEFF\n${UNPARSEABLE}\n`,
    editBefore: 'deep',
    wholeDocument: true,
  },
  {
    name: 'CRLF line endings and one blank line before a first block that parses, recovered around a positioned error',
    body: `\r\nIntro\r\n\r\n${MISMATCHED}\r\n\r\nAnother\r\n`,
  },
  {
    name: 'CRLF line endings and one blank line before a broken first block, recovered around a positioned error',
    body: `\r\n${MISMATCHED}\r\n\r\nAnother\r\n`,
  },
  {
    name: 'CRLF line endings and two blank lines before a block recovered around a positioned error',
    body: `\r\n\r\nIntro\r\n\r\n${MISMATCHED}\r\n\r\nAnother\r\n`,
  },
  {
    name: 'CRLF line endings, a byte-order mark and one blank line before a block recovered around a positioned error',
    body: `\uFEFF\r\nIntro\r\n\r\n${MISMATCHED}\r\n\r\nAnother\r\n`,
  },
  {
    name: 'CRLF line endings, frontmatter and two blank lines before a block recovered around a positioned error',
    body: `---\r\ntitle: T\r\n---\r\n\r\n\r\nIntro\r\n\r\n${MISMATCHED}\r\n\r\nAnother\r\n`,
  },
];

const RAW_BLOCK_REMOVALS: Page[] = [
  {
    name: 'one newline before a first block that parses, recovered around a positioned error',
    body: `\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark, recovered around a positioned error',
    body: `\uFEFFIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'one newline before a first block that parses, recovered block by block',
    body: `\nIntro\n\n${UNPARSEABLE}\n\nAnother\n`,
  },
  {
    name: 'a byte-order mark, recovered block by block',
    body: `\uFEFFIntro\n\n${UNPARSEABLE}\n\nAnother\n`,
  },
  {
    name: 'frontmatter and two blank lines before a block recovered around a positioned error',
    body: `---\ntitle: T\n---\n\n\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
];

const OFFLOADED_PARSE_ROUTE = 'file-watcher intake with an offloaded parse';

type Route =
  | 'source-mode load'
  | 'agent write'
  | 'agent replace'
  | 'file-watcher intake'
  | typeof OFFLOADED_PARSE_ROUTE
  | 'committed publication';
const ROUTES: Route[] = [
  'source-mode load',
  'agent write',
  'agent replace',
  'file-watcher intake',
  OFFLOADED_PARSE_ROUTE,
  'committed publication',
];

const ENV_KEYS = ['NODE_ENV', 'OK_BRIDGE_THROW_ON_VIOLATION', 'OK_RETHROW_BRIDGE_LOSS'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.NODE_ENV = 'production';
  delete process.env.OK_BRIDGE_THROW_ON_VIOLATION;
  delete process.env.OK_RETHROW_BRIDGE_LOSS;
  resetMetrics();
  resetParseHealth();
  __resetBridgeWatchdogForTests();
});

afterAll(async () => {
  await destroyParsePool();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetParseHealth();
});

function push(peer: Y.Doc, server: Y.Doc): void {
  Y.applyUpdate(server, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)), PEER_ORIGIN);
}

function pull(server: Y.Doc, ...peers: Y.Doc[]): void {
  for (const peer of peers) {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer)));
  }
}

async function seed(server: Y.Doc, writer: Y.Doc, route: Route, body: string): Promise<void> {
  switch (route) {
    case 'source-mode load':
      writer.getText('source').insert(0, body);
      push(writer, server);
      return;
    case 'agent write':
      server.transact(() => composeAndWriteRawBody(server, body, 'agent'), AGENT_WRITE_ORIGIN);
      return;
    case 'agent replace':
      server.transact(() => replaceRawBody(server, body), AGENT_WRITE_ORIGIN);
      return;
    case 'file-watcher intake':
      server.transact(() => applyDiskContentToDoc(server, body), FILE_WATCHER_ORIGIN);
      return;
    case OFFLOADED_PARSE_ROUTE: {
      const precomputed = await precomputeParse(body, undefined, 0);
      expect(precomputed?.rawContent).toBe(body);
      server.transact(
        () =>
          applyDiskContentToDoc(
            server,
            body,
            undefined,
            undefined,
            undefined,
            undefined,
            precomputed,
          ),
        FILE_WATCHER_ORIGIN,
      );
      return;
    }
    case 'committed publication': {
      const staged = new Y.Doc();
      Y.applyUpdate(staged, Y.encodeStateAsUpdate(server));
      staged.getText('source').insert(0, body);
      applyCommittedPublication(
        server,
        DOC_NAME,
        Y.encodeStateAsUpdate(staged, Y.encodeStateVector(server)),
        createDocExtensions(),
        undefined,
      );
      return;
    }
  }
}

function rawFallbackIndex(doc: Y.Doc): number {
  return doc
    .getXmlFragment('default')
    .toArray()
    .findIndex((child) => child instanceof Y.XmlElement && child.nodeName === 'rawMdxFallback');
}

function rawFallbackNodes(doc: Y.Doc): number {
  return doc
    .getXmlFragment('default')
    .toArray()
    .filter((child) => child instanceof Y.XmlElement && child.nodeName === 'rawMdxFallback').length;
}

function expectRecoveredInThisThread(route: Route, recovery: object): void {
  if (route === OFFLOADED_PARSE_ROUTE) return;
  expect(getParseHealth().parseFallback).toMatchObject(recovery);
}

function observe(server: Y.Doc): () => void {
  return setupServerObservers({
    doc: server,
    xmlFragment: server.getXmlFragment('default'),
    ytext: server.getText('source'),
    mdManager,
    schema,
    docName: DOC_NAME,
  });
}

describe.each(PAGES)('a recovered page with $name', (page) => {
  const editBefore = page.editBefore ?? 'Another';
  const edited = page.body.replace(editBefore, `${RICH_EDIT}${editBefore}`);
  const recovery = page.wholeDocument
    ? { blockLevel: 0, wholeDoc: 1 }
    : { blockLevel: 1, wholeDoc: 0 };

  test.each(ROUTES)(
    'after the %s, one rich-text edit leaves the page source plus only the edit',
    async (route) => {
      const server = new Y.Doc();
      const editor = new Y.Doc();
      const viewer = new Y.Doc();
      const stop = observe(server);
      try {
        await seed(server, viewer, route, page.body);
        pull(server, editor, viewer);
        expect(server.getText('source').toString()).toBe(page.body);
        expectRecoveredInThisThread(route, recovery);
        expect(rawFallbackNodes(editor)).toBe(1);

        editor.transact(() => {
          const node = xmlTextContaining(editor.getXmlFragment('default'), editBefore);
          node.insert(plainText(node).indexOf(editBefore), RICH_EDIT);
        });
        push(editor, server);
        pull(server, editor, viewer);

        expect(server.getText('source').toString()).toBe(edited);
        expect(editor.getText('source').toString()).toBe(edited);
        expect(viewer.getText('source').toString()).toBe(edited);
      } finally {
        stop();
      }
    },
  );
});

async function addBlankLinesAtTopThenEdit(body: string): Promise<string> {
  const server = new Y.Doc();
  const editor = new Y.Doc();
  const stop = observe(server);
  try {
    await seed(server, editor, 'source-mode load', body);
    pull(server, editor);
    editor.transact(() => {
      editor
        .getXmlFragment('default')
        .insert(0, [new Y.XmlElement('paragraph'), new Y.XmlElement('paragraph')]);
    });
    push(editor, server);
    pull(server, editor);
    editor.transact(() => {
      const node = xmlTextContaining(editor.getXmlFragment('default'), 'Another');
      node.insert(plainText(node).indexOf('Another'), RICH_EDIT);
    });
    push(editor, server);
    pull(server, editor);
    expect(editor.getText('source').toString()).toBe(server.getText('source').toString());
    return server.getText('source').toString();
  } finally {
    stop();
  }
}

describe.each([
  {
    name: 'one blank line before its first block',
    body: `\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
  {
    name: 'frontmatter and two blank lines after it',
    body: `---\ntitle: T\n---\n\n\nIntro\n\n${MISMATCHED}\n\nAnother\n`,
  },
])('a recovered CRLF page with $name', (page) => {
  test('gains the same blank lines as its LF twin when a peer adds two at the top, then edits', async () => {
    const lf = await addBlankLinesAtTopThenEdit(page.body);
    const crlf = await addBlankLinesAtTopThenEdit(page.body.replaceAll('\n', '\r\n'));

    expect(lf).toContain(`${RICH_EDIT}Another`);
    expect(crlf).toBe(lf.replaceAll('\n', '\r\n'));
  });
});

describe.each(RAW_BLOCK_REMOVALS)('a recovered page with $name', (page) => {
  const brokenBlock = page.body.includes(MISMATCHED) ? MISMATCHED : UNPARSEABLE;
  const withoutBrokenBlock = page.body.replace(`${brokenBlock}\n\n`, '');

  test.each(ROUTES)(
    'after the %s, a rich-text edit that removes the broken block leaves only that block gone',
    async (route) => {
      const server = new Y.Doc();
      const editor = new Y.Doc();
      const viewer = new Y.Doc();
      const stop = observe(server);
      try {
        await seed(server, viewer, route, page.body);
        pull(server, editor, viewer);
        expect(server.getText('source').toString()).toBe(page.body);
        expectRecoveredInThisThread(route, { blockLevel: 1, wholeDoc: 0 });
        expect(rawFallbackNodes(editor)).toBe(1);

        editor.transact(() => {
          editor.getXmlFragment('default').delete(rawFallbackIndex(editor), 1);
        });
        push(editor, server);
        pull(server, editor, viewer);

        expect(rawFallbackNodes(server)).toBe(0);
        expect(server.getText('source').toString()).toBe(withoutBrokenBlock);
        expect(editor.getText('source').toString()).toBe(withoutBrokenBlock);
        expect(viewer.getText('source').toString()).toBe(withoutBrokenBlock);
      } finally {
        stop();
      }
    },
  );
});

const WELL_FORMED_FRONTMATTER_PAGES: Page[] = [
  {
    name: 'two blank lines after the frontmatter',
    body: '---\ntitle: T\n---\n\n\nIntro\n\nAnother\n',
  },
  {
    name: 'three blank lines after the frontmatter',
    body: '---\ntitle: T\n---\n\n\n\nIntro\n\nAnother\n',
  },
];

describe.each(WELL_FORMED_FRONTMATTER_PAGES)('a page that parses whole, with $name', (page) => {
  const edited = page.body.replace('Another', `${RICH_EDIT}Another`);

  test.each(ROUTES)(
    'after the %s, one rich-text edit leaves the page source plus only the edit',
    async (route) => {
      const server = new Y.Doc();
      const editor = new Y.Doc();
      const viewer = new Y.Doc();
      const stop = observe(server);
      try {
        await seed(server, viewer, route, page.body);
        pull(server, editor, viewer);
        expect(server.getText('source').toString()).toBe(page.body);
        expect(rawFallbackNodes(editor)).toBe(0);

        editor.transact(() => {
          const node = xmlTextContaining(editor.getXmlFragment('default'), 'Another');
          node.insert(plainText(node).indexOf('Another'), RICH_EDIT);
        });
        push(editor, server);
        pull(server, editor, viewer);

        expect(server.getText('source').toString()).toBe(edited);
        expect(editor.getText('source').toString()).toBe(edited);
        expect(viewer.getText('source').toString()).toBe(edited);
      } finally {
        stop();
      }
    },
  );
});
