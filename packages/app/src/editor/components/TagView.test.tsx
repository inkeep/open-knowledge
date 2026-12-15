import type { NodeViewProps } from '@tiptap/core';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { TagView } from './TagView.tsx';

function makeProps(value: string): NodeViewProps {
  const node = {
    attrs: { value },
    type: { name: 'tag' },
  } as unknown as NodeViewProps['node'];
  return {
    node,
    selected: false,
    getPos: () => 0,
    editor: {} as NodeViewProps['editor'],
    decorations: [],
    extension: {} as NodeViewProps['extension'],
    HTMLAttributes: {},
    innerDecorations: [],
    updateAttributes: () => {},
    deleteNode: () => {},
    view: {} as NodeViewProps['view'],
  } as unknown as NodeViewProps;
}

describe('TagView — filled chip', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    __resetServerCapabilitiesStoreForTests();
  });

  test('a server without a link graph renders tag text without an unavailable tag-browser link', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    const html = renderToStaticMarkup(<TagView {...makeProps('typescript')} />);
    expect(html).toContain('data-tag="typescript"');
    expect(html).toContain('#typescript</span>');
    expect(html).not.toContain('href=');
  });

  test('a store-backed host that serves the link graph links the tag to its browser', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ linkGraph: true });
    const html = renderToStaticMarkup(<TagView {...makeProps('typescript')} />);
    expect(html).toContain('href="#tag/typescript"');
  });

  test('renders `<a class="tag" data-tag="…" href="#tag/…">#value</a>`', () => {
    const html = renderToString(<TagView {...makeProps('typescript')} />);
    expect(html).toContain('class="tag"');
    expect(html).toContain('data-tag="typescript"');
    expect(html).toContain('href="#tag/typescript"');
    expect(html).toContain('typescript</a>');
  });

  test('hierarchy value preserves the slash in data-tag and href', () => {
    const html = renderToString(<TagView {...makeProps('proj/team/2026')} />);
    expect(html).toContain('data-tag="proj/team/2026"');
    expect(html).toContain('href="#tag/proj/team/2026"');
    expect(html).toContain('proj/team/2026</a>');
  });

  test('filled chip does NOT render an input element', () => {
    const html = renderToString(<TagView {...makeProps('typescript')} />);
    expect(html).not.toContain('<input');
  });
});

describe('TagView — empty placeholder', () => {
  test('empty value renders the placeholder pill with `tag-placeholder` class', () => {
    const html = renderToString(<TagView {...makeProps('')} />);
    expect(html).toContain('tag-placeholder');
  });

  test('placeholder embeds an `<input>` (inline-edit, no separate popover)', () => {
    const html = renderToString(<TagView {...makeProps('')} />);
    expect(html).toContain('<input');
    expect(html).toContain('aria-label="Tag value"');
  });

  test('placeholder does NOT carry `data-tag` (so `tag-click-plugin` skips it)', () => {
    const html = renderToString(<TagView {...makeProps('')} />);
    expect(html).not.toContain('data-tag=');
  });
});

describe('TagView — wrapper invariant', () => {
  test('NodeViewWrapper renders as a span (inline-flow safe)', () => {
    const html = renderToString(<TagView {...makeProps('foo')} />);
    expect(html.startsWith('<span')).toBe(true);
  });
});
