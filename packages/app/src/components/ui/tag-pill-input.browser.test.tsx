import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { EMAIL_LIST_PARSING } from '@/lib/email-list';
import { pasteText, tagPillEntries } from '@/test-utils/chip-fields.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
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

interface RenderInputProps {
  value?: string[];
  onChange?: (next: string[]) => void;
  grammar?: 'free-text' | 'frontmatter-tag';
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  entryProblems?: ReadonlyMap<string, string>;
}

function renderInput(props: RenderInputProps = {}) {
  const view = renderWithI18n(
    <TooltipProvider>
      <TagPillInput value={[]} onChange={() => {}} {...props} />
    </TooltipProvider>,
  );
  const input = view.getByRole('textbox');
  if (!(input instanceof HTMLInputElement)) throw new Error('Expected a tag input');
  return { ...view, input };
}

describe('TagPillInput — render-side invalid pill flagging', () => {
  test('seed of mixed valid + invalid pills flags only the invalid ones', () => {
    const { container } = renderInput({
      value: ['showcase', '2026', 'has spaces', 'proj/team'],
    });
    const invalid = container.querySelectorAll('[data-tag-invalid="true"]');
    expect(invalid).toHaveLength(1);
    const texts = Array.from(invalid).map((el) => el.textContent ?? '');
    expect(texts.some((t) => t.includes('2026'))).toBe(false);
    expect(texts.some((t) => t.includes('has spaces'))).toBe(true);
  });

  test('hovering a seeded invalid tag explains the grammar', async () => {
    renderInput({ value: ['bad!'] });
    const label = page.getByRole('button', { name: 'Edit bad!' });

    await userEvent.hover(label);

    await expect
      .element(page.getByRole('tooltip'))
      .toMatchTextContent('Tags must start with a letter');
    expect(screen.getByRole('button', { name: 'Edit bad!' })).toHaveAccessibleDescription(
      expect.stringContaining('Tags must start with a letter'),
    );
  });

  test('a valid tag offers the edit hint with no grammar description', () => {
    renderInput({ value: ['showcase'] });
    const label = screen.getByRole('button', { name: 'Edit showcase' });
    expect(label).toHaveAttribute('title', 'Double-click to edit');
    expect(label).not.toHaveAttribute('aria-describedby');
  });
});

describe('TagPillInput — input-side grammar gate', () => {
  test('Enter on invalid input does not commit; draft + role="alert" helper appear', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad!' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('bad!');
    expect(input.getAttribute('data-tag-invalid')).toBe('true');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const alert = container.querySelector('[data-testid="tag-pill-input-error"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('Tags must start with a letter');
  });

  test('Enter, comma and Tab during IME composition do not commit', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'にほんご' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: ',', isComposing: true });
    fireEvent.keyDown(input, { key: 'Tab', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('にほんご');
    fireEvent.change(input, { target: { value: '日本語' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['日本語']);
  });

  test('Enter on valid input commits + clears draft + clears any prior rejection state', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'showcase' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual(['showcase']);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('comma, Tab, and blur commit non-empty drafts while empty comma is swallowed', async () => {
    const onChange = vi.fn();
    const { input } = renderInput({ onChange });
    await act(async () => {
      await userEvent.click(page.getByRole('textbox'));
      await userEvent.keyboard(',');
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: 'comma-tag' } });
    await act(async () => {
      await userEvent.keyboard(',');
    });
    expect(onChange).toHaveBeenLastCalledWith(['comma-tag']);
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: 'tab-tag' } });
    await act(async () => {
      await userEvent.keyboard('{Tab}');
    });
    expect(onChange).toHaveBeenLastCalledWith(['tab-tag']);
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: 'blur-tag' } });
    act(() => input.blur());
    expect(onChange).toHaveBeenLastCalledWith(['blur-tag']);
  });

  test('Backspace on an empty draft removes the last pill', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ value: ['alpha', 'beta'], onChange });
    const input = container.querySelector('input') as HTMLInputElement;

    fireEvent.keyDown(input, { key: 'Backspace' });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual(['alpha']);
  });

  test('Enter on a digit-leading tag like a year (2026) commits', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2026' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual(['2026']);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('typing clears rejection state for the next commit attempt', () => {
    const { container } = renderInput();
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad!' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(input, { target: { value: 'bad!x' } });
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('Escape clears rejection without committing', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad!' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(0);
  });

  test('input strips leading `#` before commit (Obsidian-shape paste tolerance)', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '#showcase' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual(['showcase']);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('post-normalize dedup catches `#`x vs x (no double commit)', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ value: ['showcase'], onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '#showcase' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('duplicate tag silently dedupes (no commit, no rejection state)', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ value: ['showcase'], onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'showcase' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });
});

