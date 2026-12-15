import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  type CC1DerivedViewPayload,
  CC1DerivedViewPayloadSchema,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  agentWriteMdRequest,
  cliFetch,
  createTestServer,
  fetchDeadLinks,
  fetchTaggedDocuments,
  pollUntil,
  postToHost,
  waitForSync,
} from './test-harness.ts';

type RelationChannel = 'backlinks' | 'graph' | 'tags';
const RELATION_CHANNELS: readonly RelationChannel[] = ['backlinks', 'graph', 'tags'];

function connectRelationSignals(port: number): {
  provider: HocuspocusProvider;
  signals: CC1DerivedViewPayload[];
  destroy: () => void;
} {
  const document = new Y.Doc();
  const signals: CC1DerivedViewPayload[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: SYSTEM_DOC_NAME,
    document,
    connect: true,
    onStateless: ({ payload }) => {
      let raw: unknown;
      try {
        raw = JSON.parse(payload);
      } catch {
        return;
      }
      const parsed = CC1DerivedViewPayloadSchema.safeParse(raw);
      if (parsed.success && RELATION_CHANNELS.includes(parsed.data.ch as RelationChannel)) {
        signals.push(parsed.data);
      }
    },
  });
  return {
    provider,
    signals,
    destroy: () => {
      provider.destroy();
      document.destroy();
    },
  };
}

async function expectRelationSignalsAfter<T>(
  signals: readonly CC1DerivedViewPayload[],
  action: () => Promise<T>,
): Promise<T> {
  const baseline = new Map(
    RELATION_CHANNELS.map((channel) => [
      channel,
      signals.filter((signal) => signal.ch === channel).length,
    ]),
  );
  const result = await action();
  await pollUntil(
    () =>
      RELATION_CHANNELS.every(
        (channel) =>
          signals.filter((signal) => signal.ch === channel).length > (baseline.get(channel) ?? 0),
      ),
    5000,
    20,
  );
  return result;
}

