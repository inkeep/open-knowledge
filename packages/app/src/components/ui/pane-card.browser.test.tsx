import { cleanup, render, screen } from '@testing-library/react';
import { Component, type ReactNode, Suspense, useEffect } from 'react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { PANE_CARD_DIVIDER_PX, PANE_CARD_GAP_PX, PANE_CARD_INSET_PX, PaneCard } from './pane-card';

withAppStylesheet();
afterEach(cleanup);

function card(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-slot="pane-card"]');
  if (!el) throw new Error('no pane card rendered');
  return el;
}

function renderOnCanvas(element: ReactNode) {
  return render(<div className="flex bg-background">{element}</div>);
}

function expectPaneFill(node: HTMLElement): void {
  const style = getComputedStyle(node);
  expect(style.display).toBe('flex');
  expect(style.flexDirection).toBe('column');
  expect(style.flexGrow).toBe('1');
  expect(style.minWidth).toBe('0px');
  expect(style.minHeight).toBe('0px');
  expect(style.overflowY).toBe('clip');
}

describe('PaneCard', () => {
  test('the card variant is a plain div carrying today’s shape, clipping and background', () => {
    const { container } = renderOnCanvas(<PaneCard pane="editor">body</PaneCard>);
    const el = card(container);

    expect(el.tagName).toBe('DIV');
    expect(screen.queryByRole('region')).toBeNull();
    expect(el.getAttribute('data-pane')).toBe('editor');
    expect(el.getAttribute('data-variant')).toBe('card');
    expectPaneFill(el);
    const canvas = el.parentElement ?? expect.unreachable();
    const color = getComputedStyle(canvas).backgroundColor;
    expect(color).not.toBe('rgba(0, 0, 0, 0)');
    expect(getComputedStyle(el).backgroundColor).toBe(color);
    expect(Number.parseFloat(getComputedStyle(el).borderTopLeftRadius)).toBeGreaterThan(0);
    expect(getComputedStyle(el).boxShadow).not.toBe('none');

    document.documentElement.classList.add('dark');
    const overlay = getComputedStyle(el, '::after');
    expect(overlay.position).toBe('absolute');
    expect(overlay.pointerEvents).toBe('none');
    expect(overlay.boxShadow).not.toBe('none');
  });

  test('the flat variant keeps the fill and background but drops the rounding and shadow', () => {
    const { container } = renderOnCanvas(
      <PaneCard pane="terminal" variant="flat">
        body
      </PaneCard>,
    );
    const el = card(container);

    expect(el.getAttribute('data-variant')).toBe('flat');
    expectPaneFill(el);
    const canvas = el.parentElement ?? expect.unreachable();
    const color = getComputedStyle(canvas).backgroundColor;
    expect(color).not.toBe('rgba(0, 0, 0, 0)');
    expect(getComputedStyle(el).backgroundColor).toBe(color);
    expect(getComputedStyle(el).borderTopLeftRadius).toBe('0px');
    expect(getComputedStyle(el).boxShadow).toBe('none');
  });

  test.each(['editor', 'agents', 'terminal'] as const)('identifies the %s pane', (pane) => {
    const { container } = render(<PaneCard pane={pane}>body</PaneCard>);
    expect(card(container).getAttribute('data-pane')).toBe(pane);
  });

  test('the card is never a resizable row or panel, so panel-space selectors skip it', () => {
    const { container } = render(<PaneCard pane="agents">body</PaneCard>);
    const el = card(container);

    expect(el.hasAttribute('data-panel')).toBe(false);
    expect(el.hasAttribute('data-group')).toBe(false);
    expect(el.hasAttribute('data-separator')).toBe(false);
  });

  test('switching variants restyles the same element and never remounts its children', () => {
    let mounts = 0;
    function Child() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <div data-testid="child">child</div>;
    }
    const view = render(
      <PaneCard pane="editor" variant="card">
        <Child />
      </PaneCard>,
    );
    const cardBefore = card(view.container);
    const childBefore = screen.getByTestId('child');

    view.rerender(
      <PaneCard pane="editor" variant="flat">
        <Child />
      </PaneCard>,
    );

    expect(card(view.container)).toBe(cardBefore);
    expect(getComputedStyle(cardBefore).borderTopLeftRadius).toBe('0px');
    expect(screen.getByTestId('child')).toBe(childBefore);
    expect(card(view.container).getAttribute('data-variant')).toBe('flat');
    expect(mounts).toBe(1);
  });

  test('caller className and attributes compose onto the same element', () => {
    const { container } = render(
      <PaneCard pane="editor" className="mx-1" data-placement="bottom" aria-label="Editor">
        body
      </PaneCard>,
    );
    const el = card(container);

    expect(getComputedStyle(el).marginInlineStart).toBe('4px');
    expect(Number.parseFloat(getComputedStyle(el).borderTopLeftRadius)).toBeGreaterThan(0);
    expect(el.getAttribute('data-placement')).toBe('bottom');
    expect(el.getAttribute('aria-label')).toBe('Editor');
  });

  test('a suspending child reaches the boundary outside the card, so the card owns no Suspense', () => {
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    onTestFinished(() => resolve());
    function Suspending(): ReactNode {
      throw gate;
    }
    render(
      <Suspense fallback={<div data-testid="outer-fallback" />}>
        <PaneCard pane="editor">
          <Suspending />
        </PaneCard>
      </Suspense>,
    );

    expect(screen.getByTestId('outer-fallback')).toBeTruthy();
    expect(document.querySelector('[data-slot="pane-card"]')).toBeNull();
  });

  test('a throwing child reaches the boundary outside the card, so the card owns no error boundary', () => {
    class OuterBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      render() {
        return this.state.failed ? <div data-testid="outer-error" /> : this.props.children;
      }
    }
    function Throwing(): ReactNode {
      throw new Error('boom');
    }
    render(
      <OuterBoundary>
        <PaneCard pane="editor">
          <Throwing />
        </PaneCard>
      </OuterBoundary>,
      { onCaughtError: () => {} },
    );

    expect(screen.getByTestId('outer-error')).toBeTruthy();
    expect(document.querySelector('[data-slot="pane-card"]')).toBeNull();
  });
});

describe('pane card gap accounting', () => {
  test('the gap between two cards is 8px including a 1px divider', () => {
    expect(PANE_CARD_GAP_PX).toBe(8);
    expect(PANE_CARD_DIVIDER_PX).toBe(1);
    expect(PANE_CARD_INSET_PX).toBe(7);
    expect(PANE_CARD_INSET_PX + PANE_CARD_DIVIDER_PX).toBe(PANE_CARD_GAP_PX);
  });
});

test('revealing something below the fold of a pane leaves the pane itself where it was', () => {
  render(
    <PaneCard pane="editor" style={{ height: 200 }}>
      <div className="h-11 shrink-0">Tabs</div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div style={{ height: 600 }}>Body</div>
      </div>
      <div style={{ height: 400, flexShrink: 0 }}>
        <button type="button" style={{ marginTop: 360 }}>
          Thread card
        </button>
      </div>
    </PaneCard>,
  );
  const card = screen.getByText('Tabs').parentElement;
  if (!card) throw new Error('no pane card rendered');

  const thread = screen.getByRole('button', { name: 'Thread card' });
  expect(thread.getBoundingClientRect().top).toBeGreaterThan(card.getBoundingClientRect().bottom);
  expect(card.scrollHeight).toBeGreaterThan(card.clientHeight);
  thread.scrollIntoView({ block: 'center' });

  expect(card.scrollTop).toBe(0);
});
