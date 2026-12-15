import { act, cleanup, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { EMAIL_LIST_PARSING } from '@/lib/email-list';
import { pasteText, tagPillEntries } from '@/test-utils/chip-fields.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { TooltipProvider } from './base-tooltip';
import { TagPillInput } from './tag-pill-input';

afterEach(cleanup);

function renderList(
  initial: string[] = [],
  problems: ReadonlyMap<string, string> = new Map(),
): HTMLInputElement {
  function List() {
    const [value, setValue] = useState(initial);
    return (
      <TagPillInput
        value={value}
        onChange={setValue}
        grammar="free-text"
        listParsing={EMAIL_LIST_PARSING}
        entryProblems={problems}
      />
    );
  }
  renderWithI18n(
    <TooltipProvider>
      <List />
    </TooltipProvider>,
  );
  return screen.getByRole<HTMLInputElement>('textbox');
}

function escapesReachingDocument(): string[] {
  const reached: string[] = [];
  const listener = (event: KeyboardEvent) => {
    if (event.key === 'Escape') reached.push(event.key);
  };
  document.addEventListener('keydown', listener);
  onTestFinished(() => document.removeEventListener('keydown', listener));
  return reached;
}

describe('TagPillInput with list parsing', () => {
  test('a comma inside a quoted name stays typed until the entry ends', async () => {
    const field = renderList();
    await userEvent.click(field);
    await userEvent.keyboard('"Lee, Bo" <bo@acme.com>');
    expect(tagPillEntries(field)).toEqual([]);
    expect(field.value).toBe('"Lee, Bo" <bo@acme.com>');

    await userEvent.keyboard(',');

    expect(tagPillEntries(field)).toEqual(['bo@acme.com']);
    expect(field.value).toBe('');
  });

  test('entries already listed are not added again, whatever their case', async () => {
    const field = renderList(['Ana@acme.com']);
    await userEvent.click(field);

    await userEvent.keyboard('ana@acme.com, bo@acme.com,');

    expect(tagPillEntries(field)).toEqual(['Ana@acme.com', 'bo@acme.com']);
  });

  test('a comma typed while editing an entry commits the edit', async () => {
    const field = renderList(['ana@acme.co']);
    await userEvent.dblClick(screen.getByRole('button', { name: 'Edit ana@acme.co' }));

    await userEvent.keyboard('ana@acme.com,');

    expect(tagPillEntries(field)).toEqual(['ana@acme.com']);
    expect(field.value).toBe('');
  });

  test('an edit follows the list rules: a repeat collapses, a list splits in place, and an emptied entry goes', async () => {
    const field = renderList(['ana@acme.com', 'bo@acme.com', 'cy@acme.com']);

    await userEvent.dblClick(screen.getByRole('button', { name: 'Edit bo@acme.com' }));
    await userEvent.keyboard('ANA@acme.com{Enter}');
    expect(tagPillEntries(field)).toEqual(['ana@acme.com', 'cy@acme.com']);

    await userEvent.dblClick(screen.getByRole('button', { name: 'Edit cy@acme.com' }));
    await userEvent.fill(field, 'di@acme.com, ed@acme.com');
    await userEvent.keyboard('{Enter}');
    expect(tagPillEntries(field)).toEqual(['ana@acme.com', 'di@acme.com', 'ed@acme.com']);

    await userEvent.dblClick(screen.getByRole('button', { name: 'Edit ana@acme.com' }));
    await userEvent.fill(field, ' , ');
    await userEvent.keyboard('{Enter}');
    expect(tagPillEntries(field)).toEqual(['di@acme.com', 'ed@acme.com']);
  });

  test('a pasted list clears the highlight, so Backspace then removes the last entry', async () => {
    const field = renderList(['ana@acme.com', 'bo@acme.com']);
    await userEvent.click(field);
    await userEvent.keyboard('{ArrowLeft}');
    expect(field.getAttribute('aria-activedescendant')).not.toBeNull();

    let pastedNatively = true;
    act(() => {
      pastedNatively = pasteText(field, 'cy@acme.com, di@acme.com');
    });
    expect(pastedNatively).toBe(false);

    expect(tagPillEntries(field)).toEqual([
      'ana@acme.com',
      'bo@acme.com',
      'cy@acme.com',
      'di@acme.com',
    ]);
    expect(field.getAttribute('aria-activedescendant')).toBeNull();
    await userEvent.keyboard('{Backspace}');
    expect(tagPillEntries(field)).toEqual(['ana@acme.com', 'bo@acme.com', 'cy@acme.com']);
  });

  test('an Escape that ends an edit or a highlight stays in the field, and the next one leaves it', async () => {
    const field = renderList(['ana@acme.com']);
    const reached = escapesReachingDocument();

    await userEvent.dblClick(screen.getByRole('button', { name: 'Edit ana@acme.com' }));
    await userEvent.keyboard('{Escape}');
    expect(reached).toEqual([]);
    expect(tagPillEntries(field)).toEqual(['ana@acme.com']);

    await userEvent.keyboard('{ArrowLeft}');
    await userEvent.keyboard('{Escape}');
    expect(reached).toEqual([]);

    await userEvent.keyboard('{Escape}');
    expect(reached).toEqual(['Escape']);
    expect(tagPillEntries(field)).toEqual(['ana@acme.com']);
  });

  test('a paste becomes entries only when it is a list, as in the Share dialog', async () => {
    const field = renderList();
    await userEvent.click(field);

    let pastedNatively = false;
    act(() => {
      pastedNatively = pasteText(field, 'ana@acme.com');
    });
    expect(pastedNatively).toBe(true);
    expect(tagPillEntries(field)).toEqual([]);

    act(() => {
      pastedNatively = pasteText(field, 'ana@acme.com\n');
    });
    expect(pastedNatively).toBe(false);
    expect(tagPillEntries(field)).toEqual(['ana@acme.com']);
  });

  test('removing an entry with its Remove button leaves focus in the field', async () => {
    const field = renderList(['ana@acme.com', 'bo@acme.com']);
    await userEvent.click(field);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove bo@acme.com' }));

    await userEvent.keyboard('{Enter}');

    expect(tagPillEntries(field)).toEqual(['ana@acme.com']);
    expect(document.activeElement).toBe(field);
  });

  test("a flagged entry's reason describes both of its buttons", async () => {
    const reason = 'not-an-email is not a valid email address.';
    renderList(['ana@acme.com', 'not-an-email'], new Map([['not-an-email', reason]]));

    expect(screen.getByRole('button', { name: 'Remove not-an-email' })).toHaveAccessibleDescription(
      reason,
    );
    expect(screen.getByRole('button', { name: 'Edit not-an-email' })).toHaveAccessibleDescription(
      reason,
    );
    expect(
      screen.getByRole('button', { name: 'Remove ana@acme.com' }),
    ).not.toHaveAccessibleDescription();
  });

  test('hovering a flagged entry shows its reason in a tooltip, and an entry with no problem shows none', async () => {
    const reason = 'matches no docs in this project';
    renderList(['docs/**', 'specs/**'], new Map([['specs/**', reason]]));
    const shown: string[] = [];
    const observer = new MutationObserver(() => {
      for (const popup of document.querySelectorAll('[data-slot="tooltip-content"]')) {
        const text = popup.textContent ?? '';
        if (!shown.includes(text)) shown.push(text);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    const badgeOf = (entry: string) => {
      const badge = screen
        .getByRole('button', { name: `Edit ${entry}` })
        .closest('[data-slot="badge"], [data-slot="tooltip-trigger"]');
      if (!(badge instanceof HTMLElement)) throw new Error(`${entry} has no badge`);
      return badge;
    };

    await userEvent.hover(badgeOf('specs/**'));
    await expect.element(page.getByRole('tooltip')).toHaveTextContent(reason);
    await userEvent.hover(badgeOf('docs/**'));
    await expect.poll(() => document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    await userEvent.hover(badgeOf('specs/**'));
    await expect.element(page.getByRole('tooltip')).toHaveTextContent(reason);

    expect(shown).toEqual([reason]);
  });
});
