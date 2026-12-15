import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

function paletteContext(over: Partial<PaletteCommandContext> = {}): PaletteCommandContext {
  return {
    bridge: {
      platform: 'darwin',
      config: { projectPath: '/Users/test/repo', ptyAvailable: false },
      terminal: null,
    },
    singleFile: false,
    storeOwnsDocIdentity: false,
    fileOpsWaitForSetup: false,
    fileOps: ALL_FILE_OPS_CAPABILITIES,
    canEdit: true,
    activeDocName: 'notes/alpha',
    contextualTargetKind: 'doc',
    viewMenuState: {},
    ...over,
  } as unknown as PaletteCommandContext;
}

describe('palette Move to Trash', () => {
  const moveToTrash = PALETTE_COMMANDS.find((command) => command.id === 'move-to-trash');
  if (moveToTrash === undefined) throw new Error('no palette command move-to-trash');

  test('is offered for a document in a brain window', () => {
    expect(moveToTrash.available(paletteContext())).toBe(true);
  });

  test('is not offered in a single-file window', () => {
    expect(moveToTrash.available(paletteContext({ singleFile: true }))).toBe(false);
  });

  test.each(['darwin', 'win32', 'linux'])('is labelled Move to Trash on %s', (platform) => {
    const context = paletteContext({
      bridge: {
        platform,
        config: {},
        terminal: null,
      } as unknown as PaletteCommandContext['bridge'],
    });
    expect(moveToTrash.label(context)).toBe('Move to Trash');
  });
});
