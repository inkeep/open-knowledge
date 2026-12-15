import { describe, expect, test, vi } from 'vitest';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

function newBrainCommand() {
  const command = PALETTE_COMMANDS.find((candidate) => candidate.id === 'new-project');
  if (command === undefined) throw new Error('the palette has no New brain command');
  return command;
}

const DESKTOP_BRIDGE = {} as PaletteCommandContext['bridge'];

function context(over: Partial<PaletteCommandContext>): PaletteCommandContext {
  return {
    bridge: null,
    singleFile: false,
    activeDocName: null,
    contextualTargetKind: 'doc',
    viewMenuState: {},
    ...over,
  } as unknown as PaletteCommandContext;
}

describe('the palette New brain command', () => {
  test('is offered in a desktop window and not in a browser tab', () => {
    expect(newBrainCommand().available(context({ bridge: DESKTOP_BRIDGE }))).toBe(true);
    expect(newBrainCommand().available(context({ bridge: null }))).toBe(false);
  });

  test('is found by searching for scaffold', () => {
    expect(newBrainCommand().keywords.join(' ').split(/\s+/)).toContain('scaffold');
  });

  test("asks the window's New brain dialog to open", () => {
    const emitMenuAction = vi.fn();
    newBrainCommand().dispatch(context({ bridge: DESKTOP_BRIDGE, emitMenuAction }));
    expect(emitMenuAction).toHaveBeenCalledExactlyOnceWith('new-project');
  });
});
