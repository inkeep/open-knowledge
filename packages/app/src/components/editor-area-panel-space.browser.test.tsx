import { render, screen } from '@testing-library/react';
import * as ResizablePrimitive from 'react-resizable-panels';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  findRailPanelGroup,
  reportUnexpectedPanelGroupFailure,
  resolveRailPanelSpace,
  resolveRailPanelSpacePx,
} from './editor-area-panel-space';

function railPanels(group: HTMLElement) {
  return [...group.querySelectorAll<HTMLElement>(':scope > [data-panel]')];
}

function renderRail(panels: readonly { id: string; width: number }[], nestedWidth = 0) {
  return render(
    <div data-testid="rail">
      <div data-group="" style={{ display: 'flex' }}>
        {panels.map(({ id, width }) => (
          <div key={id} data-panel="" data-testid={id} style={{ flex: 'none', width, height: 40 }}>
            {id === 'editor-workspace' && nestedWidth > 0 && (
              <div data-group="">
                <div data-panel="" style={{ width: nestedWidth, height: 10 }} />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>,
  ).getByTestId('rail');
}

describe('a panel library failure is reported only when it is not the library still registering', () => {
  function warningsFor(error: unknown, context?: Record<string, unknown>): unknown[] {
    const warnings: unknown[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      warnings.push(JSON.parse(String(message)));
    });
    onTestFinished(() => warnSpy.mockRestore());
    reportUnexpectedPanelGroupFailure('panel-resize-failed', error, context);
    return warnings;
  }

  test.each([
    'Could not find Group with id ":r1:"',
    'Group :r1: not found',
    'Layout not found for Panel doc-panel',
    'Panel constraints not found for Panel doc-panel',
  ])('%s is expected and stays quiet', (message) => {
    expect(warningsFor(new Error(message))).toEqual([]);
  });

  test.each<[string, unknown, string]>([
    ['an unrelated error', new Error('size out of range'), 'size out of range'],
    ['a message that only mentions not found', new Error('Panel not found'), 'Panel not found'],
    ['a thrown non-Error', 'layout exploded', 'layout exploded'],
  ])('%s is reported with its event and message', (_label, error, message) => {
    expect(warningsFor(error)).toEqual([{ event: 'panel-resize-failed', error: message }]);
  });

  test('context adds fields but never replaces the event or the error', () => {
    expect(
      warningsFor(new Error('size out of range'), {
        event: 'renamed',
        error: 'masked',
        decision: 'sync-doc-presence',
      }),
    ).toEqual([
      { event: 'panel-resize-failed', error: 'size out of range', decision: 'sync-doc-presence' },
    ]);
  });
});

describe('rail panel space is the sum of the panels, not an estimate from one of them', () => {
  test('resolves the exact fractional space a flex container distributes', () => {
    const container = renderRail([
      { id: 'editor-workspace', width: 1289.5 },
      { id: 'doc-panel', width: 319.875 },
    ]);

    expect(resolveRailPanelSpacePx(container)).toBe(1609.375);
    expect(resolveRailPanelSpace(container)).toEqual({ ok: true, panelSpacePx: 1609.375 });
  });

  test('a panel whose offsetWidth rounds away from its rendered width does not move the result', () => {
    const container = renderRail([
      { id: 'editor-workspace', width: 1000.25 },
      { id: 'doc-panel', width: 320.484375 },
    ]);

    expect(screen.getByTestId('doc-panel').offsetWidth).toBe(320);
    expect(resolveRailPanelSpacePx(container)).toBe(1320.734375);
  });

  test('a nested group inside a panel does not contribute its panels', () => {
    const container = renderRail(
      [
        { id: 'editor-workspace', width: 1320 },
        { id: 'doc-panel', width: 320 },
      ],
      500,
    );

    expect(resolveRailPanelSpacePx(container)).toBe(1640);
  });

  test('refuses to answer when the container holds no panel group', () => {
    const { container } = render(<div />);
    expect(resolveRailPanelSpacePx(container)).toBeNull();
    expect(resolveRailPanelSpacePx(null)).toBeNull();
  });
});

describe('a refusal to resolve the panel space names the structure that was missing', () => {
  test('a container with no panel group refuses on the group, present or absent', () => {
    const { container } = render(<div />);

    expect(resolveRailPanelSpace(container)).toEqual({
      ok: false,
      refusal: 'group-element-missing',
    });
    expect(resolveRailPanelSpace(null)).toEqual({ ok: false, refusal: 'group-element-missing' });
    expect(resolveRailPanelSpacePx(container)).toBeNull();
  });

  test('a panel group holding no panels refuses on the panels, not the group', () => {
    const container = renderRail([]);
    const group = findRailPanelGroup(container);
    if (group == null) throw new Error('panel group not found');

    expect(railPanels(group)).toEqual([]);
    expect(resolveRailPanelSpace(container)).toEqual({ ok: false, refusal: 'panels-unreadable' });
    expect(resolveRailPanelSpacePx(container)).toBeNull();
  });

  test('panels that rendered with no width of their own refuse on the space, not the markup', () => {
    const container = renderRail([
      { id: 'editor-workspace', width: 0 },
      { id: 'doc-panel', width: 0 },
    ]);
    const group = findRailPanelGroup(container);
    if (group == null) throw new Error('panel group not found');

    expect(railPanels(group)).toHaveLength(2);
    expect(resolveRailPanelSpace(container)).toEqual({ ok: false, refusal: 'panel-space-empty' });
    expect(resolveRailPanelSpacePx(container)).toBeNull();
  });
});

describe('the markers the resolver keys on are the ones the panel library guarantees', () => {
  withAppStylesheet();
  test('a rendered ResizablePanelGroup exposes them, and flex-grow shares drive panel widths', () => {
    const view = render(
      <div data-editor-inner-panels="" style={{ width: 1612, height: 48 }}>
        <ResizablePanelGroup orientation="horizontal">
          <ResizablePanel defaultSize="80%" />
          <ResizableHandle />
          <ResizablePanel id="doc-panel" defaultSize="20%" />
        </ResizablePanelGroup>
      </div>,
    );
    const container = view.container.querySelector('[data-editor-inner-panels]');
    if (!(container instanceof HTMLElement)) throw new Error('inner row not found');

    const group = findRailPanelGroup(container);
    expect(group).toBe(container.firstElementChild);
    if (group == null) throw new Error('panel group not found');
    const panels = railPanels(group);
    expect(panels).toHaveLength(2);
    expect(panels.at(-1)?.id).toBe('doc-panel');

    expect(panels.at(-1)?.getBoundingClientRect().width).toBeCloseTo(322.2, 1);
    expect(resolveRailPanelSpacePx(container)).toBeCloseTo(1611, 2);
  });

  test('a panel rendered straight from the library still counts toward the panel space', () => {
    const view = render(
      <div data-editor-inner-panels="" style={{ width: 1201, height: 48 }}>
        <ResizablePanelGroup orientation="horizontal">
          <ResizablePanel defaultSize="50%" />
          <ResizableHandle />
          <ResizablePrimitive.Panel id="doc-panel" defaultSize="50%" />
        </ResizablePanelGroup>
      </div>,
    );
    const container = view.container.querySelector('[data-editor-inner-panels]');
    if (!(container instanceof HTMLElement)) throw new Error('inner row not found');
    const docPanel = container.querySelector('#doc-panel');
    if (!(docPanel instanceof HTMLElement)) throw new Error('doc panel not found');
    expect(docPanel.getAttribute('data-slot')).toBeNull();

    expect(docPanel.getBoundingClientRect().width).toBe(600);
    expect(resolveRailPanelSpacePx(container)).toBe(1200);
  });
});
