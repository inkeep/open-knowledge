import { cleanup, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  ComposerMentionInput,
  type ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  ComposerAddMenu,
  ComposerCommandsMenuItem,
  ComposerFilesMenuItem,
  ComposerMentionMenuItem,
} from './ComposerAddMenu';

vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [] }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ComposerAddMenu', () => {
  test('composes the shared prompt additions without forcing every surface to expose commands', async () => {
    const onMention = vi.fn(() => {});

    renderWithI18n(
      <TooltipProvider>
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerFilesMenuItem onFiles={() => {}} />
          <ComposerMentionMenuItem onSelect={onMention} />
        </ComposerAddMenu>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));

    expect(await screen.findByRole('menuitem', { name: 'Attach files' })).toBeDefined();
    expect(screen.getByRole('menuitem', { name: 'Mention a page' })).toBeDefined();
    expect(screen.queryByRole('menuitem', { name: 'Commands' })).toBeNull();

    await userEvent.click(screen.getByRole('menuitem', { name: 'Mention a page' }));
    await waitFor(() => expect(onMention).toHaveBeenCalledTimes(1));
  });

  test('pressing Escape returns keyboard focus to the add menu trigger', async () => {
    renderWithI18n(
      <TooltipProvider>
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerMentionMenuItem onSelect={() => {}} />
        </ComposerAddMenu>
      </TooltipProvider>,
    );

    const trigger = screen.getByRole('button', { name: 'Add to prompt' });
    await userEvent.click(trigger);
    await screen.findByRole('menuitem', { name: 'Mention a page' });
    await userEvent.keyboard('{Escape}');

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  test('picker-opening items require the shared menu scheduler', () => {
    for (const MenuItem of [ComposerMentionMenuItem, ComposerCommandsMenuItem]) {
      expect(() => renderWithI18n(<MenuItem onSelect={() => {}} />)).toThrow(
        'Composer picker menu items must be rendered inside ComposerAddMenu',
      );
    }
  });

  test('the ACP variant can add a commands entry without changing the shared trigger', async () => {
    const composerRef = createRef<ComposerMentionInputHandle>();

    renderWithI18n(
      <TooltipProvider>
        <ComposerMentionInput
          ref={composerRef}
          ariaLabel="Prompt"
          attachmentDrop={{ kind: 'host' }}
          onEmptyChange={() => {}}
          onSubmit={() => {}}
          slashCommands={[{ name: 'review', description: 'Review the current diff' }]}
        />
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerFilesMenuItem onFiles={() => {}} attachmentMode="reference" />
          <ComposerCommandsMenuItem
            onSelect={() => composerRef.current?.openSlashCommandPicker()}
          />
        </ComposerAddMenu>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    expect(
      (
        await screen.findByRole('menuitem', {
          name: 'Attach files · brain files as references',
        })
      ).textContent,
    ).toBe('Attach files · brain files as references');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Commands' }));

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
    });
  });

  test('choosing Attach files preserves the existing multi-file picker behavior', async () => {
    const notesFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const imageFile = new File(['image'], 'diagram.png', { type: 'image/png' });
    const onFiles = vi.fn((_files: readonly File[]) => {});
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function () {
      expect(this.multiple).toBe(true);
      Object.defineProperty(this, 'files', {
        configurable: true,
        value: [notesFile, imageFile],
      });
      this.dispatchEvent(new Event('change'));
    });

    renderWithI18n(
      <TooltipProvider>
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerFilesMenuItem onFiles={onFiles} />
        </ComposerAddMenu>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Attach files' }));

    await waitFor(() => expect(onFiles).toHaveBeenCalledWith([notesFile, imageFile]));
    clickSpy.mockRestore();
  });

  test.each(['Attach files'])(
    'choosing %s puts focus back in the composer, not on the Add to prompt button',
    async (item) => {
      const composerRef = createRef<ComposerMentionInputHandle>();
      const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});

      renderWithI18n(
        <TooltipProvider>
          <ComposerMentionInput
            ref={composerRef}
            ariaLabel="Prompt"
            attachmentDrop={{ kind: 'host' }}
            onEmptyChange={() => {}}
            onSubmit={() => {}}
          />
          <ComposerAddMenu composerRef={composerRef} testId="composer-add">
            <ComposerFilesMenuItem onFiles={() => {}} />
          </ComposerAddMenu>
        </TooltipProvider>,
      );

      await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: item }));

      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
      });
      expect(screen.queryByRole('tooltip')).toBeNull();
      clickSpy.mockRestore();
    },
  );

  test('choosing Mention a page leaves keyboard focus in the composer', async () => {
    const composerRef = createRef<ComposerMentionInputHandle>();

    renderWithI18n(
      <TooltipProvider>
        <ComposerMentionInput
          ref={composerRef}
          ariaLabel="Prompt"
          attachmentDrop={{ kind: 'host' }}
          onEmptyChange={() => {}}
          onSubmit={() => {}}
        />
        <ComposerAddMenu composerRef={createRef()} testId="composer-add">
          <ComposerMentionMenuItem onSelect={() => composerRef.current?.openMentionPicker()} />
        </ComposerAddMenu>
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Add to prompt' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Mention a page' }));

    await waitFor(() => {
      expect(document.querySelector('[data-composer-portal]')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Prompt' }));
    });
  });
});
