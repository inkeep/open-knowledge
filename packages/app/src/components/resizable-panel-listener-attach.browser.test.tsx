import { render } from '@testing-library/react';
import { createRef } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Group, type GroupImperativeHandle, Panel, Separator } from 'react-resizable-panels';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

async function mountAndDrag(container: HTMLDivElement) {
  const group = createRef<GroupImperativeHandle>();
  const view = render(
    <Group
      orientation="horizontal"
      groupRef={group}
      style={{ width: 600, height: 80 }}
      defaultLayout={{ editor: 50, doc: 50 }}
    >
      <Panel id="editor" minSize="10%">
        editor
      </Panel>
      <Separator style={{ width: 8 }} />
      <Panel id="doc" minSize="10%">
        doc
      </Panel>
    </Group>,
    { container },
  );

  assert(group.current);
  expect(group.current.getLayout().doc).toBeCloseTo(50);

  const separator = view.getByRole('separator');
  const box = separator.getBoundingClientRect();
  let x = box.x + box.width / 2;
  let y = box.y + box.height / 2;
  const owner = container.ownerDocument;
  expect(owner.elementFromPoint(x, y)).toBe(separator);

  for (
    let frame = owner.defaultView?.frameElement;
    frame;
    frame = frame.ownerDocument.defaultView?.frameElement
  ) {
    const frameBox = frame.getBoundingClientRect();
    x += frameBox.left + frame.clientLeft;
    y += frameBox.top + frame.clientTop;
  }

  onTestFinished(() => userEvent.pointer({ coords: { x: -1, y: -1 }, keys: '[/MouseLeft]' }));
  await userEvent.pointer([
    { coords: { x, y }, keys: '[MouseLeft>]' },
    { coords: { x: x + 60, y } },
    { keys: '[/MouseLeft]' },
  ]);

  expect(group.current.getLayout().doc).toBeLessThan(50);
  return view;
}

function GroupThatThrowsDuringMount() {
  return (
    <Group orientation="horizontal" style={{ width: 600, height: 80 }}>
      <Panel minSize="10%">a</Panel>
      <Separator id="duplicate" />
      <Panel minSize="10%">b</Panel>
      <Separator id="duplicate" />
      <Panel minSize="10%">c</Panel>
    </Group>
  );
}

describe('react-resizable-panels pointer handlers', () => {
  test('a healthy group can be dragged and removes its pointerdown handler on unmount', async ({
    onTestFinished,
  }) => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    onTestFinished(() => {
      add.mockRestore();
      remove.mockRestore();
    });

    const container = document.body.appendChild(document.createElement('div'));
    const { unmount } = await mountAndDrag(container);
    const registration = add.mock.calls.find(([event]) => event === 'pointerdown');
    assert(registration);
    unmount();

    expect(remove).toHaveBeenCalledWith(...registration);
  });

  test('a group whose mount threw does not stop later groups from responding to drags', async ({
    onTestFinished,
  }) => {
    const frame = document.createElement('iframe');
    frame.style.width = '660px';
    document.body.append(frame);
    onTestFinished(() => frame.remove());

    const owner = frame.contentDocument;
    assert(owner);
    const container = owner.body.appendChild(owner.createElement('div'));
    const caught = vi.fn();
    const failed = render(
      <ErrorBoundary fallback={<div role="alert">Panel group failed</div>} onError={caught}>
        <GroupThatThrowsDuringMount />
      </ErrorBoundary>,
      { container, onCaughtError: () => {} },
    );
    expect(failed.getByRole('alert').textContent).toBe('Panel group failed');
    expect(caught).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Separator ids must be unique; id "duplicate" was used more than once',
      }),
      expect.anything(),
    );
    failed.unmount();

    await mountAndDrag(owner.body.appendChild(owner.createElement('div')));
  });
});
