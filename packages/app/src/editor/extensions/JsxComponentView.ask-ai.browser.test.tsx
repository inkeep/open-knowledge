import { sharedExtensions } from '@inkeep/openknowledge-core';
import { fireEvent, screen } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import type { NodeViewProps } from '@tiptap/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';

import { subscribeStartComment } from '@/comments/thread-bus';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponentView } from './JsxComponentView.tsx';

afterEach(() => vi.restoreAllMocks());

interface Overrides {
  setNodeSelectionThrows?: 'type-error';
  contentSize?: number;
  freshlyInserted?: boolean;
  noPos?: boolean;
}

function makeProps({
  setNodeSelectionThrows,
  contentSize = 0,
  noPos = false,
  freshlyInserted = false,
}: Overrides = {}) {
  const schema = getSchema(sharedExtensions);
  const node = schema.nodes.jsxComponent.create(
    {
      componentName: 'MermaidFence',
      kind: 'element',
      attributes: [{ type: 'mdxJsxAttribute', name: 'chart', value: 'graph TD;' }],
      props: freshlyInserted ? { chart: '' } : { chart: 'graph TD;' },
      sourceRaw: freshlyInserted ? '' : '```mermaid\ngraph TD;\n```',
      sourceDirty: freshlyInserted,
    },
    contentSize > 0 ? schema.nodes.paragraph.create(null, schema.text('body')) : [],
  );
  const doc = schema.node('doc', null, [
    schema.nodes.paragraph.create(null, schema.text('abc')),
    node,
  ]);
  const select = vi.fn((_position: number) => {
    if (setNodeSelectionThrows === 'type-error') {
      throw new TypeError("Cannot read properties of null (reading 'nodeSize')");
    }
    return true;
  });
  const props = {
    editor: {
      isEditable: true,
      isDestroyed: false,
      commands: { setNodeSelection: select },
      state: { doc, selection: { from: 0, to: 0 } },
      on: () => {},
      off: () => {},
    },
    node,
    getPos: noPos ? undefined : () => 5,
    selected: true,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: {} },
    view: {},
  } as unknown as NodeViewProps;
  return { props, select };
}

function mount(overrides?: Overrides) {
  const { props, select } = makeProps(overrides);
  renderWithI18n(<JsxComponentView {...props} />);
  return { button: screen.queryByTestId('jsx-component-ask-ai-btn'), editor: props.editor, select };
}

describe('the chrome bar Ask AI button', () => {
  test('selects the block and opens the composer', async () => {
    const { editor, select } = mount();
    const start = vi.fn();
    onTestFinished(subscribeStartComment(editor, start));

    fireEvent.click(screen.getByTestId('jsx-component-ask-ai-btn'));
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));

    expect(select.mock.calls).toEqual([[5]]);
    expect(start).toHaveBeenCalledOnce();
  });

  test('is absent on a component that HAS children', () => {
    expect(mount({ contentSize: 4 }).button).toBeNull();
  });

  test('is absent without a resolvable position', () => {
    expect(mount({ noPos: true }).button).toBeNull();
  });

  test('is absent while there is nothing yet to quote', () => {
    expect(mount({ freshlyInserted: true }).button).toBeNull();
  });

  test('is absent inside a host agent, where the comment queue is unreachable', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Codex/1.0');
    expect(mount().button).toBeNull();
  });

  test('a stale position is logged, not thrown, and opens no composer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { editor, select } = mount({ setNodeSelectionThrows: 'type-error' });
    const start = vi.fn();
    onTestFinished(subscribeStartComment(editor, start));

    expect(() => fireEvent.click(screen.getByTestId('jsx-component-ask-ai-btn'))).not.toThrow();
    await new Promise<number>((resolve) => requestAnimationFrame(resolve));

    expect(select.mock.calls).toEqual([[5]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('jsx-component-chrome-ask-ai-failed');
    expect(start).not.toHaveBeenCalled();
  });
});