describe('TagPillInput — free-text grammar', () => {
  function renderFreeText(props: RenderInputProps = {}) {
    return renderInput({ ...props, grammar: 'free-text' });
  }

  test('commits values the tag grammar rejects, verbatim — no leading-# strip', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderFreeText({ onChange });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '## Summary' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual(['## Summary']);
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  test('never flags seeded pills as invalid (no tag-grammar styling)', () => {
    const { container } = renderFreeText({ value: ['## Summary', '*', 'has spaces'] });
    expect(container.querySelectorAll('[data-tag-invalid="true"]')).toHaveLength(0);
  });

  test('still trims, drops empty drafts, and dedupes', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderFreeText({ value: ['*'], onChange });
    const input = container.querySelector('input') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(0);

    fireEvent.change(input, { target: { value: '*' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(0);
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '  ## Details  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['*', '## Details']);
  });
});

describe('TagPillInput — a11y id wiring (regression: PR #1288 review findings)', () => {
  test('grammar-hint id is derived from the caller-supplied `id` prop (per-instance unique)', () => {
    const { container } = renderInput({ id: 'my-tags-field' });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad!' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const alert = container.querySelector('[data-testid="tag-pill-input-error"]');
    expect(alert?.id).toBe('my-tags-field-grammar-hint');
  });

  test('two TagPillInputs on the same page get distinct grammar-hint ids (no static collision)', () => {
    const { container } = renderWithI18n(
      <TooltipProvider>
        <TagPillInput id="left" value={[]} onChange={() => {}} />
        <TagPillInput id="right" value={[]} onChange={() => {}} />
      </TooltipProvider>,
    );
    const [leftInput, rightInput] = container.querySelectorAll('input');
    fireEvent.change(leftInput as HTMLInputElement, { target: { value: 'bad!' } });
    fireEvent.keyDown(leftInput as HTMLInputElement, { key: 'Enter' });
    fireEvent.change(rightInput as HTMLInputElement, { target: { value: 'has spaces' } });
    fireEvent.keyDown(rightInput as HTMLInputElement, { key: 'Enter' });
    const alerts = container.querySelectorAll('[data-testid="tag-pill-input-error"]');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.id).toBe('left-grammar-hint');
    expect(alerts[1]?.id).toBe('right-grammar-hint');
  });

  test('aria-describedby MERGES the caller id with the grammar-hint id (does not clobber)', () => {
    const { container } = renderInput({
      id: 'my-field',
      'aria-describedby': 'my-field-rhf-error',
    });
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'bad!' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const describedby = input.getAttribute('aria-describedby') ?? '';
    const ids = describedby.split(/\s+/).filter(Boolean);
    expect(ids).toContain('my-field-grammar-hint');
    expect(ids).toContain('my-field-rhf-error');
  });

  test('aria-describedby with no rejection just forwards the caller-supplied id', () => {
    const { container } = renderInput({
      id: 'my-field',
      'aria-describedby': 'my-field-rhf-error',
    });
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('aria-describedby')).toBe('my-field-rhf-error');
  });

  test('aria-describedby with neither rejection nor caller id is undefined (no empty string)', () => {
    const { container } = renderInput();
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('aria-describedby')).toBeNull();
  });

  test('remove buttons include the tag value in their accessible names', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderInput({ value: ['showcase', 'docs'], onChange });

    fireEvent.click(
      container.querySelector('button[aria-label="Remove docs"]') as HTMLButtonElement,
    );

    expect(onChange).toHaveBeenCalledWith(['showcase']);
  });

  test('forwards id, ref, aria-describedby, and aria-invalid to the focusable input and wrapper state', () => {
    const inputRef = createRef<HTMLInputElement>();
    const { container } = renderWithI18n(
      <TooltipProvider>
        <TagPillInput
          value={[]}
          onChange={() => {}}
          id="frontmatter-tags"
          ref={inputRef}
          aria-describedby="frontmatter-tags-error"
          aria-invalid="true"
        />
      </TooltipProvider>,
    );

    const input = container.querySelector('input') as HTMLInputElement;
    const wrapper = container.querySelector('[data-slot="tag-pill-input"]');
    expect(input.id).toBe('frontmatter-tags');
    expect(inputRef.current).toBe(input);
    expect(input.getAttribute('aria-describedby')).toBe('frontmatter-tags-error');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(wrapper?.getAttribute('aria-invalid')).toBe('true');
  });
});

