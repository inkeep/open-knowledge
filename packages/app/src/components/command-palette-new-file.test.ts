import { afterEach, describe, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalOverStorageLimit } from '@/lib/brain-role-principal.test-helper';
import { toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

afterEach(() => {
  toast.clearAll();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the New file palette command', () => {
  test('tells an Editor whose workspace is out of storage for documents, instead of asking for a name', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({})),
    );
    const refused = vi.spyOn(toast, 'show');
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'documentStorage'));
    const command = PALETTE_COMMANDS.find((candidate) => candidate.id === 'new-file');
    const closePalette = vi.fn();
    const openNewItemDialog = vi.fn();

    command?.dispatch({ closePalette, openNewItemDialog } as unknown as PaletteCommandContext);

    expect(closePalette).toHaveBeenCalledOnce();
    expect(openNewItemDialog).not.toHaveBeenCalled();
    expect(refused.mock.calls.map(([notice]) => renderedMessageText(notice.title))).toEqual([
      'This workspace is out of storage',
    ]);
  });
});
