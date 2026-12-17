import { screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ComposerMentionMenu } from './ComposerMentionMenu';
import type { MentionItem } from './composer-mention';

const PAGE: MentionItem = {
  documentPath: 'specs/2026-06-22-some-very-long-feature-name/SPEC',
  title: 'SPEC',
  kind: 'file',
  path: 'specs/2026-06-22-some-very-long-feature-name/SPEC.md',
};
const FOLDER: MentionItem = {
  documentPath: 'specs/2026-06-22-some-very-long-feature-name',
  title: 'some-very-long-feature-name',
  kind: 'folder',
  path: 'specs/2026-06-22-some-very-long-feature-name',
};
const ASSET: MentionItem = {
  documentPath: '/docs/public/diagram.png',
  title: 'diagram.png',
  kind: 'file',
  path: 'docs/public/diagram.png',
};

function menu(items: MentionItem[], selectedIndex = 0) {
  return (
    <ComposerMentionMenu
      items={items}
      query="spec"
      selectedIndex={selectedIndex}
      onSelect={() => {}}
    />
  );
}

function renderMenu(items: MentionItem[], selectedIndex = 0) {
  return renderWithI18n(menu(items, selectedIndex));
}

function optionFor(item: MentionItem): HTMLElement {
  return screen.getByTestId(`composer-mention-option-${item.documentPath}`);
}

describe('ComposerMentionMenu — link visibility', () => {
  test('renders the full serialized path verbatim (no truncation of the tail)', () => {
    renderMenu([PAGE]);
    expect(optionFor(PAGE).textContent).toContain(PAGE.path);
  });

  test('a long path wraps inside a narrow row and is capped at two lines', () => {
    const nested = { ...PAGE, path: `${'a'.repeat(160)}/SPEC.md` };
    renderMenu([nested]);
    const row = optionFor(nested);
    row.style.width = '12rem';
    const label = within(row).getByText(nested.path);
    const lineHeight = Number.parseFloat(getComputedStyle(label).lineHeight);
    const height = label.getBoundingClientRect().height;
    expect(height).toBeGreaterThan(lineHeight);
    expect(height).toBeLessThanOrEqual(2 * lineHeight);
    expect(label.scrollWidth).toBe(label.clientWidth);
  });
});

describe('ComposerMentionMenu — folder differentiation', () => {
  test('a folder row carries a trailing slash, a Folder label, and a folder kind marker', () => {
    renderMenu([FOLDER]);
    const row = optionFor(FOLDER);
    expect(row.dataset.mentionKind).toBe('folder');
    expect(row.textContent).toContain(`${FOLDER.path}/`);
    expect(within(row).getByText('Folder')).toBeDefined();
  });

  test('a page row is not marked as a folder and gets no trailing slash or label', () => {
    renderMenu([PAGE]);
    const row = optionFor(PAGE);
    expect(row.dataset.mentionKind).toBe('page');
    expect(row.textContent).not.toContain(`${PAGE.path}/`);
    expect(within(row).queryByText('Folder')).toBeNull();
  });

  test('an asset row is classified as an asset, not a folder', () => {
    renderMenu([ASSET]);
    const row = optionFor(ASSET);
    expect(row.dataset.mentionKind).toBe('asset');
    expect(within(row).queryByText('Folder')).toBeNull();
  });
});

describe('ComposerMentionMenu — existing behavior preserved', () => {
  test('the selected row is marked active and aria-selected', () => {
    renderMenu([PAGE, FOLDER], 1);
    expect(optionFor(PAGE).getAttribute('aria-selected')).toBe('false');
    const folderRow = optionFor(FOLDER);
    expect(folderRow.getAttribute('aria-selected')).toBe('true');
    expect(folderRow.dataset.selected).toBe('true');
  });

  test('each row still renders an icon glyph', () => {
    renderMenu([PAGE, FOLDER, ASSET]);
    for (const item of [PAGE, FOLDER, ASSET]) {
      expect(optionFor(item).querySelector('svg')).not.toBeNull();
    }
  });

  test('the empty state shows the no-matches copy', () => {
    renderWithI18n(
      <ComposerMentionMenu items={[]} query="zzz" selectedIndex={0} onSelect={() => {}} />,
    );
    expect(screen.getByText('No matching docs')).toBeDefined();
  });
});

describe('ComposerMentionMenu — listbox accessibility', () => {
  test('the listbox carries an accessible name', () => {
    renderMenu([PAGE, FOLDER]);
    const listbox = screen.getByRole('listbox');
    expect(listbox.getAttribute('aria-label')).toBe('Doc mention suggestions');
  });

  test('each option carries a stable, listbox-scoped id', () => {
    renderMenu([PAGE, FOLDER, ASSET]);
    const listbox = screen.getByRole('listbox');
    const listboxId = listbox.id;
    expect(listboxId).not.toBe('');
    const options = screen.getAllByRole('option');
    options.forEach((opt, idx) => {
      expect(opt.id).toBe(`${listboxId}-option-${idx}`);
    });
  });

  test('the sr-only live region announces the SELECTED item and tracks selectedIndex', () => {
    const items = [PAGE, FOLDER, ASSET];
    const { container, rerender } = renderMenu(items, 1);
    const live = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect.assert(live instanceof HTMLElement);
    expect(live.checkVisibility({ visibilityProperty: true })).toBe(true);
    expect(live.getBoundingClientRect().width).toBeLessThanOrEqual(1);
    expect(live.getBoundingClientRect().height).toBeLessThanOrEqual(1);
    expect(live.textContent).toBe(FOLDER.title);

    rerender(menu(items, 2));
    expect(live.textContent).toBe(ASSET.title);
  });
});

describe('ComposerMentionMenu — fetch error state', () => {
  test('renders a distinct aria-live retry hint instead of the empty state', () => {
    renderWithI18n(
      <ComposerMentionMenu items={[]} query="" selectedIndex={0} onSelect={() => {}} error />,
    );
    const hint = screen.getByText("Couldn't load docs — type @ again to retry");
    expect(hint).toBeDefined();
    expect(hint.getAttribute('aria-live')).toBe('assertive');
    expect(screen.queryByText('Type to find a doc')).toBeNull();
  });
});