describe('TagPillInput — pills read as authored', () => {
  withAppStylesheet();

  test('pills display glob entries with their original letter case', () => {
    renderInput({ value: ['blog/**'], grammar: 'free-text' });
    const label = screen.getByRole('button', { name: 'Edit blog/**' });
    expect(label).toHaveTextContent('blog/**');
    expect(getComputedStyle(label).textTransform).toBe('none');
  });
});

describe('TagPillInput — per-entry problems', () => {
  function renderWithProblems(problems: [string, string][], value: string[]) {
    return renderInput({ value, grammar: 'free-text', entryProblems: new Map(problems) });
  }

  test('flags only the entry named by a problem', () => {
    const { container } = renderWithProblems(
      [['specs/**', 'matches no docs in this project']],
      ['docs/**', 'specs/**'],
    );
    const flagged = container.querySelectorAll('[data-tag-problem="true"]');
    expect(flagged).toHaveLength(1);
    expect(flagged[0]?.textContent).toContain('specs/**');
  });

  test('free-text entries are not flagged by the tag grammar (problems are the only source)', () => {
    const { container } = renderWithProblems([], ['## Summary']);
    expect(container.querySelectorAll('[data-tag-invalid="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-tag-problem="true"]')).toHaveLength(0);
  });

  test('double-clicking a flagged entry lifts it into the input for correction', () => {
    const { container } = renderWithProblems(
      [['specs/**', 'matches no docs in this project']],
      ['specs/**'],
    );
    const editButton = [...container.querySelectorAll('[data-slot="tag-pill-input"] button')].find(
      (el) => el.textContent === 'specs/**',
    ) as HTMLElement;
    fireEvent.doubleClick(editButton);
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('specs/**');
    expect(document.activeElement).toBe(input);
  });

  test('the tooltip on a flagged entry reports the problem detail on keyboard focus', async () => {
    const { input } = renderWithProblems(
      [['specs/**', 'matches no docs in this project']],
      ['specs/**'],
    );
    const remove = screen.getByRole('button', { name: 'Remove specs/**' });
    act(() => input.focus());
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(remove).toHaveFocus();

    await expect
      .element(page.getByRole('tooltip'))
      .toHaveTextContent('matches no docs in this project');
  });

  test('a flagged entry drops the native edit title so tooltips do not compete', () => {
    const { container } = renderWithProblems(
      [['specs/**', 'matches no docs in this project']],
      ['docs/**', 'specs/**'],
    );
    const buttons = [...container.querySelectorAll('[data-slot="tag-pill-input"] button')];
    const flaggedEdit = buttons.find((el) => el.textContent === 'specs/**') as HTMLElement;
    const okEdit = buttons.find((el) => el.textContent === 'docs/**') as HTMLElement;
    expect(flaggedEdit.getAttribute('title')).toBeNull();
    expect(okEdit.getAttribute('title')).toBe('Double-click to edit');
  });
});

