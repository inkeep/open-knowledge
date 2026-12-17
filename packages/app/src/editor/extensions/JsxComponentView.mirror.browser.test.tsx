import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { cleanup, screen } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';

import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponentView } from './JsxComponentView';

vi.mock(import('@/components/PageListContext'), async (importOriginal) => {
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const listed = pageListDouble({
    pages: createTargetNamespace('document', ['pricing.md', '42.md']),
  });
  return {
    ...(await importOriginal()),
    useOptionalPageList: () => listed,
  };
});

afterEach(() => {
  cleanup();
});

function mirrorNodeProps(authored: Record<string, string | number>): NodeViewProps {
  return {
    editor: {
      isEditable: true,
      isDestroyed: false,
      commands: { setNodeSelection: () => {} },
      state: { doc: { resolve: () => ({ depth: 0 }) }, selection: { from: 0, to: 0 } },
      on: () => {},
      off: () => {},
    },
    node: {
      type: { name: 'jsxComponent' },
      attrs: {
        componentName: 'Mirror',
        kind: 'element',
        attributes: Object.entries(authored).map(([name, value]) => ({
          type: 'mdxJsxAttribute',
          name,
          value:
            typeof value === 'number'
              ? { type: 'mdxJsxAttributeValueExpression', value: String(value) }
              : value,
        })),
        props: { ...authored },
        sourceRaw: '',
        sourceDirty: false,
      },
      content: { size: 0 },
      nodeSize: 1,
    },
    getPos: () => 5,
    selected: false,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: {} },
    view: {},
  } as unknown as NodeViewProps;
}

function mountMirror(authored: Record<string, string | number>) {
  return renderWithI18n(
    <CollaborationSessionContext value={null}>
      <JsxComponentView {...mirrorNodeProps(authored)} />
    </CollaborationSessionContext>,
  );
}

describe('a Mirror block in the editor', () => {
  test.each([
    ['name', { src: 'pricing', name: 'plans' }],
    ['the older anchor spelling', { src: 'pricing', anchor: 'plans' }],
  ])('written with %s, points at its source block', (_spelling, authored) => {
    const { container } = mountMirror(authored);

    expect(
      screen.getByRole('link', { name: 'Open source doc: pricing' }).getAttribute('href'),
    ).toBe('#/pricing.md#source:plans');
    expect(container.textContent).toContain('pricing#plans');
    const wrapper = container.querySelector('[data-jsx-component]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.hasAttribute('data-needs-config')).toBe(false);
  });

  test('written with a numeric name, links to the source with that name as text', () => {
    mountMirror({ src: 'pricing', name: 7 });

    expect(
      screen.getByRole('link', { name: 'Open source doc: pricing' }).getAttribute('href'),
    ).toBe('#/pricing.md#source:7');
  });

  test('written with a numeric src, links to the document with that src as text', () => {
    mountMirror({ src: 42, name: 'plans' });

    expect(screen.getByRole('link', { name: 'Open source doc: 42' }).getAttribute('href')).toBe(
      '#/42.md#source:plans',
    );
  });

  test('without a name, asks to be set up', () => {
    const { container } = mountMirror({ src: 'pricing' });

    expect(container.querySelector('[data-jsx-component]')?.getAttribute('data-needs-config')).toBe(
      'true',
    );
  });
});

expectPageListDoublesToConform('useOptionalPageList');
