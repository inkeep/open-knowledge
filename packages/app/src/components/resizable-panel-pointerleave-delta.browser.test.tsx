import { act, render } from '@testing-library/react';
import { createRef } from 'react';
import { Group, type GroupImperativeHandle, Panel, Separator } from 'react-resizable-panels';
import { assert, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';

const RIGHT_DEFAULT_PCT = 40;
const TRAVEL_PX = 90;

describe('react-resizable-panels applies the real drag delta on pointerleave', () => {
  test('a mid-drag pointerleave resizes by the travelled distance, never the whole group', async ({
    onTestFinished,
  }) => {
    const group = createRef<GroupImperativeHandle>();
    const { container } = render(
      <Group orientation="horizontal" groupRef={group} style={{ width: 900, height: 80 }}>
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
        >
          right
        </Panel>
      </Group>,
    );
    const separator = page.getByRole('separator');
    await expect.element(separator).toBeVisible();
    assert(group.current);
    expect(group.current.getLayout().right).toBeCloseTo(RIGHT_DEFAULT_PCT);

    const panelWidth = [...container.querySelectorAll<HTMLElement>('[data-panel]')].reduce(
      (width, panel) => width + panel.offsetWidth,
      0,
    );
    expect(panelWidth).toBeGreaterThan(TRAVEL_PX);

    const presses: PointerEvent[] = [];
    const divider = separator.element();
    const recordDown = (event: PointerEvent) => presses.push(event);
    assert(divider instanceof HTMLElement);
    divider.addEventListener('pointerdown', recordDown, { once: true });
    onTestFinished(() => divider.removeEventListener('pointerdown', recordDown));
    onTestFinished(() => userEvent.pointer({ coords: { x: -1, y: -1 }, keys: '[/MouseLeft]' }));
    await userEvent.pointer({ target: separator, keys: '[MouseLeft>]' });
    expect(presses).toHaveLength(1);
    const [down] = presses;
    assert(down);
    expect(down.isTrusted).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(group.current.getLayout().right).toBeCloseTo(RIGHT_DEFAULT_PCT);

    act(() => {
      document.dispatchEvent(
        new PointerEvent('pointerleave', {
          clientX: down.clientX + TRAVEL_PX,
          clientY: down.clientY,
          pointerId: down.pointerId,
          pointerType: down.pointerType,
          buttons: 0,
        }),
      );
    });

    const right = group.current.getLayout().right;
    expect(right).toBeGreaterThan(0);
    expect(right).toBeCloseTo(RIGHT_DEFAULT_PCT - (TRAVEL_PX / panelWidth) * 100, 1);
  });
});