describe('TagPillInput — double-click to edit', () => {
  function renderEditable(value: string[], onChange = vi.fn<(next: string[]) => void>()) {
    const view = renderInput({ value, onChange, grammar: 'free-text' });
    const label = (text: string) => view.getByRole('button', { name: `Edit ${text}` });
    return { ...view, onChange, label };
  }

  test('lifts the entry into the input and takes it off the row', () => {
    const { input, label, container } = renderEditable(['blog', 'docs/**']);
    fireEvent.doubleClick(label('blog'));
    expect(input.value).toBe('blog');
    expect(container.textContent).not.toMatch(/blog(?!\/)/);
    expect(document.activeElement).toBe(input);
  });

  test('commits in place so the entry keeps its position', () => {
    const { input, label, onChange } = renderEditable(['blog', '!blog/drafts/**', 'docs/**']);
    fireEvent.doubleClick(label('blog'));
    fireEvent.change(input, { target: { value: 'blog/**' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['blog/**', '!blog/drafts/**', 'docs/**']);
  });

  test('Escape abandons the edit and restores the entry untouched', async () => {
    const { input, onChange } = renderEditable(['blog']);
    const edit = page.getByRole('button', { name: 'Edit blog' });
    await act(async () => {
      await userEvent.dblClick(edit);
    });
    expect(input).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Edit blog' })).toBeNull();

    await act(async () => {
      await userEvent.fill(page.getByRole('textbox'), 'blo');
      await userEvent.keyboard('{Escape}');
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    expect(screen.getByRole('button', { name: 'Edit blog' })).toBeInTheDocument();
  });

  test('clearing the text and committing deletes the entry', () => {
    const { input, label, onChange } = renderEditable(['blog', 'docs/**']);
    fireEvent.doubleClick(label('blog'));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['docs/**']);
  });

  test('Backspace on an emptied edit box does not also eat the previous entry', () => {
    const { input, label, onChange } = renderEditable(['blog', 'docs/**']);
    fireEvent.doubleClick(label('docs/**'));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).not.toHaveBeenCalled();
  });

  test('blur commits the edit', () => {
    const { input, label, onChange } = renderEditable(['blog']);
    fireEvent.doubleClick(label('blog'));
    fireEvent.change(input, { target: { value: 'blog/**' } });
    act(() => input.blur());
    expect(onChange).toHaveBeenCalledWith(['blog/**']);
  });

  test('blur on an emptied edit box deletes the entry', () => {
    const { input, label, onChange } = renderEditable(['blog', 'docs/**']);
    fireEvent.doubleClick(label('blog'));
    fireEvent.change(input, { target: { value: '' } });
    act(() => input.blur());
    expect(onChange).toHaveBeenCalledWith(['docs/**']);
  });

  test('editing an entry into another entry collapses the pair', () => {
    const { input, label, onChange } = renderEditable(['blog', 'docs/**']);
    fireEvent.doubleClick(label('blog'));
    fireEvent.change(input, { target: { value: 'docs/**' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['docs/**']);
  });

  test('a draft in flight is committed rather than dropped when a pill is double-clicked', () => {
    const { input, label, onChange } = renderEditable(['blog']);
    fireEvent.change(input, { target: { value: 'specs/**' } });
    fireEvent.doubleClick(label('blog'));
    expect(onChange).toHaveBeenCalledWith(['blog', 'specs/**']);
    expect(input.value).toBe('blog');
  });

  test('ArrowLeft then Enter reaches the same edit from the keyboard', () => {
    const { input } = renderEditable(['blog', 'docs/**']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('blog');
    expect(document.activeElement).toBe(input);
  });

  test('Space activates the edit on a highlighted entry (keyboard parity with Enter)', () => {
    const { input } = renderEditable(['blog', 'docs/**']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: ' ' });
    expect(input.value).toBe('blog');
    expect(document.activeElement).toBe(input);
  });

  test('the pill label carries an accessible name naming the action', () => {
    const { label } = renderEditable(['blog']);
    expect(label('blog').getAttribute('aria-label')).toBe('Edit blog');
  });

  test('double-click is inert while disabled', () => {
    const { container } = renderWithI18n(
      <TooltipProvider>
        <TagPillInput value={['blog']} onChange={() => {}} grammar="free-text" disabled />
      </TooltipProvider>,
    );
    const label = container.querySelector('[data-slot="badge"] button') as HTMLElement;
    fireEvent.doubleClick(label);
    expect((container.querySelector('input') as HTMLInputElement).value).toBe('');
  });
});

describe('TagPillInput — roving highlight', () => {
  function renderRoving(value: string[], onChange = vi.fn<(next: string[]) => void>()) {
    const view = renderInput({ value, onChange, grammar: 'free-text', id: 'globs' });
    const highlighted = () => view.container.querySelector('[data-highlighted="true"]');
    return { ...view, onChange, highlighted };
  }

  test('entries are not tab stops — the pill label is removed from the tab order', () => {
    const { container } = renderRoving(['a', 'b', 'c']);
    const labels = [...container.querySelectorAll('[data-slot="badge"] button')].filter(
      (el) => el.textContent !== '',
    );
    expect(labels).toHaveLength(3);
    for (const label of labels) expect(label.getAttribute('tabindex')).toBe('-1');
  });

  test('ArrowLeft at the start of the input highlights the last entry', () => {
    const { input, highlighted } = renderRoving(['a', 'b']);
    expect(highlighted()).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()?.textContent).toContain('b');
  });

  test('ArrowLeft does not leave the text while the caret is mid-draft', () => {
    const { input, highlighted } = renderRoving(['a']);
    fireEvent.change(input, { target: { value: 'draft' } });
    input.setSelectionRange(3, 3);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()).toBeNull();
  });

  test('Left and Right walk the highlight, and Right past the end returns to the input', () => {
    const { input, highlighted } = renderRoving(['a', 'b', 'c']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()?.textContent).toContain('c');
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()?.textContent).toContain('b');
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(highlighted()?.textContent).toContain('c');
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(highlighted()).toBeNull();
  });

  test('Home and End jump the highlight to the ends', () => {
    const { input, highlighted } = renderRoving(['a', 'b', 'c']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'Home' });
    expect(highlighted()?.textContent).toContain('a');
    fireEvent.keyDown(input, { key: 'End' });
    expect(highlighted()?.textContent).toContain('c');
  });

  test('the highlight is reported through aria-activedescendant', () => {
    const { input, highlighted } = renderRoving(['a', 'b']);
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(input.getAttribute('aria-activedescendant')).toBe(highlighted()?.id);
  });

  test('Backspace removes the highlighted entry and steps backward', () => {
    const { input, onChange, highlighted } = renderRoving(['a', 'b', 'c']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledWith(['a', 'c']);
    expect(highlighted()?.textContent).toContain('a');
  });

  test('Delete removes the highlighted entry and steps forward', () => {
    const { input, onChange, highlighted } = renderRoving(['a', 'b', 'c']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'Delete' });
    expect(onChange).toHaveBeenCalledWith(['a', 'c']);
    expect(highlighted()?.textContent).toContain('c');
  });

  test('Backspace with nothing highlighted still removes the last entry', () => {
    const { input, onChange } = renderRoving(['a', 'b']);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledWith(['a']);
  });

  test('Escape and typing both drop the highlight', () => {
    const { input, highlighted } = renderRoving(['a', 'b']);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(highlighted()).toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()).not.toBeNull();
    fireEvent.change(input, { target: { value: 'x' } });
    expect(highlighted()).toBeNull();
  });

  test('no highlight is reachable in an empty list', () => {
    const { input, highlighted } = renderRoving([]);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()).toBeNull();
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
  });
});

