import { act, render } from '@testing-library/react';
import { createRef } from 'react';
import {
  Group,
  type GroupImperativeHandle,
  Panel,
  type PanelImperativeHandle,
  Separator,
} from 'react-resizable-panels';
import { afterEach, assert, describe, expect, type TestContext, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from './ui/resizable';

withAppStylesheet();

const GROUP_SIZE = 900;
const RIGHT_DEFAULT_PCT = 40;

let mouseHeld = false;

async function releaseMouse() {
  if (!mouseHeld) return;
  await userEvent.pointer({ keys: '[/MouseLeft]' });
  mouseHeld = false;
}

afterEach(releaseMouse);

async function startDrag(separator: Locator, onTestFinished: TestContext['onTestFinished']) {
  await expect.element(separator).toBeVisible();
  const divider = separator.element();
  assert(divider instanceof HTMLElement, 'the separator is an HTML element');
  const presses: PointerEvent[] = [];
  const recordPress = (press: PointerEvent) => {
    presses.push(press);
  };
  divider.addEventListener('pointerdown', recordPress, { once: true });
  onTestFinished(() => divider.removeEventListener('pointerdown', recordPress));
  mouseHeld = true;
  await userEvent.pointer({ target: separator, keys: '[MouseLeft>]' });

  const [press] = presses;
  assert(press, 'the separator received the press');
  expect(press.isTrusted).toBe(true);
  expect(press.defaultPrevented).toBe(true);
  return press;
}

describe('react-resizable-panels collapse observable the showing-hold mock assumes', () => {
  test('production wrappers preserve the focused keyboard handle marker and direct panel shape', async () => {
    const groupRef = createRef<GroupImperativeHandle>();
    const { getByRole } = render(
      <div data-editor-area-panels="">
        <ResizablePanelGroup
          orientation="horizontal"
          groupRef={groupRef}
          style={{ width: GROUP_SIZE }}
        >
          <ResizablePanel id="editor-contract" defaultSize="60%">
            editor
          </ResizablePanel>
          <ResizableHandle data-agents-panel-resize-handle="" />
          <ResizablePanel id="agents-contract" defaultSize="40%">
            agents
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>,
    );

    const handle = getByRole('separator');
    const group = handle.parentElement;
    assert(group instanceof HTMLElement, 'the separator is a direct child of the panel group');
    expect(group.dataset.slot).toBe('resizable-panel-group');
    expect(handle).toHaveAttribute('data-agents-panel-resize-handle');
    await page.getByRole('separator').click();
    expect(document.activeElement).toBe(handle);
    expect(handle.dataset.slot).toBe('resizable-handle');

    const groupApi = groupRef.current;
    assert(groupApi, 'the group imperative handle is attached');
    const floorPercentage = (320 / GROUP_SIZE) * 100;
    act(() => {
      groupApi.setLayout({ 'editor-contract': 70, 'agents-contract': 30 });
    });
    expect(groupApi.getLayout()['agents-contract']).toBe(30);
    act(() => {
      groupApi.setLayout({
        'editor-contract': 100 - floorPercentage,
        'agents-contract': floorPercentage,
      });
    });
    expect(groupApi.getLayout()['agents-contract']).toBeCloseTo(floorPercentage, 3);
    expect(document.activeElement).toBe(handle);

    const panelIds = [...group.children]
      .filter((element) => element.getAttribute('data-slot') === 'resizable-panel')
      .map((element) => element.id);
    expect(panelIds).toEqual(['editor-contract', 'agents-contract']);
  });

  test('a real drag that dips the right panel to measured collapse still reads collapsed at pointercancel and releases on a drag-free expansion', async ({
    onTestFinished,
  }) => {
    const groupRef = createRef<GroupImperativeHandle>();
    const panelRef = createRef<PanelImperativeHandle>();
    render(
      <Group orientation="horizontal" groupRef={groupRef} style={{ width: GROUP_SIZE, height: 80 }}>
        <Panel id="editor" minSize="10%">
          editor
        </Panel>
        <Separator style={{ width: 8 }} />
        <Panel
          id="right"
          collapsible
          collapsedSize={0}
          minSize="20%"
          defaultSize={`${RIGHT_DEFAULT_PCT}%`}
          panelRef={panelRef}
        >
          right
        </Panel>
      </Group>,
    );
    const group = groupRef.current;
    const panel = panelRef.current;
    assert(group && panel, 'the imperative handles are attached');
    expect(panel.isCollapsed()).toBe(false);
    expect(group.getLayout().right).toBeCloseTo(RIGHT_DEFAULT_PCT);

    const down = await startDrag(page.getByRole('separator'), onTestFinished);
    const exit = {
      clientX: down.clientX + GROUP_SIZE,
      clientY: down.clientY,
      pointerId: down.pointerId,
      pointerType: down.pointerType,
    };

    act(() => document.dispatchEvent(new PointerEvent('pointerleave', exit)));

    expect(group.getLayout().right).toBe(0);
    expect(panel.isCollapsed()).toBe(true);

    act(() => document.dispatchEvent(new PointerEvent('pointercancel', exit)));

    expect(group.getLayout().right).toBe(0);
    expect(panel.isCollapsed()).toBe(true);

    act(() => panel.expand());

    expect(group.getLayout().right).toBeGreaterThan(0);
    expect(panel.isCollapsed()).toBe(false);
  });

  test('a zero-minimum right panel follows shrink and reverse pointer travel below 320px', async ({
    onTestFinished,
  }) => {
    const { getByText } = render(
      <Group orientation="horizontal" style={{ width: 1200, height: 80 }}>
        <Panel id="editor" minSize="10%" defaultSize="60%">
          editor
        </Panel>
        <Separator style={{ width: 8 }} />
        <Panel
          id="hidden-terminal"
          collapsible
          collapsedSize={0}
          minSize="0px"
          maxSize="0px"
          defaultSize={0}
        >
          terminal
        </Panel>
        <Separator aria-label="Right panel resize" style={{ width: 8 }} />
        <Panel id="right" collapsible collapsedSize={0} minSize="0px" defaultSize="40%">
          right
        </Panel>
      </Group>,
    );
    const right = getByText('right').closest('[data-panel]');
    assert(right instanceof HTMLElement, 'the right panel is rendered');
    const width = () => right.getBoundingClientRect().width;
    const initialWidth = width();
    expect(initialWidth).toBeCloseTo((1200 - 16) * 0.4, 0);

    const down = await startDrag(
      page.getByRole('separator', { name: 'Right panel resize' }),
      onTestFinished,
    );
    await userEvent.pointer({ coords: { x: down.clientX + 145, y: down.clientY } });
    expect(width()).toBeCloseTo(initialWidth - 145, 0);
    await userEvent.pointer({ coords: { x: down.clientX + 190, y: down.clientY } });
    expect(width()).toBeCloseTo(initialWidth - 190, 0);
    expect(width()).toBeLessThan(320);
    await userEvent.pointer({ coords: { x: down.clientX + 110, y: down.clientY } });
    expect(width()).toBeCloseTo(initialWidth - 110, 0);
    await releaseMouse();
  });
});