async function postJson(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  method = 'POST',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response =
    method === 'POST'
      ? await postToHost(baseUrl, path, body)
      : await cliFetch(`${baseUrl}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function tagDocuments(baseUrl: string, tag: string): Promise<string[]> {
  const response = await fetchTaggedDocuments(baseUrl, tag);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { items: Array<{ path: string }> };
  return body.items.map((entry) => entry.path).sort();
}

async function linkingSources(baseUrl: string, missingTarget: string): Promise<string[]> {
  const response = await fetchDeadLinks(baseUrl);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    items: Array<{ target: string; sources: Array<{ path: string }> }>;
  };
  const entry = body.items.find((item) => item.target === missingTarget);
  return (entry?.sources ?? []).map((source) => source.path).sort();
}

test('direct create, duplicate, rename, and delete keep links and tags in lockstep', async () => {
  const server = await createTestServer();
  const relationSignals = connectRelationSignals(server.port);

  try {
    await waitForSync(relationSignals.provider);
    await wait(300);

    const created = await expectRelationSignalsAfter(relationSignals.signals, () =>
      agentWriteMdRequest(server, {
        docName: 'folder/item',
        markdown: '---\ntags: [lifecycle]\n---\n\nSee [[target]].\n',
        position: 'replace',
        agentId: 'lifecycle-agent',
      }),
    );
    expect(created.status).toBe(200);
    await pollUntil(async () => {
      const tags = await tagDocuments(server.baseUrl, 'lifecycle');
      const backlinks = await linkingSources(server.baseUrl, 'target');
      return tags.includes('folder/item.md') && backlinks.includes('folder/item.md');
    });
    expect(await tagDocuments(server.baseUrl, 'lifecycle')).toEqual(['folder/item.md']);
    expect(await linkingSources(server.baseUrl, 'target')).toEqual(['folder/item.md']);

    const fileDuplicate = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(server.baseUrl, '/api/duplicate-path', {
        kind: 'file',
        path: 'folder/item',
      }),
    );
    expect(fileDuplicate.status).toBe(200);
    expect(await tagDocuments(server.baseUrl, 'lifecycle')).toEqual([
      'folder/item copy.md',
      'folder/item.md',
    ]);

    const folderDuplicate = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(server.baseUrl, '/api/duplicate-path', {
        kind: 'folder',
        path: 'folder',
      }),
    );
    expect(folderDuplicate.status).toBe(200);
    expect(await tagDocuments(server.baseUrl, 'lifecycle')).toEqual([
      'folder copy/item copy.md',
      'folder copy/item.md',
      'folder/item copy.md',
      'folder/item.md',
    ]);

    const renamed = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(server.baseUrl, '/api/rename-path', {
        kind: 'folder',
        fromPath: 'folder copy',
        toPath: 'archive',
      }),
    );
    expect(renamed.status).toBe(200);
    expect(await tagDocuments(server.baseUrl, 'lifecycle')).toEqual([
      'archive/item copy.md',
      'archive/item.md',
      'folder/item copy.md',
      'folder/item.md',
    ]);
    expect(await linkingSources(server.baseUrl, 'target')).toEqual([
      'archive/item copy.md',
      'archive/item.md',
      'folder/item copy.md',
      'folder/item.md',
    ]);

    const deleted = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(server.baseUrl, '/api/delete-path', {
        kind: 'folder',
        path: 'archive',
      }),
    );
    expect(deleted.status).toBe(200);
    expect(await tagDocuments(server.baseUrl, 'lifecycle')).toEqual([
      'folder/item copy.md',
      'folder/item.md',
    ]);
    expect(await linkingSources(server.baseUrl, 'target')).toEqual([
      'folder/item copy.md',
      'folder/item.md',
    ]);
  } finally {
    relationSignals.destroy();
    await server.cleanup();
  }
});

test('project skill moves refresh backlinks and tags at the relocated content doc name', async () => {
  const server = await createTestServer();
  const relationSignals = connectRelationSignals(server.port);

  try {
    await waitForSync(relationSignals.provider);
    await wait(300);

    const created = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(
        server.baseUrl,
        '/v1/brains/local/skills/lifecycle-skill',
        {
          frontmatter: {
            name: 'lifecycle-skill',
            description: 'Exercises derived relationship views.',
          },
          body: 'See [[skill-target]]. #skill-lifecycle\n',
        },
        'PUT',
      ),
    );
    expect(created.status).toBe(201);
    const createdDoc = String((created.body.skill as { path: string }).path);

    await pollUntil(async () => {
      const tags = await tagDocuments(server.baseUrl, 'skill-lifecycle');
      const backlinks = await linkingSources(server.baseUrl, 'skill-target');
      return tags.includes(createdDoc) && backlinks.includes(createdDoc);
    });

    const moved = await expectRelationSignalsAfter(relationSignals.signals, () =>
      postJson(server.baseUrl, '/v1/brains/local/skills/lifecycle-skill/move', {
        toName: 'relocated-skill',
      }),
    );
    expect(moved.status).toBe(200);

    const expected = createdDoc.replace('lifecycle-skill', 'relocated-skill');
    let lastTags: string[] = [];
    let lastBacklinks: string[] = [];
    try {
      await pollUntil(async () => {
        lastTags = await tagDocuments(server.baseUrl, 'skill-lifecycle');
        lastBacklinks = await linkingSources(server.baseUrl, 'skill-target');
        return (
          lastTags.includes(expected) &&
          !lastTags.includes(createdDoc) &&
          lastBacklinks.includes(expected)
        );
      }, 20_000);
    } catch (err) {
      throw new Error(
        `post-rename re-index never settled.
  created doc : ${createdDoc}
  expected    : ${expected}
  tags now    : ${JSON.stringify(lastTags)}
  backlinks   : ${JSON.stringify(lastBacklinks)}
  has expected=${lastTags.includes(expected)} still-has-old=${lastTags.includes(createdDoc)} backlink-ok=${lastBacklinks.includes(expected)}
${String(err)}`,
      );
    }
  } finally {
    relationSignals.destroy();
    await server.cleanup();
  }
});
