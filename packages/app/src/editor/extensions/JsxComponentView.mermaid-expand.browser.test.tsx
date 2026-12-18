import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/react';
import { describe, expect, test, vi } from 'vitest';

import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponentView } from './JsxComponentView.tsx';

const board = vi.hoisted(() => {
  const status = {
    kind: 'ready',
    text: JSON.stringify({
      elements: [{ id: 'fixture-box', type: 'rectangle', x: 0, y: 0, width: 100, height: 64 }],
    }),
  } as const;
  return { status, statusPath: 'demo/board.excalidraw', awareness: null };
});

vi.mock(import('../components/live-doc-pool.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveDoc: () => board,
}));

await import('@excalidraw/excalidraw');

interface Overrides {
  componentName?: string;
  chart?: string;
}

function makeProps({ componentName = 'MermaidFence', chart = 'graph TD;' }: Overrides = {}) {
  const propName =
    componentName === 'MermaidFence' ? 'chart' : componentName === 'Excalidraw' ? 'src' : 'formula';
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
        componentName,
        kind: 'element',
        attributes: [{ type: 'mdxJsxAttribute', name: propName, value: chart }],
        props: { [propName]: chart },
        sourceRaw: '',
        sourceDirty: false,
      },
      content: { size: 0 },
      nodeSize: 2,
    },
    getPos: () => 5,
    selected: true,
    updateAttributes: () => {},
    deleteNode: () => {},
    decorations: [],
    extension: { options: {} },
    view: {},
  } as unknown as NodeViewProps;
}

function mount(props: NodeViewProps) {
  return renderWithI18n(<JsxComponentView {...props} />);
}

const expandBtn = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="jsx-component-expand-btn"]');

describe('the chrome bar Expand button', () => {
  test('opens the lightbox over the block chart', async () => {
    mount(makeProps({ chart: 'graph TD; A-->B;' }));
    fireEvent.click(screen.getByTestId('jsx-component-expand-btn'));

    expect(await screen.findByRole('dialog', { name: 'Mermaid diagram' })).not.toBeNull();
  });

  test('is absent while the chart is empty or whitespace', () => {
    mount(makeProps({ chart: '   ' }));
    expect(expandBtn()).toBeNull();
  });

  test('is absent on a non-Mermaid source-bearing component', () => {
    mount(makeProps({ componentName: 'MathFence', chart: 'x^2' }));
    expect(expandBtn()).toBeNull();
  });

  test('an emptied chart closes the lightbox and it stays closed when the chart returns', async () => {
    const { rerender } = mount(makeProps({ chart: 'graph TD; A-->B;' }));
    fireEvent.click(screen.getByTestId('jsx-component-expand-btn'));
    await screen.findByRole('dialog', { name: 'Mermaid diagram' });

    rerender(<JsxComponentView {...makeProps({ chart: '' })} />);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    rerender(<JsxComponentView {...makeProps({ chart: 'graph TD; A-->B;' })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

const boardExpandBtn = () =>
  document.querySelector<HTMLButtonElement>('[data-testid="jsx-component-expand-board-btn"]');

describe('the chrome bar Expand button for Excalidraw blocks', () => {
  test('opens the embed lightbox for a referenced board', async () => {
    mount(makeProps({ componentName: 'Excalidraw', chart: 'demo/board.excalidraw' }));
    const expand = screen.getByRole('button', { name: 'Expand board' });
    const snapshot = await screen.findByTestId('excalidraw-embed-snapshot');
    const card = snapshot.closest('.excalidraw-embed');
    expect(card).not.toBeNull();
    expect(card).not.toContainElement(expand);
    expect(within(card as HTMLElement).queryByRole('button', { name: /expand/i })).toBeNull();
    const image = within(snapshot).getByRole<HTMLImageElement>('img');
    await waitFor(() => expect(image.naturalWidth).toBeGreaterThan(0));

    fireEvent.click(expand);

    expect(await screen.findByRole('dialog', { name: 'Excalidraw board' })).toBeVisible();
  });

  test('is absent while the board reference is empty', () => {
    mount(makeProps({ componentName: 'Excalidraw', chart: '   ' }));
    expect(boardExpandBtn()).toBeNull();
  });
});
