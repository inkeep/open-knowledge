import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { plainText, xmlTextContaining } from './fragment-text.test-helper.ts';
import { mdManager, schema } from './md-manager.ts';
import { resetMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';

const PEER_ORIGIN = { source: 'connection', context: { origin: 'peer-update' } };
const RICH_EDIT = 'ZZ ';

interface Page {
  name: string;
  body: string;
  richEditBefore: string;
}

const PAGES: Page[] = [
  {
    name: 'an edit in a later block',
    body: '\uFEFFIntro\n\nAnother\n',
    richEditBefore: 'Another',
  },
  {
    name: 'an edit in the first block',
    body: '\uFEFFIntro\n\nAnother\n',
    richEditBefore: 'Intro',
  },
  {
    name: 'an edit in a middle block',
    body: '\uFEFFIntro\n\nMiddle\n\nAnother\n',
    richEditBefore: 'Middle',
  },
  {
    name: 'CRLF line endings and an edit in a later block',
    body: '\uFEFFIntro\r\n\r\nAnother\r\n',
    richEditBefore: 'Another',
  },
  {
    name: 'CRLF line endings and an edit in the first block',
    body: '\uFEFFIntro\r\n\r\nAnother\r\n',
    richEditBefore: 'Intro',
  },
];

type Route = 'source-mode load' | 'agent write' | 'file-watcher intake';
const ROUTES: Route[] = ['source-mode load', 'agent write', 'file-watcher intake'];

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

function seed(server: Y.Doc, writer: Y.Doc, route: Route, body: string): void {
  if (route === 'source-mode load') {
    writer.getText('source').insert(0, body);
    push(writer, server);
  } else if (route === 'agent write') {
    server.transact(() => composeAndWriteRawBody(server, body, 'agent'), AGENT_WRITE_ORIGIN);
  } else {
    server.transact(() => applyDiskContentToDoc(server, body), FILE_WATCHER_ORIGIN);
  }
}

describe.each(PAGES)(
  'a page that parses cleanly and starts with a byte-order mark, with $name',
  (page) => {
    const edited = page.body.replace(page.richEditBefore, `${RICH_EDIT}${page.richEditBefore}`);

    test.each(ROUTES)(
      'after the %s, one rich-text edit leaves the page source plus only the edit',
      (route) => {
        const server = new Y.Doc();
        const editor = new Y.Doc();
        const viewer = new Y.Doc();
        const stop = setupServerObservers({
          doc: server,
          xmlFragment: server.getXmlFragment('default'),
          ytext: server.getText('source'),
          mdManager,
          schema,
          documentPath: 'bom-page-bytes.md',
        });
        try {
          seed(server, viewer, route, page.body);
          pull(server, editor, viewer);
          expect(server.getText('source').toString()).toBe(page.body);
          expect(getParseHealth().parseFallback).toMatchObject({ blockLevel: 0, wholeDoc: 0 });

          editor.transact(() => {
            const node = xmlTextContaining(editor.getXmlFragment('default'), page.richEditBefore);
            node.insert(plainText(node).indexOf(page.richEditBefore), RICH_EDIT);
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
  },
);
