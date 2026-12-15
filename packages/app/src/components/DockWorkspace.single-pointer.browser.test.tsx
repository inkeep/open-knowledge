import { cleanup, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { DockExtent } from '@/lib/dock-layout';
import { DEFAULT_DOCK_TREE, type DockNode } from '@/lib/dock-tree';
import type { PaneId } from '@/lib/pane-visibility-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DockWorkspace } from './DockWorkspace';

const MINS: Record<PaneId, DockExtent> = {
  editor: { width: 340, height: 180 },
  agents: { width: 290, height: 170 },
  terminal: { width: 325, height: 120 },
};
const LABELS: Record<PaneId, string> = { editor: 'Editor', agents: 'Agents', terminal: 'Terminal' };

function Workspace() {
  const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
  return (
    <div style={{ width: 1200, height: 800, display: 'flex' }}>
      <DockWorkspace
        tree={tree}
        visible={{ editor: true, agents: true, terminal: false }}
        units={{ editor: 'editor', agents: 'agents', terminal: null }}
        gap={8}
        minExtent={(pane) => MINS[pane]}
        paneLabel={(pane) => LABELS[pane]}
        onTreeChange={setTree}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe('DockWorkspace single-pointer resizing', () => {
  test('a double click on a seam moves the split to the other bound, a second double click moves it back, and a plain click leaves it alone', async () => {
    renderWithI18n(<Workspace />);
    const seam = await screen.findByRole('separator', { name: 'Resize Agents' });
    const start = Number(seam.getAttribute('aria-valuenow'));
    const min = Number(seam.getAttribute('aria-valuemin'));
    const max = Number(seam.getAttribute('aria-valuemax'));
    expect(start).toBeGreaterThan(min);
    expect(start).toBeLessThan(max);

    await userEvent.click(seam);
    expect(Number(seam.getAttribute('aria-valuenow'))).toBe(start);

    await userEvent.dblClick(seam);
    const first = Number(seam.getAttribute('aria-valuenow'));
    expect([min, max]).toContain(first);

    await userEvent.dblClick(seam);
    const second = Number(seam.getAttribute('aria-valuenow'));
    expect([min, max]).toContain(second);
    expect(second).not.toBe(first);
  });
});
