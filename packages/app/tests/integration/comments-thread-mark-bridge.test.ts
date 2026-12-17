import { COMMENT_THREAD_MARK_NAME, findCommentThreadRange } from '@inkeep/openknowledge-core';
import { CONCURRENT_REPLACE_WINDOW_MS } from '@inkeep/openknowledge-server';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type * as Y from 'yjs';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  assertAllConverged,
  createTestClients,
  createTestServer,
  pollUntil,
  schema,
  serializeFragment,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function docOf(fragment: Y.XmlFragment): PmNode {
  return yXmlFragmentToProseMirrorRootNode(fragment, schema);
}

function threadTextIn(fragment: Y.XmlFragment, threadId: string): string | null {
  const doc = docOf(fragment);
  const range = findCommentThreadRange(doc, threadId);
  return range === null ? null : doc.textBetween(range.from, range.to);
}

function commentOnPhrase(client: TestClient, phrase: string, threadId: string): void {
  const doc = docOf(client.fragment);
  let range: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (range !== null || !node.isText || node.text == null) return true;
    const at = node.text.indexOf(phrase);
    if (at !== -1) range = { from: pos + at, to: pos + at + phrase.length };
    return true;
  });
  if (range === null) throw new Error(`phrase not in client fragment: ${phrase}`);
  const { from, to } = range;

  const transform = new Transform(doc);
  transform.addMark(from, to, schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId }));
  client.doc.transact(() => {
    updateYFragment(client.doc, client.fragment, transform.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  });
}

function editSource(client: TestClient, find: string, replace: string): void {
  client.doc.transact(() => {
    const at = client.ytext.toString().indexOf(find);
    if (at === -1) throw new Error(`source text not found: ${find}`);
    client.ytext.delete(at, find.length);
    if (replace.length > 0) client.ytext.insert(at, replace);
  }, 'user-edit');
}

async function seedAndComment(
  markdown: string,
  phrase: string,
  threadId: string,
): Promise<TestClient[]> {
  const clients = await createTestClients(server.port, { count: 2 });
  const documentPath = clients[0].documentPath;
  await agentWriteMd(server.port, markdown, { documentPath, position: 'replace' });
  for (const client of clients) {
    await pollUntil(
      () => client.ytext.toString().includes(phrase),
      5000,
      50,
      `client to receive the seeded body`,
    );
  }

  commentOnPhrase(clients[0], phrase, threadId);
  for (const client of clients) {
    await pollUntil(
      () => threadTextIn(client.fragment, threadId) === phrase,
      5000,
      50,
      `both clients to see the new comment anchor`,
    );
  }
  return clients;
}

async function letConcurrentReplaceWindowLapse(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, CONCURRENT_REPLACE_WINDOW_MS + 250));
}

async function cleanup(clients: TestClient[]): Promise<void> {
  for (const client of clients) await client.cleanup();
}

describe('comment anchors across the markdown bridge', () => {
  test('a source edit in another paragraph leaves the anchor on its own words', async () => {
    const clients = await seedAndComment(
      'Intro paragraph here.\n\nAlpha beta gamma delta.\n',
      'beta gamma',
      'thread-src',
    );

    try {
      editSource(clients[1], 'Intro paragraph here.', 'Rewritten intro paragraph.');

      for (const client of clients) {
        await pollUntil(
          () => serializeFragment(client.fragment).includes('Rewritten intro paragraph.'),
          5000,
          50,
          `the source edit to reach the rebuilt fragment`,
        );
      }

      expect(threadTextIn(clients[0].fragment, 'thread-src')).toBe('beta gamma');
      expect(threadTextIn(clients[1].fragment, 'thread-src')).toBe('beta gamma');
      await assertAllConverged(clients);
    } finally {
      await cleanup(clients);
    }
  });

  test('a source edit that deletes the commented passage drops the anchor', async () => {
    const clients = await seedAndComment(
      'Intro paragraph here.\n\nAlpha beta gamma delta.\n',
      'beta gamma',
      'thread-lost',
    );

    try {
      editSource(clients[1], 'Alpha beta gamma delta.', 'A completely unrelated sentence.');

      for (const client of clients) {
        await pollUntil(
          () => serializeFragment(client.fragment).includes('completely unrelated sentence'),
          5000,
          50,
          `the deletion to reach the rebuilt fragment`,
        );
      }

      expect(threadTextIn(clients[0].fragment, 'thread-lost')).toBeNull();
      expect(threadTextIn(clients[1].fragment, 'thread-lost')).toBeNull();
      await assertAllConverged(clients);
    } finally {
      await cleanup(clients);
    }
  });

  test('an agent whole-document rewrite that keeps the passage keeps the anchor', async () => {
    const clients = await seedAndComment(
      'Intro paragraph here.\n\nAlpha beta gamma delta.\n',
      'beta gamma',
      'thread-agent',
    );

    try {
      await letConcurrentReplaceWindowLapse();
      await agentWriteMd(
        server.port,
        'A brand new opening line.\n\nAlpha beta gamma delta.\n\nAnd a new closing line.\n',
        { documentPath: clients[0].documentPath, position: 'replace' },
      );

      for (const client of clients) {
        await pollUntil(
          () => serializeFragment(client.fragment).includes('new closing line'),
          5000,
          50,
          `the agent rewrite to reach the rebuilt fragment`,
        );
      }

      expect(threadTextIn(clients[0].fragment, 'thread-agent')).toBe('beta gamma');
      expect(threadTextIn(clients[1].fragment, 'thread-agent')).toBe('beta gamma');
      await assertAllConverged(clients);
    } finally {
      await cleanup(clients);
    }
  });

  test('an agent rewrite of the passage itself carries the anchor to the replacement', async () => {
    const clients = await seedAndComment(
      'The quick brown fox jumps over the lazy dog.\n',
      'quick brown fox',
      'thread-rewrite',
    );

    try {
      await letConcurrentReplaceWindowLapse();
      await agentWriteMd(server.port, 'The swift red hound jumps over the lazy dog.\n', {
        documentPath: clients[0].documentPath,
        position: 'replace',
      });

      for (const client of clients) {
        await pollUntil(
          () => serializeFragment(client.fragment).includes('swift red hound'),
          5000,
          50,
          `the agent rewrite to reach the rebuilt fragment`,
        );
      }

      expect(threadTextIn(clients[0].fragment, 'thread-rewrite')).toBe('swift red hound');
      expect(threadTextIn(clients[1].fragment, 'thread-rewrite')).toBe('swift red hound');
      await assertAllConverged(clients);
    } finally {
      await cleanup(clients);
    }
  });

  test('deleting one of two identical passages does not move the anchor to the survivor', async () => {
    const clients = await seedAndComment(
      'First mentions the target phrase here.\n\nSecond mentions the target phrase too.\n',
      'target phrase',
      'thread-dup',
    );

    try {
      editSource(clients[1], 'First mentions the target phrase here.\n\n', '');

      for (const client of clients) {
        await pollUntil(
          () => !serializeFragment(client.fragment).includes('First mentions'),
          5000,
          50,
          `the deletion to reach the rebuilt fragment`,
        );
      }

      expect(threadTextIn(clients[0].fragment, 'thread-dup')).toBeNull();
      expect(threadTextIn(clients[1].fragment, 'thread-dup')).toBeNull();
      await assertAllConverged(clients);
    } finally {
      await cleanup(clients);
    }
  });
});
