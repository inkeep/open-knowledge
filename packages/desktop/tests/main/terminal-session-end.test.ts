import { describe, expect, test } from 'vitest';
import {
  desktopTerminals,
  PLATFORMS,
  type Platform,
} from '../support/desktop-terminals.test-helper.ts';

const PLATFORM_NAMES = Object.keys(PLATFORMS) as Platform[];

describe.each(PLATFORM_NAMES)(
  'a terminal on %s reports its end through the PTY host',
  (platform) => {
    test('a shell that exits by itself is reported ended once the PTY host reports its exit', async () => {
      const terminals = desktopTerminals(platform);
      const { ptyId } = terminals.start();

      terminals.exitShell(ptyId, 0);
      expect(terminals.ended).toEqual([]);

      expect(await terminals.endOf(ptyId)).toEqual({ windowId: 1, ptyId, shellEnd: 'observed' });
    });

    test('a killed terminal is reported ended after the PTY host has ended its shell', async () => {
      const terminals = desktopTerminals(platform);
      const { ptyId } = terminals.start();
      const sibling = terminals.start().ptyId;

      terminals.kill(ptyId);
      expect(terminals.ended).toEqual([]);

      expect(await terminals.endOf(ptyId)).toEqual({ windowId: 1, ptyId, shellEnd: 'observed' });
      expect(terminals.kills(ptyId)).toHaveLength(1);
      expect(terminals.kills(sibling)).toEqual([]);
      expect(terminals.ended).toHaveLength(1);
    });

    test('closing the window reports each terminal ended once its PTY host has shut down', async () => {
      const terminals = desktopTerminals(platform);
      const first = terminals.start().ptyId;
      const second = terminals.start().ptyId;

      terminals.closeWindow();
      expect(terminals.ended).toEqual([]);

      expect(await Promise.all([terminals.endOf(first), terminals.endOf(second)])).toEqual([
        { windowId: 1, ptyId: first, shellEnd: 'observed' },
        { windowId: 1, ptyId: second, shellEnd: 'observed' },
      ]);
      expect(terminals.kills(first)).toHaveLength(1);
      expect(terminals.kills(second)).toHaveLength(1);
    });

    test('quitting the app settles only after every terminal is reported ended', async () => {
      const terminals = desktopTerminals(platform);
      const first = terminals.start().ptyId;
      const second = terminals.start().ptyId;

      const reportedWhenSettled = await terminals.quit('quit').then(() => [...terminals.ended]);

      expect(reportedWhenSettled).toEqual([
        { windowId: 1, ptyId: first, shellEnd: 'observed' },
        { windowId: 1, ptyId: second, shellEnd: 'observed' },
      ]);
    });
  },
);
