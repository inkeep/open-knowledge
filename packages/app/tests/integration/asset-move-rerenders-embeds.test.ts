import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as Y from 'yjs';
import { initTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  agentWriteMdRequest,
  createInspectableServer,
  getServerState,
  mdManager,
  pollUntil,
  schema,
} from './test-harness';

interface PmJsonNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: PmJsonNode[];
}

function collectNodes(json: PmJsonNode, type: string, out: PmJsonNode[] = []): PmJsonNode[] {
  if (json.type === type) out.push(json);
  for (const child of json.content ?? []) collectNodes(child, type, out);
  return out;
}

function writeRel(root: string, rel: string, body: string | Uint8Array): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function expectServed(port: number, path: string, bytes: Buffer | undefined): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/${path}`);
  if (bytes === undefined) {
    expect(response.status).toBe(404);
    return;
  }
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
}
async function pollOnWallClock(
  condition: () => boolean,
  waitingFor: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${waitingFor}`);
    }
    await wait(50);
  }
}

const DOC_BODY = '# Heading\n\n![[photo.png]]\n';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('asset-move embed re-resolution — head-watcher-independent fallback', () => {
  test('moving photo.png → assets/photo.png updates PM image src without git', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-move-')));
    cleanups.push(() => {
      try {
        rmSync(contentDir, { recursive: true, force: true });
      } catch {}
    });

    writeRel(contentDir, 'test-doc.md', DOC_BODY);
    writeRel(contentDir, 'photo.png', PNG_BYTES);
    writeRel(contentDir, 'assets/cover.md', '# Cover\n');
    initTestGitRepository(contentDir);

    const server = await createInspectableServer({
      contentDir,
      keepContentDir: false,
    });
    cleanups.push(() => server.shutdown());

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());

    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

    const preState = getServerState(server, 'test-doc.md');
    if (!preState) throw new Error('server has no test-doc loaded pre-move');
    const preJson = yXmlFragmentToProseMirrorRootNode(
      preState.fragment,
      schema,
    ).toJSON() as PmJsonNode;
    const preEmbeds = collectNodes(preJson, 'jsxComponent').filter(
      (n) => n.attrs?.componentName === 'WikiEmbedImage',
    );
    expect(preEmbeds.length).toBe(1);
    const prePropsRecord = preEmbeds[0]?.attrs?.props as Record<string, unknown> | undefined;
    expect(prePropsRecord?.src).toBe('/photo.png');
    await expectServed(server.port, 'photo.png', PNG_BYTES);

    await wait(300);

    rmSync(join(contentDir, 'photo.png'));
    writeRel(contentDir, 'assets/photo.png', PNG_BYTES);

    await pollUntil(
      () => {
        const state = getServerState(server, 'test-doc.md');
        if (!state) return false;
        const json = yXmlFragmentToProseMirrorRootNode(
          state.fragment,
          schema,
        ).toJSON() as PmJsonNode;
        const embeds = collectNodes(json, 'jsxComponent').filter(
          (n) => n.attrs?.componentName === 'WikiEmbedImage',
        );
        if (embeds.length !== 1) return false;
        const props = embeds[0]?.attrs?.props as Record<string, unknown> | undefined;
        return props?.src === '/assets/photo.png';
      },
      10_000,
      100,
    );

    const postState = getServerState(server, 'test-doc.md');
    if (!postState) throw new Error('server has no test-doc loaded post-move');
    const postJson = yXmlFragmentToProseMirrorRootNode(
      postState.fragment,
      schema,
    ).toJSON() as PmJsonNode;
    const postEmbeds = collectNodes(postJson, 'jsxComponent').filter(
      (n) => n.attrs?.componentName === 'WikiEmbedImage',
    );
    expect(postEmbeds.length).toBe(1);
    const postPropsRecord = postEmbeds[0]?.attrs?.props as Record<string, unknown> | undefined;
    expect(postPropsRecord?.src).toBe('/assets/photo.png');
    expect(postPropsRecord?.target).toBe('photo.png');
    await expectServed(server.port, 'assets/photo.png', PNG_BYTES);
    await expectServed(server.port, 'photo.png', undefined);

    const postSource = postState.fragment.doc?.getText('source').toString() ?? '';
    expect((postSource.match(/!\[\[photo\.png\]\]/g) ?? []).length).toBe(1);
  }, 30_000);

  test('deleting photo.png without replacement re-renders embed with null src', async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-delete-')));
    cleanups.push(() => {
      try {
        rmSync(contentDir, { recursive: true, force: true });
      } catch {}
    });

    writeRel(contentDir, 'test-doc.md', DOC_BODY);
    writeRel(contentDir, 'photo.png', PNG_BYTES);
    initTestGitRepository(contentDir);

    const server = await createInspectableServer({
      contentDir,
      keepContentDir: false,
    });
    cleanups.push(() => server.shutdown());

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());

    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

    const preState = getServerState(server, 'test-doc.md');
    if (!preState) throw new Error('server has no test-doc loaded pre-delete');
    const preJson = yXmlFragmentToProseMirrorRootNode(
      preState.fragment,
      schema,
    ).toJSON() as PmJsonNode;
    const preEmbeds = collectNodes(preJson, 'jsxComponent').filter(
      (n) => n.attrs?.componentName === 'WikiEmbedImage',
    );
    expect(preEmbeds.length).toBe(1);
    expect((preEmbeds[0]?.attrs?.props as Record<string, unknown> | undefined)?.src).toBe(
      '/photo.png',
    );
    await expectServed(server.port, 'photo.png', PNG_BYTES);

    await wait(300);

    rmSync(join(contentDir, 'photo.png'));

    await pollUntil(
      () => {
        const state = getServerState(server, 'test-doc.md');
        if (!state) return false;
        const json = yXmlFragmentToProseMirrorRootNode(
          state.fragment,
          schema,
        ).toJSON() as PmJsonNode;
        const embeds = collectNodes(json, 'jsxComponent').filter(
          (n) => n.attrs?.componentName === 'WikiEmbedImage',
        );
        if (embeds.length !== 1) return false;
        const src = (embeds[0]?.attrs?.props as Record<string, unknown> | undefined)?.src;
        return src !== '/photo.png';
      },
      10_000,
      100,
    );

    const postState = getServerState(server, 'test-doc.md');
    if (!postState) throw new Error('server has no test-doc loaded post-delete');
    const postJson = yXmlFragmentToProseMirrorRootNode(
      postState.fragment,
      schema,
    ).toJSON() as PmJsonNode;
    const postEmbeds = collectNodes(postJson, 'jsxComponent').filter(
      (n) => n.attrs?.componentName === 'WikiEmbedImage',
    );
    expect(postEmbeds.length).toBe(1);
    const postPropsRecord = postEmbeds[0]?.attrs?.props as Record<string, unknown> | undefined;
    expect(postPropsRecord?.src).not.toBe('/photo.png');
    await expectServed(server.port, 'photo.png', undefined);
    expect(postPropsRecord?.target).toBe('photo.png');

    const postSource = postState.fragment.doc?.getText('source').toString() ?? '';
    expect((postSource.match(/!\[\[photo\.png\]\]/g) ?? []).length).toBe(1);
  }, 30_000);

  test('a WYSIWYG edit the bridge deferred survives an asset move and delete', async () => {
    const STALE = 'Step one bod';
    const PENDING = 'Step one body.';
    const fresh = new MarkdownManager({
      extensions: sharedExtensions,
      deriveStructuralFreshness: true,
    });
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-deferred-')));
    cleanups.push(() => {
      try {
        rmSync(contentDir, { recursive: true, force: true });
      } catch {}
    });
    writeRel(contentDir, 'photo.png', PNG_BYTES);
    const server = await createInspectableServer({ contentDir, keepContentDir: false });
    cleanups.push(() => server.shutdown());
    for (const [documentPath, markdown] of [
      [
        'test-doc.md',
        `## Guide\n\nIntro paragraph.\n\n<Steps>\n\n<Step>\n\n${STALE}\n\n</Step>\n\n</Steps>\n\n![[photo.png]]\n`,
      ],
      ['control-doc.md', '# Control\n\n![[photo.png]]\n'],
    ] as const) {
      const written = await agentWriteMdRequest(server.port, {
        markdown,
        position: 'replace',
        documentPath,
      });
      expect(written.status).toBe(200);
    }

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());
    pool.open('control-doc.md');
    pool.open('test-doc.md');
    pool.setActive('test-doc.md');
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 10_000, 50);

    const state = getServerState(server, 'test-doc.md');
    if (!state) throw new Error('server has no test-doc loaded');
    const doc = state.fragment.doc as Y.Doc;
    const serverFragment = () =>
      fresh.serialize(yXmlFragmentToProseMirrorRootNode(state.fragment, schema).toJSON());
    const clientFragment = () => {
      const entry = pool.getActive();
      if (!entry) throw new Error('pool has no active entry');
      return fresh.serialize(
        yXmlFragmentToProseMirrorRootNode(
          entry.provider.document.getXmlFragment('default'),
          schema,
        ).toJSON(),
      );
    };
    const embedSrcIn = (fragment: Y.XmlFragment | undefined) => {
      if (!fragment) return undefined;
      const json = yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON() as PmJsonNode;
      const [embed] = collectNodes(json, 'jsxComponent').filter(
        (node) =>
          (node.attrs?.props as Record<string, unknown> | undefined)?.target === 'photo.png',
      );
      return (embed?.attrs?.props as Record<string, unknown> | undefined)?.src;
    };
    const controlSrc = () => embedSrcIn(getServerState(server, 'control-doc.md')?.fragment);
    const clientDoc = () => {
      const entry = pool.getActive();
      if (!entry) throw new Error('pool has no active entry');
      return entry.provider.document;
    };
    const serverSrc = () => embedSrcIn(state.fragment);
    const clientSrc = () => embedSrcIn(clientDoc().getXmlFragment('default'));
    expect(controlSrc()).toBe('/photo.png');
    expect(serverSrc()).toBe('/photo.png');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10_000);
    doc.transact(() => {
      state.ytext.insert(state.ytext.length, '\nTrailing.\n');
    }, 'external-peer');
    const echo = mdManager.parse(state.ytext.toString()) as JSONContent;
    const retype = (node: JSONContent): boolean => {
      if (node.text === STALE) {
        node.text = PENDING;
        return true;
      }
      return (node.content ?? []).some(retype);
    };
    expect(retype(echo)).toBe(true);
    const keepResolvedSrc = (node: JSONContent): void => {
      const props = node.attrs?.props as Record<string, unknown> | undefined;
      if (node.type === 'jsxComponent' && props?.target === 'photo.png') props.src = '/photo.png';
      for (const child of node.content ?? []) keepResolvedSrc(child);
    };
    keepResolvedSrc(echo);
    doc.transact(() => {
      updateYFragment(doc, state.fragment, schema.nodeFromJSON(echo), {
        mapping: new Map(),
        isOMark: new Map(),
      });
    }, 'wysiwyg-echo');
    doc.transact(() => {
      state.ytext.insert(state.ytext.length, '\nAnother source line.\n');
    }, 'external-peer');
    expect(serverFragment()).toContain(PENDING);
    expect(state.ytext.toString()).not.toContain(PENDING);
    expect(serverSrc()).toBe('/photo.png');
    await pollOnWallClock(() => clientFragment().includes(PENDING), 'the client to hold the edit');

    rmSync(join(contentDir, 'photo.png'));
    writeRel(contentDir, 'assets/photo.png', PNG_BYTES);
    await pollOnWallClock(() => controlSrc() === '/assets/photo.png', 'the move to re-render');
    await wait(300);
    expect(serverFragment()).toContain(PENDING);
    expect(clientFragment()).toContain(PENDING);

    rmSync(join(contentDir, 'assets/photo.png'));
    await pollOnWallClock(() => controlSrc() === 'photo.png', 'the delete to re-render');
    await wait(300);
    expect(serverFragment()).toContain(PENDING);
    expect(clientFragment()).toContain(PENDING);
    expect(serverSrc()).toBe('/photo.png');
    expect(state.ytext.toString()).toContain('Another source line.');

    const typeOnClient = (from: string, to: string): void => {
      const json = yXmlFragmentToProseMirrorRootNode(
        clientDoc().getXmlFragment('default'),
        schema,
      ).toJSON() as JSONContent;
      const retypeOnce = (node: JSONContent): boolean => {
        if (node.text === from) {
          node.text = to;
          return true;
        }
        return (node.content ?? []).some(retypeOnce);
      };
      expect(retypeOnce(json)).toBe(true);
      clientDoc().transact(() => {
        updateYFragment(
          clientDoc(),
          clientDoc().getXmlFragment('default'),
          schema.nodeFromJSON(json),
          {
            mapping: new Map(),
            isOMark: new Map(),
          },
        );
      });
    };
    vi.setSystemTime(Date.now() + 5_000);
    typeOnClient('Intro paragraph.', 'Intro paragraph, typed.');
    await pollOnWallClock(
      () => state.ytext.toString().includes('Intro paragraph, typed.'),
      'the first client keystroke to reach the source',
    );
    expect(state.ytext.toString()).not.toContain(PENDING);
    expect(serverSrc()).toBe('/photo.png');

    vi.setSystemTime(Date.now() + 5_000);
    typeOnClient('Intro paragraph, typed.', 'Intro paragraph, typed again.');
    await pollOnWallClock(
      () => state.ytext.toString().includes(PENDING),
      'the next client keystroke to settle the deferred edit into the source',
    );
    await pollOnWallClock(
      () => serverSrc() === 'photo.png' && clientSrc() === 'photo.png',
      'the settled page to resolve against the catalog without the image',
    );
    expect(state.ytext.toString()).toContain('Another source line.');
    expect(state.ytext.toString()).toContain('Intro paragraph, typed again.');
    expect(serverFragment()).toContain(PENDING);
    expect(clientFragment()).toContain(PENDING);

    writeRel(contentDir, 'media/photo.png', PNG_BYTES);
    await pollOnWallClock(
      () => serverSrc() === '/media/photo.png' && clientSrc() === '/media/photo.png',
      'the settled page to follow the re-added image',
    );
    await expectServed(server.port, 'media/photo.png', PNG_BYTES);
    expect(state.ytext.toString()).toContain(PENDING);
    expect(serverFragment()).toContain(PENDING);
    expect(clientFragment()).toContain(PENDING);
  }, 30_000);
});