describe('TagPillInput — abandoning an edit', () => {
  test('a blur that fails the grammar gate returns the entry to the row', () => {
    const onChange = vi.fn<(next: string[]) => void>();
    const { container } = renderWithI18n(
      <TooltipProvider>
        <TagPillInput value={['keeper']} onChange={onChange} />
      </TooltipProvider>,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    const label = [...container.querySelectorAll('[data-slot="badge"] button')].find(
      (el) => el.textContent === 'keeper',
    ) as HTMLElement;

    fireEvent.doubleClick(label);
    expect(input.value).toBe('keeper');
    fireEvent.change(input, { target: { value: 'has spaces' } });
    act(() => input.blur());

    expect(onChange).not.toHaveBeenCalled();
    expect(container.textContent).toContain('keeper');
  });

  test('Escape with only a highlight active keeps the typed draft', () => {
    const { input, highlighted } = (() => {
      const result = renderWithI18n(
        <TooltipProvider>
          <TagPillInput value={['a', 'b']} onChange={() => {}} grammar="free-text" />
        </TooltipProvider>,
      );
      const el = result.container.querySelector('input') as HTMLInputElement;
      return {
        input: el,
        highlighted: () => result.container.querySelector('[data-highlighted="true"]'),
      };
    })();

    fireEvent.change(input, { target: { value: 'spec' } });
    input.setSelectionRange(0, 0);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(highlighted()).not.toBeNull();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(highlighted()).toBeNull();
    expect(input.value).toBe('spec');
  });
});
