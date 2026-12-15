import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { HeaderSearchBar } from './HeaderSearchBar';

afterEach(() => {
  cleanup();
});

test('the search bar is one button named Search that opens search when pressed', async () => {
  const onClick = vi.fn();
  renderWithI18n(<HeaderSearchBar onClick={onClick} />);
  const button = screen.getByRole('button', { name: 'Search' });

  expect(screen.getAllByRole('button')).toEqual([button]);
  await userEvent.click(button);
  expect(onClick).toHaveBeenCalledOnce();
});

test('the search bar shows its label and shortcut without reading the shortcut into its name', () => {
  renderWithI18n(<HeaderSearchBar onClick={() => {}} />);
  const button = screen.getByRole('button', { name: 'Search' });

  expect(button).toBeVisible();
  expect(within(button).getByText('Search', { exact: true })).toBeVisible();
  expect(button.querySelector('kbd')).toBeVisible();
  expect(button).toHaveAccessibleName('Search');
});

test('pointing at or focusing the search bar signals intent to search', async () => {
  const onIntent = vi.fn();
  renderWithI18n(
    <>
      <HeaderSearchBar onClick={() => {}} onIntent={onIntent} />
      <a href="#elsewhere">Elsewhere</a>
    </>,
  );
  const button = screen.getByRole('button', { name: 'Search' });

  await userEvent.hover(button);
  expect(onIntent).toHaveBeenCalledTimes(1);

  await userEvent.unhover(button);
  screen.getByRole('link', { name: 'Elsewhere' }).focus();
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  await expect.element(button).toHaveFocus();
  expect(onIntent).toHaveBeenCalledTimes(2);
});

test('the icon-only search is a plain icon button named Search that shows its shortcut on focus and opens search', async () => {
  const onClick = vi.fn();
  renderWithI18n(
    <TooltipProvider>
      <a href="#before">Before</a>
      <HeaderSearchBar onClick={onClick} iconOnly />
    </TooltipProvider>,
  );
  const button = screen.getByRole('button', { name: 'Search' });

  expect(button.textContent).toBe('');
  expect(button.querySelector('kbd')).toBeNull();
  screen.getByRole('link', { name: 'Before' }).focus();
  await userEvent.tab();
  await expect.element(button).toHaveFocus();
  const tooltip = await screen.findByRole('tooltip', { name: /^Search/ });
  expect(tooltip.querySelector('kbd')).not.toBeNull();
  await userEvent.click(button);
  expect(onClick).toHaveBeenCalledOnce();
});

test('in a brain the search bar shows the brain name as written and is named by it', () => {
  const name = 'XML <draft>Notes</draft>';
  renderWithI18n(<HeaderSearchBar onClick={() => {}} brainName={name} />);
  const button = screen.getByRole('button', { name: `Search ${name}` });

  expect(button.textContent).toContain(`Search ${name}`);
  expect(within(button).getByText(name, { exact: true })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
});

test('the search bar announces its keyboard shortcut', () => {
  renderWithI18n(<HeaderSearchBar onClick={() => {}} />);

  expect(screen.getByRole('button', { name: 'Search' })).toHaveAttribute(
    'aria-keyshortcuts',
    expect.stringMatching(/^(Meta|Control)\+K$/),
  );
});

test('the focused search bar keeps focus when it turns into the icon button and back', async () => {
  const view = renderWithI18n(
    <TooltipProvider>
      <HeaderSearchBar onClick={() => {}} brainName="Plans" />
    </TooltipProvider>,
  );
  const button = screen.getByRole('button', { name: 'Search Plans' });
  button.focus();

  view.rerender(
    <TooltipProvider>
      <HeaderSearchBar onClick={() => {}} brainName="Plans" iconOnly />
    </TooltipProvider>,
  );
  await expect.element(button).toHaveFocus();
  expect(button.textContent).toBe('');

  view.rerender(
    <TooltipProvider>
      <HeaderSearchBar onClick={() => {}} brainName="Plans" />
    </TooltipProvider>,
  );
  await expect.element(button).toHaveFocus();
});
