import type { JSONContent } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { sharedExtensions } from '../extensions/shared.ts';
import { MarkdownManager } from '../markdown/index.ts';
import { DEFAULT_COMPONENTS } from './default-components.generated.ts';
import PARITY from './default-components.parity.fixture.json' with { type: 'json' };
import { builtInComponents } from './default-components.ts';

function markDirty(node: JSONContent): JSONContent {
  return {
    ...node,
    ...(node.type === 'jsxComponent' ? { attrs: { ...node.attrs, sourceDirty: true } } : {}),
    ...(node.content ? { content: node.content.map(markDirty) } : {}),
  };
}

const VIMEO = { src: 'https://vimeo.com/76979871' };
const LOOM = { src: 'https://www.loom.com/share/abc123def456ghi789jk' };
const YOUTUBE = { src: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
const FILE = { src: './media/demo.mp4' };

const HIDE_RULES: {
  component: string;
  prop: string;
  hiddenFor: Record<string, unknown>[];
  shownFor: Record<string, unknown>[];
}[] = [
  {
    component: 'Callout',
    prop: 'defaultOpen',
    hiddenFor: [{}, { collapsible: false }, { collapsible: 'true' }],
    shownFor: [{ collapsible: true }],
  },
  {
    component: 'video',
    prop: 'controls',
    hiddenFor: [VIMEO, LOOM],
    shownFor: [{}, YOUTUBE, FILE, { src: 1 }],
  },
  { component: 'video', prop: 'poster', hiddenFor: [VIMEO, LOOM], shownFor: [{}, YOUTUBE, FILE] },
  { component: 'video', prop: 'loop', hiddenFor: [LOOM], shownFor: [{}, VIMEO, YOUTUBE, FILE] },
  {
    component: 'video',
    prop: 'playsinline',
    hiddenFor: [VIMEO, LOOM],
    shownFor: [{}, YOUTUBE, FILE],
  },
  {
    component: 'video',
    prop: 'preload',
    hiddenFor: [YOUTUBE, VIMEO, LOOM],
    shownFor: [{}, FILE, { src: 1 }],
  },
];

describe('default component hide rules at the registry seam', () => {
  test.each(HIDE_RULES)(
    '$component hides $prop for the same values',
    ({ component, prop, hiddenFor, shownFor }) => {
      const hideWhen = builtInComponents
        .find((meta) => meta.name === component)
        ?.props.find((candidate) => candidate.name === prop)?.hideWhen;
      expect(hideWhen, `${component}.${prop}`).toBeTypeOf('function');
      expect(hiddenFor.map((values) => hideWhen?.(values))).toEqual(hiddenFor.map(() => true));
      expect(shownFor.map((values) => hideWhen?.(values))).toEqual(shownFor.map(() => false));
    },
  );

  test('no other default component prop has a hide rule', () => {
    const ruled = builtInComponents
      .filter((meta) => meta.surface === 'canonical')
      .flatMap((meta) =>
        meta.props.filter((prop) => prop.hideWhen).map((prop) => `${meta.name}.${prop.name}`),
      );
    expect(ruled).toEqual(HIDE_RULES.map(({ component, prop }) => `${component}.${prop}`));
  });
});

describe('default components at the registry seam', () => {
  test('keep the markdown mappings and the bytes of every authoring form', () => {
    const markdown = new MarkdownManager({ extensions: sharedExtensions });
    const roundTrips = PARITY.roundTrips.map(({ source }) => {
      const parsed = markdown.parse(source);
      return {
        source,
        components: (parsed.content ?? [])
          .filter((node) => node.type === 'jsxComponent')
          .map(({ attrs }) => ({ componentName: attrs?.componentName, props: attrs?.props })),
        clean: markdown.serialize(parsed),
        dirty: markdown.serialize(markDirty(parsed)),
      };
    });
    expect(roundTrips).toEqual(PARITY.roundTrips);
  });

  test('are the generated components in order, each with a description, an example and a description for every prop', () => {
    const canonical = builtInComponents.filter((meta) => meta.surface === 'canonical');
    expect(canonical.map((meta) => meta.name)).toEqual(DEFAULT_COMPONENTS.map(({ name }) => name));
    for (const meta of canonical) {
      expect(meta.description, meta.name).toBeTruthy();
      expect(meta.example, meta.name).toBeTruthy();
      expect(
        meta.props.filter((prop) => !prop.description).map((prop) => prop.name),
        meta.name,
      ).toEqual([]);
    }
  });
});
