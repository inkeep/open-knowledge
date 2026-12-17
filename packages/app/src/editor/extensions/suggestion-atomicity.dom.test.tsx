/**
 * One-transaction pin for every non-slash `@tiptap/suggestion` surface (precedent #one-transaction-menu-insert): tag,
 * wiki-link and the Ask-AI `@`-mention each land trigger delete and insert as one transaction.
 */

import { cleanup } from '@testing-library/react';
import type { Extensions } from '@tiptap/core';
import { Editor } from '@tiptap/core';
import type { PluginKey } from '@tiptap/pm/state';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  composerMentionExtensions,
  composerMentionSuggestionKey,
} from '../composer-mention/composer-mention';
import { sharedExtensions } from './shared';
import { tagSuggestionKey } from './tag-suggestion';
import { wikiLinkSuggestionKey } from './wiki-link-suggestion';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

function fetchResponse(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function stubCorpusFetch(): void {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'alpha',
        title: 'Alpha',
        docExt: '.md',
        size: 1,
        modified: '2026-01-01T00:00:00.000Z',
      },
    ]),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) === 'tags') {
        return fetchResponse(200, { items: [{ name: 'alpha', count: 3, isLeaf: true }] });
      }
      return fetchResponse(404, {});
    }),
  );
}

function mountEditor(extensions: Extensions): { editor: Editor; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions,
    editable: true,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  return { editor, container };
}

function teardown(editor: Editor, container: HTMLDivElement): void {
  editor.destroy();
  container.remove();
  for (const node of Array.from(document.body.children)) {
    if (node !== container) node.remove();
  }
}

function pressEnterOnSuggestion(editor: Editor, pluginKey: PluginKey): boolean {
  const plugin = pluginKey.get(editor.state);
  const handleKeyDown = plugin?.props.handleKeyDown;
  if (!plugin || !handleKeyDown) return false;
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
  return handleKeyDown.call(plugin, editor.view, event) === true;
}

async function pressEnterOnceItemsLoad(editor: Editor, pluginKey: PluginKey): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    if (pressEnterOnSuggestion(editor, pluginKey)) return true;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return false;
}

interface SurfaceCase {
  name: string;
  extensions: () => Extensions;
  pluginKey: PluginKey;
  trigger: string;
  insertedNodeType: string;
}

const SURFACES: SurfaceCase[] = [
  {
    name: 'tag suggestion (#)',
    extensions: () => sharedExtensions,
    pluginKey: tagSuggestionKey,
    trigger: '#alp',
    insertedNodeType: 'tag',
  },
  {
    name: 'wiki-link suggestion ([[)',
    extensions: () => sharedExtensions,
    pluginKey: wikiLinkSuggestionKey,
    trigger: '[[alp',
    insertedNodeType: 'wikiLink',
  },
  {
    name: 'composer mention (@)',
    extensions: () => composerMentionExtensions(),
    pluginKey: composerMentionSuggestionKey,
    trigger: '@alp',
    insertedNodeType: 'composerMention',
  },
];

function countNodesOfType(editor: Editor, typeName: string): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === typeName) count += 1;
  });
  return count;
}

describe('Suggestion-surface insertion is a single transaction', () => {
  afterEach(() => {
    cleanup();
    __resetServerCapabilitiesStoreForTests();
    vi.unstubAllGlobals();
  });

  test('without a link graph a tag is created without querying the unavailable tag index', async () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    const fetch = vi.fn(async () => fetchResponse(501, { error: 'feature_disabled' }));
    vi.stubGlobal('fetch', fetch);
    const { editor, container } = mountEditor(sharedExtensions);
    try {
      editor.commands.focus('end');
      editor.commands.insertContent('#pilot');
      expect(await pressEnterOnceItemsLoad(editor, tagSuggestionKey)).toBe(true);
      expect(countNodesOfType(editor, 'tag')).toBe(1);
      expect(editor.state.doc.firstChild?.firstChild?.attrs.value).toBe('pilot');
      expect(fetch.mock.calls).toEqual([]);
      expect(document.body.textContent).not.toContain('Failed to load tags');
    } finally {
      teardown(editor, container);
    }
  });

  for (const surface of SURFACES) {
    test(`${surface.name}: selecting an item dispatches exactly one doc-changing transaction`, async () => {
      stubCorpusFetch();
      const { editor, container } = mountEditor(surface.extensions());
      try {
        editor.commands.focus('end');
        editor.commands.insertContent(surface.trigger);

        let docChangingCount = 0;
        editor.on('transaction', ({ transaction }) => {
          if (transaction.docChanged) docChangingCount += 1;
        });

        expect(await pressEnterOnceItemsLoad(editor, surface.pluginKey)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(countNodesOfType(editor, surface.insertedNodeType)).toBe(1);
        expect(editor.state.doc.textContent).not.toContain(surface.trigger);

        expect(docChangingCount).toBe(1);
      } finally {
        teardown(editor, container);
      }
    });
  }
});
