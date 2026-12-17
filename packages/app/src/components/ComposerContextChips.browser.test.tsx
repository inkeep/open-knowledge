import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { ComposerContextChips } from './ComposerContextChips';

withAppStylesheet();
afterEach(cleanup);

function renderChips(files: string[], onRemoveFile = (_path: string) => {}) {
  return renderWithI18n(<ComposerContextChips files={files} onRemoveFile={onRemoveFile} />);
}

describe('ComposerContextChips', () => {
  test('renders one chip per file with a compact basename label + full-path title', () => {
    renderChips(['specs/foo/SPEC.md', 'notes.md']);
    const chip = screen.getByTestId('composer-context-chip-file-specs/foo/SPEC.md');
    expect(chip.textContent).toContain('SPEC.md');
    expect(chip.getAttribute('title')).toBe('specs/foo/SPEC.md');
    expect(screen.getByTestId('composer-context-chip-file-notes.md').textContent).toContain(
      'notes.md',
    );
  });

  test('places the only remove control before the file label and reveals its icon on focus', async () => {
    await commands.parkPointerOutsideViewport();
    renderChips(['notes.md']);
    const chip = screen.getByTestId('composer-context-chip-file-notes.md');
    const removeBtn = screen.getByRole('button', { name: /Remove notes\.md from context/i });
    expect(within(chip).getAllByRole('button')).toEqual([removeBtn]);
    const label = within(chip).getByText('notes.md');
    expect(removeBtn.getBoundingClientRect().right).toBeLessThanOrEqual(
      label.getBoundingClientRect().left,
    );

    const removeIcon = removeBtn.querySelector(':scope > svg');
    if (removeIcon === null) throw new Error('The remove control is missing its icon');
    expect(getComputedStyle(removeIcon).opacity).toBe('0');
    removeBtn.focus();
    await expect.poll(() => getComputedStyle(removeIcon).opacity).toBe('1');
  });

  test('the leading icon is type-aware across folders, pages, video, and audio', () => {
    renderChips(['specs/foo', 'notes.md', 'clips/demo.mp4', 'audio/theme.mp3']);
    const folderChip = screen.getByTestId('composer-context-chip-file-specs/foo');
    const pageChip = screen.getByTestId('composer-context-chip-file-notes.md');
    const videoChip = screen.getByTestId('composer-context-chip-file-clips/demo.mp4');
    const audioChip = screen.getByTestId('composer-context-chip-file-audio/theme.mp3');
    expect(
      folderChip.querySelector('button > span:first-child [data-file-entry-icon="folder"]'),
    ).not.toBeNull();
    expect(
      pageChip.querySelector('button > span:first-child [data-testid="file-entry-icon-markdown"]'),
    ).not.toBeNull();
    expect(
      videoChip.querySelector('button > span:first-child [data-testid="file-entry-icon-video"]'),
    ).not.toBeNull();
    expect(
      audioChip.querySelector('button > span:first-child [data-testid="file-entry-icon-audio"]'),
    ).not.toBeNull();
    const folderIcon = folderChip.querySelector('button svg')?.outerHTML;
    const pageIcon = pageChip.querySelector('button svg')?.outerHTML;
    const videoIcon = videoChip.querySelector('button svg')?.outerHTML;
    const audioIcon = audioChip.querySelector('button svg')?.outerHTML;
    expect(folderIcon).toBeDefined();
    expect(pageIcon).toBeDefined();
    expect(videoIcon).toBeDefined();
    expect(audioIcon).toBeDefined();
    expect(new Set([folderIcon, pageIcon, videoIcon, audioIcon]).size).toBe(4);
  });

  test('keeps extension badges out of the compact leading icon cell', () => {
    renderChips(['foo.mdx']);
    const chip = screen.getByTestId('composer-context-chip-file-foo.mdx');

    expect(chip.textContent).toContain('foo.mdx');
    expect(chip.querySelector('[data-testid="file-entry-icon-markdown"]')).not.toBeNull();
    expect(chip.querySelector('[data-testid="file-entry-extension-badge"]')).toBeNull();
  });

  test('renders nothing when the file set is empty', () => {
    const { container } = renderChips([]);
    expect(container.querySelector('[data-testid="composer-context-chips"]')).toBeNull();
  });

  test('clicking Remove sends the full path', async () => {
    const calls: string[] = [];
    renderChips(['folder/notes.md'], (path) => calls.push(path));
    await page.getByRole('button', { name: 'Remove notes.md from context' }).click();
    expect(calls).toEqual(['folder/notes.md']);
  });

  test('Backspace and Delete on the focused remove control send the path', async () => {
    const calls: string[] = [];
    renderChips(['notes.md'], (p) => calls.push(p));
    const removeBtn = screen.getByRole('button', { name: 'Remove notes.md from context' });
    removeBtn.focus();
    expect(document.activeElement).toBe(removeBtn);
    await userEvent.keyboard('{Backspace}');
    expect(calls).toEqual(['notes.md']);
    await userEvent.keyboard('{Delete}');
    expect(calls).toEqual(['notes.md', 'notes.md']);
  });
});
