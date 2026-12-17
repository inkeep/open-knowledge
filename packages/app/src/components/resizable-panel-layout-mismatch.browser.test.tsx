import { act, render } from '@testing-library/react';
import { createRef } from 'react';
import { Group, type GroupImperativeHandle, Panel, Separator } from 'react-resizable-panels';
import { assert, describe, expect, test } from 'vitest';

const DOC_PANEL_DEFAULT_PCT = 20;

describe('react-resizable-panels layout-count mismatch is not fatal', () => {
  test('a stale 3-entry layout applied to a 2-panel group does not throw', async () => {
    const groupRef = createRef<GroupImperativeHandle>();
    const { getByText } = render(
      <Group orientation="horizontal" groupRef={groupRef} style={{ width: 900 }}>
        <Panel id="editor" minSize="10%">
          editor
        </Panel>
        <Separator />
        <Panel id="doc" minSize="10%" defaultSize={`${DOC_PANEL_DEFAULT_PCT}%`}>
          doc
        </Panel>
      </Group>,
    );
    const group = groupRef.current;
    assert(group, 'the group mounted its imperative handle');
    expect(getByText('editor').getBoundingClientRect().width).toBeGreaterThan(0);
    expect(getByText('doc').getBoundingClientRect().width).toBeGreaterThan(0);
    await act(async () => {
      group.setLayout({ editor: 65, doc: 35 });
    });
    expect(group.getLayout()).toEqual({ editor: 65, doc: 35 });

    await act(async () => {
      group.setLayout({ editor: 59.477, doc: 15.503, phantom: 25.02 });
    });

    const recovered = group.getLayout();
    expect(Object.keys(recovered).sort()).toEqual(['doc', 'editor']);
    expect(recovered.doc).toBeCloseTo(DOC_PANEL_DEFAULT_PCT, 1);
    expect(recovered.editor).toBeCloseTo(100 - DOC_PANEL_DEFAULT_PCT, 1);
  });
});
