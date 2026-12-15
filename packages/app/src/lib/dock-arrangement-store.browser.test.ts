import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  type DockArrangement,
  legacyDockArrangement,
  readShownDockArrangement,
  withDockTerminalPlacement,
  writeShownDockArrangement,
} from './dock-arrangement-store';
import { DEFAULT_DOCK_TREE } from './dock-tree';

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const STORED_NAME = 'ok@local/11111111-2222-4333-8444-555555555555:dock-arrangement-v1';

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  switchBrainScope({ brainPath: null });
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
}

const rightTerminal = (): DockArrangement =>
  withDockTerminalPlacement(
    legacyDockArrangement({ widthPx: 1400, heightPx: 900 }, { getItem: () => null }),
    'right',
  );

afterEach(() => {
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe("the shown brain's dock arrangement", () => {
  test("is stored under the brain's name and read back, apart from another brain", () => {
    showLocalBrain(LOCAL_BRAIN);
    const written = rightTerminal();
    writeShownDockArrangement(written);

    expect(JSON.parse(localStorage.getItem(STORED_NAME) ?? 'null')).toEqual(written);
    expect(readShownDockArrangement()).toEqual(written);

    showLocalBrain(OTHER_LOCAL_BRAIN);
    expect(readShownDockArrangement()).toBeNull();
  });

  test('with no brain shown nothing is stored', () => {
    writeShownDockArrangement(rightTerminal());

    expect(readShownDockArrangement()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  test.each([
    ['text that is not JSON', '{not json'],
    [
      'JSON that is not a tree',
      JSON.stringify({
        tree: { direction: 'row', items: [] },
        terminalShares: { bottom: 0.3, right: 0.5 },
      }),
    ],
    [
      'a tree missing a pane',
      JSON.stringify({
        tree: {
          direction: 'row',
          items: [
            { size: 1, node: { pane: 'editor' } },
            { size: 1, node: { pane: 'agents' } },
          ],
        },
        terminalShares: { bottom: 0.3, right: 0.5 },
      }),
    ],
    ['a tree with no terminal shares', JSON.stringify({ tree: DEFAULT_DOCK_TREE })],
    [
      'a terminal share that is not a fraction',
      JSON.stringify({ tree: DEFAULT_DOCK_TREE, terminalShares: { bottom: 0.3, right: 1 } }),
    ],
    ['a bare tree', JSON.stringify(DEFAULT_DOCK_TREE)],
  ])('gives no arrangement for %s, and names the record it ignored', (_label, raw) => {
    showLocalBrain(LOCAL_BRAIN);
    localStorage.setItem(STORED_NAME, raw);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readShownDockArrangement()).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(STORED_NAME);
  });

  test('says nothing when no arrangement was ever stored', () => {
    showLocalBrain(LOCAL_BRAIN);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readShownDockArrangement()).toBeNull();

    expect(warn).not.toHaveBeenCalled();
  });
});
