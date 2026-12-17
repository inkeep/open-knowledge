import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { type ComponentProps, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from './link-path-suggestions';

afterEach(cleanup);

function LinkDialog({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const [value, setValue] = useState('/');
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Edit markdown link</DialogTitle>
        <LinkPathSuggestionInput
          aria-label="Link target"
          value={value}
          pages={new Set(Array.from({ length: 12 }, (_, index) => `docs/${index}`))}
          folderPaths={new Set()}
          loading={false}
          onValueChange={setValue}
          onSuggestionSelect={(suggestion) => setValue(suggestion.path)}
        />
      </DialogContent>
    </Dialog>
  );
}

describe('LinkPathSuggestionInput inside a modal dialog', () => {
  test('a suggestion clicked in the portaled list fills the field and the dialog stays open', async () => {
    const onOpenChange = vi.fn();
    renderWithI18n(<LinkDialog onOpenChange={onOpenChange} />);
    const dialog = await screen.findByRole('dialog', { name: 'Edit markdown link' });
    const field = within(dialog).getByRole('combobox', { name: 'Link target' });
    await userEvent.click(field);
    const listbox = await screen.findByRole('listbox', { name: 'Path suggestions' });
    expect(dialog.contains(listbox)).toBe(false);

    await userEvent.click(within(listbox).getByRole('option', { name: '/docs/5 Page' }));

    await vi.waitFor(() => expect(field).toHaveValue('docs/5'));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Edit markdown link' })).toBeVisible();
  });
});

const pages = new Set(['docs/install', 'guides/bun', 'guides/intro']);
const folderPaths = new Set(['docs', 'guides']);

function Harness({
  initialValue,
  loading = false,
  harnessPages = pages,
  harnessFolderPaths = folderPaths,
  onSelect,
  onKeyDown,
}: {
  initialValue: string;
  loading?: boolean;
  harnessPages?: Set<string>;
  harnessFolderPaths?: Set<string>;
  onSelect?: (suggestion: LinkPathSuggestion) => void;
  onKeyDown?: ComponentProps<typeof LinkPathSuggestionInput>['onKeyDown'];
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <LinkPathSuggestionInput
      aria-label="Link target"
      value={value}
      pages={harnessPages}
      folderPaths={harnessFolderPaths}
      loading={loading}
      onValueChange={setValue}
      onKeyDown={onKeyDown}
      onSuggestionSelect={(suggestion) => {
        onSelect?.(suggestion);
        setValue(suggestion.path);
      }}
    />
  );
}

function focusLinkTarget() {
  const input = screen.getByRole<HTMLInputElement>('combobox', { name: 'Link target' });
  act(() => input.focus());
  expect(input).toHaveFocus();
  return input;
}

describe('LinkPathSuggestionInput', () => {
  withAppStylesheet();

  test('opens project path suggestions when empty input has focus', () => {
    renderWithI18n(<Harness initialValue="" />);

    focusLinkTarget();

    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
    expect(screen.getByRole('option', { name: '/docs/install Page' })).toBeDefined();
    expect(screen.getByTitle('/docs/install')).toBeDefined();
  });

  test('opens project path suggestions when slash input has focus', () => {
    renderWithI18n(<Harness initialValue="/guides" />);

    focusLinkTarget();

    const listbox = screen.getByRole('listbox', { name: 'Path suggestions' });
    expect(listbox.parentElement).toBe(document.body);
    expect(screen.getByRole('option', { name: '/guides Folder' })).toBeDefined();
    expect(screen.getByRole('option', { name: '/guides/bun Page' })).toBeDefined();
    expect(screen.getByRole('option', { name: '/guides/intro Page' })).toBeDefined();
  });

  test('opens suggestions for a bare name and lists the matching page', () => {
    renderWithI18n(<Harness initialValue="install" />);

    focusLinkTarget();

    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
    expect(screen.getByRole('option', { name: '/docs/install Page' })).toBeDefined();
  });

  test('does not open the panel while typing an external URL', () => {
    renderWithI18n(<Harness initialValue="https://example.com" />);

    focusLinkTarget();

    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
  });

  test('does not open the panel for a protocol-relative or scheme URL', () => {
    renderWithI18n(<Harness initialValue="//example.com" />);

    focusLinkTarget();

    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
  });

  test('does not open the panel for a bare in-doc anchor', () => {
    renderWithI18n(<Harness initialValue="#section" />);

    focusLinkTarget();

    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
  });

  test('stays silent for a bare name with no match — no empty-state flash', () => {
    renderWithI18n(<Harness initialValue="zzz-no-such-page" />);

    focusLinkTarget();

    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('shows an empty state for slash input with no matching paths', () => {
    renderWithI18n(
      <Harness initialValue="/" harnessPages={new Set()} harnessFolderPaths={new Set()} />,
    );

    focusLinkTarget();

    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
    expect(screen.getByRole('status').textContent).toBe('No matching paths');
  });

  test('shows loading state for slash input while paths load', () => {
    renderWithI18n(
      <Harness initialValue="/" loading harnessPages={new Set()} harnessFolderPaths={new Set()} />,
    );

    focusLinkTarget();

    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
    expect(screen.getByRole('status').textContent).toBe('Loading paths…');
  });

  test('selects the highlighted suggestion before the caller handles Enter', async () => {
    const selected: LinkPathSuggestion[] = [];
    const parentKeyDown = vi.fn();
    renderWithI18n(
      <Harness
        initialValue="/bun"
        onKeyDown={parentKeyDown}
        onSelect={(suggestion) => selected.push(suggestion)}
      />,
    );

    const input = focusLinkTarget();
    await userEvent.keyboard('{Enter}');

    expect(selected).toEqual([{ kind: 'page', path: 'guides/bun' }]);
    expect(input.value).toBe('guides/bun');
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  test('selects clicked suggestions from the portaled listbox', async () => {
    const selected: LinkPathSuggestion[] = [];
    renderWithI18n(
      <Harness initialValue="/docs" onSelect={(suggestion) => selected.push(suggestion)} />,
    );

    focusLinkTarget();
    await page.getByRole('option', { name: '/docs/install Page' }).click();

    expect(selected).toEqual([{ kind: 'page', path: 'docs/install' }]);
  });

  test('keeps scroll gestures inside the portaled listbox', () => {
    let wheelEvents = 0;
    let touchMoveEvents = 0;
    renderWithI18n(
      <div
        onWheel={() => {
          wheelEvents += 1;
        }}
        onTouchMove={() => {
          touchMoveEvents += 1;
        }}
      >
        <Harness initialValue="/" />
      </div>,
    );

    const input = focusLinkTarget();
    fireEvent.wheel(input);
    fireEvent.touchMove(input);
    expect(wheelEvents).toBe(1);
    expect(touchMoveEvents).toBe(1);

    const listbox = screen.getByRole('listbox', { name: 'Path suggestions' });
    fireEvent.wheel(listbox);
    fireEvent.touchMove(listbox);

    expect(wheelEvents).toBe(1);
    expect(touchMoveEvents).toBe(1);
  });

  test('typing after Escape reopens the suggestion panel', async () => {
    renderWithI18n(<Harness initialValue="/guides" />);

    const input = focusLinkTarget();
    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
    expect(input.getAttribute('aria-expanded')).toBe('false');

    await page.getByRole('combobox', { name: 'Link target' }).fill('/guide');

    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
  });

  test('Escape dismisses empty-input suggestions and typing reopens them', async () => {
    renderWithI18n(<Harness initialValue="" />);

    focusLinkTarget();
    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();

    await page.getByRole('combobox', { name: 'Link target' }).fill('/');
    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();
  });

  test('after Escape dismisses the panel, keys reach the parent onKeyDown', async () => {
    const seen: string[] = [];
    renderWithI18n(
      <LinkPathSuggestionInput
        aria-label="Link target"
        value=""
        pages={pages}
        folderPaths={folderPaths}
        onValueChange={() => {}}
        onKeyDown={(event) => seen.push(event.key)}
      />,
    );

    focusLinkTarget();
    expect(screen.getByRole('listbox', { name: 'Path suggestions' })).toBeDefined();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox', { name: 'Path suggestions' })).toBeNull();
    expect(seen).toEqual([]);

    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{Enter}');
    expect(seen).toEqual(['Escape', 'Enter']);
  });

  test('ArrowDown and ArrowUp update the active option', async () => {
    renderWithI18n(<Harness initialValue="/guides" />);

    const input = focusLinkTarget();
    let options = screen.getAllByRole('option');
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    await userEvent.keyboard('{ArrowDown}');
    options = screen.getAllByRole('option');
    expect(options[1].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);

    await userEvent.keyboard('{ArrowUp}');
    options = screen.getAllByRole('option');
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
  });

  test('keyboard navigation scrolls the active option into view', async () => {
    const manyPages = new Set(Array.from({ length: 12 }, (_, index) => `guides/${index}`));
    renderWithI18n(
      <Harness initialValue="/guides" harnessPages={manyPages} harnessFolderPaths={new Set()} />,
    );

    const input = focusLinkTarget();
    const listbox = screen.getByRole('listbox', { name: 'Path suggestions' });
    const options = within(listbox).getAllByRole('option');
    const last = options[options.length - 1];
    expect(options.length).toBeGreaterThan(1);
    await waitFor(() =>
      expect(last.getBoundingClientRect().top).toBeGreaterThan(
        listbox.getBoundingClientRect().bottom,
      ),
    );

    await userEvent.keyboard('{ArrowDown}'.repeat(options.length - 1));
    await waitFor(() => {
      expect(input.getAttribute('aria-activedescendant')).toBe(last.id);
      expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        listbox.getBoundingClientRect().bottom,
      );
    });
  });

  test('Enter selects the navigated suggestion', async () => {
    const selected: LinkPathSuggestion[] = [];
    renderWithI18n(
      <Harness initialValue="/guides" onSelect={(suggestion) => selected.push(suggestion)} />,
    );

    const input = focusLinkTarget();
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');

    expect(selected).toEqual([{ kind: 'page', path: 'guides/bun' }]);
    expect(input.value).toBe('guides/bun');
  });
});
