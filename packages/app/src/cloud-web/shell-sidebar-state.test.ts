import { describe, expect, test } from 'vitest';
import {
  type BrainSidebar,
  type BrainSidebarEvent,
  brainSidebarPlaceEvent,
  deriveShellSidebar,
  initialBrainSidebar,
  type ShellSidebarChange,
  type ShellSidebarView,
  shellSidebarChange,
  shellSidebarOpen,
  transitionBrainSidebar,
} from './shell-sidebar-state';

const OUTSIDE: BrainSidebar = { kind: 'outside-brain' };
const COLLAPSED: BrainSidebar = { kind: 'in-brain', expanded: false };
const EXPANDED: BrainSidebar = { kind: 'in-brain', expanded: true };

describe('the sidebar inside a Brain', () => {
  test('starts collapsed in a Brain and follows the workspace preference outside one', () => {
    expect(initialBrainSidebar(true)).toEqual(COLLAPSED);
    expect(initialBrainSidebar(false)).toEqual(OUTSIDE);
  });

  const rows: readonly [BrainSidebar, BrainSidebarEvent, BrainSidebar][] = [
    [OUTSIDE, { kind: 'entered-brain' }, COLLAPSED],
    [COLLAPSED, { kind: 'expanded-changed', expanded: true }, EXPANDED],
    [EXPANDED, { kind: 'expanded-changed', expanded: false }, COLLAPSED],
    [EXPANDED, { kind: 'left-brain' }, OUTSIDE],
    [EXPANDED, { kind: 'entered-brain' }, COLLAPSED],
    [OUTSIDE, { kind: 'expanded-changed', expanded: true }, OUTSIDE],
  ];
  test.each(rows)('%o on %o is %o', (from, event, to) => {
    expect(transitionBrainSidebar(from, event)).toEqual(to);
  });

  const placeRows: readonly [BrainSidebar, boolean, BrainSidebarEvent | null][] = [
    [OUTSIDE, true, { kind: 'entered-brain' }],
    [EXPANDED, false, { kind: 'left-brain' }],
    [EXPANDED, true, null],
    [OUTSIDE, false, null],
  ];
  test.each(placeRows)('%o with a Brain open %s moves by %o', (sidebar, brainOpen, event) => {
    expect(brainSidebarPlaceEvent(sidebar, brainOpen)).toEqual(event);
  });
});

describe('what the sidebar shows and what a toggle does', () => {
  const rows: readonly [
    string,
    Parameters<typeof deriveShellSidebar>[0],
    ShellSidebarView,
    boolean,
  ][] = [
    [
      'outside a Brain it follows the saved preference',
      { brain: OUTSIDE, savedOpen: false, accountEnded: false },
      { kind: 'workspace', open: false },
      false,
    ],
    [
      'inside a Brain it follows the Brain expansion, not the preference',
      { brain: COLLAPSED, savedOpen: true, accountEnded: false },
      { kind: 'brain', expanded: false },
      false,
    ],
    [
      'signed out it is held open over a collapsed preference',
      { brain: OUTSIDE, savedOpen: false, accountEnded: true },
      { kind: 'signed-out' },
      true,
    ],
    [
      'signed out it is held open inside a Brain',
      { brain: COLLAPSED, savedOpen: true, accountEnded: true },
      { kind: 'signed-out' },
      true,
    ],
  ];
  test.each(rows)('%s', (_name, input, view, open) => {
    expect(deriveShellSidebar(input)).toEqual(view);
    expect(shellSidebarOpen(view)).toBe(open);
  });

  const changes: readonly [ShellSidebarView, boolean, ShellSidebarChange][] = [
    [{ kind: 'workspace', open: true }, false, { kind: 'save-preference', open: false }],
    [
      { kind: 'brain', expanded: false },
      true,
      { kind: 'brain-sidebar', event: { kind: 'expanded-changed', expanded: true } },
    ],
    [{ kind: 'signed-out' }, false, { kind: 'none' }],
  ];
  test.each(changes)('toggling %o to %s does %o', (view, open, change) => {
    expect(shellSidebarChange(view, open)).toEqual(change);
  });
});
