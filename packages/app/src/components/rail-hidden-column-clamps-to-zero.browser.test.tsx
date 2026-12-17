import { act, render } from '@testing-library/react';
import { createRef, type RefObject } from 'react';
import { Group, type GroupImperativeHandle, Panel, Separator } from 'react-resizable-panels';
import { assert, describe, expect, test } from 'vitest';

function RailGroup({
  groupRef,
  rail,
}: {
  groupRef: RefObject<GroupImperativeHandle | null>;
  rail: 'clamped' | 'shown' | 'css-hidden';
}) {
  return (
    <Group orientation="horizontal" groupRef={groupRef} style={{ width: 1200 }}>
      <Panel id="editor" minSize="10%">
        editor
      </Panel>
      <Separator />
      <Panel
        id="rail"
        defaultSize={rail === 'shown' ? '400px' : 0}
        minSize="320px"
        maxSize={rail === 'clamped' ? '0px' : undefined}
        collapsible
        collapsedSize={0}
        style={rail === 'css-hidden' ? { display: 'none' } : undefined}
      >
        rail
      </Panel>
    </Group>
  );
}

describe('hidden rail column cannot hold non-zero flex share', () => {
  test('maxSize="0px" hard-clamps a hidden column to zero share after setLayout', async () => {
    const groupRef = createRef<GroupImperativeHandle>();
    const { getByText } = render(<RailGroup groupRef={groupRef} rail="clamped" />);
    const group = groupRef.current;
    assert(group, 'the group mounted its imperative handle');

    expect(getByText('editor').getBoundingClientRect().width).toBeGreaterThan(0);
    expect(group.getLayout()).toEqual({ editor: 100, rail: 0 });
    await act(async () => {
      group.setLayout({ editor: 73, rail: 27 });
    });

    expect(group.getLayout()).toEqual({ editor: 100, rail: 0 });
    expect(getByText('rail').getBoundingClientRect().width).toBe(0);
  });

  test('present arm: lifting maxSize lets the same panel accept a non-zero share', async () => {
    const groupRef = createRef<GroupImperativeHandle>();
    const { rerender, getByText } = render(<RailGroup groupRef={groupRef} rail="clamped" />);
    const group = groupRef.current;
    assert(group, 'the group mounted its imperative handle');
    const railContent = getByText('rail');

    await act(async () => {
      group.setLayout({ editor: 73, rail: 27 });
    });
    expect(group.getLayout().rail).toBeCloseTo(0, 1);

    rerender(<RailGroup groupRef={groupRef} rail="shown" />);
    await act(async () => {
      group.setLayout({ editor: 60, rail: 40 });
    });

    expect(getByText('rail')).toBe(railContent);
    expect(railContent.getBoundingClientRect().width).toBeGreaterThan(0);
    const recovered = group.getLayout();
    expect(recovered.rail).toBeGreaterThan(10);
    expect(recovered.editor + recovered.rail).toBeCloseTo(100, 1);
  });

  test('style={{ display: "none" }} alone does NOT clamp a hidden column to zero share', async () => {
    const groupRef = createRef<GroupImperativeHandle>();
    const { getByText } = render(<RailGroup groupRef={groupRef} rail="css-hidden" />);
    const group = groupRef.current;
    assert(group, 'the group mounted its imperative handle');

    await act(async () => {
      group.setLayout({ editor: 73, rail: 27 });
    });

    expect(getByText('rail').getBoundingClientRect().width).toBe(0);
    expect(group.getLayout().rail).toBeGreaterThan(0);
  });
});
