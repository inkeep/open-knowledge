import { screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import type { WikiLinkSuggestionItem } from '../extensions/wiki-link-suggestion';
import { WikiLinkSuggestionMenu } from './WikiLinkSuggestionMenu';

withAppStylesheet();

const LONG = 'specs/2026-06-22-some-very-long-feature-name-with-a-wrapped-path';

const PAGE: WikiLinkSuggestionItem = { kind: 'page', documentPath: `${LONG}/SPEC`, title: 'SPEC' };
const ASSET: WikiLinkSuggestionItem = {
  kind: 'asset',
  target: `/${LONG}/diagram.png`,
  path: `${LONG}/diagram.png`,
  title: 'diagram.png',
};
const ANCHOR: WikiLinkSuggestionItem = {
  kind: 'anchor',
  documentPath: 'notes',
  level: 2,
  text: 'A heading',
  slug: 'a-heading',
};

function renderMenu(items: WikiLinkSuggestionItem[], selectedIndex = 0) {
  return renderWithI18n(
    <WikiLinkSuggestionMenu
      items={items}
      query=""
      selectedIndex={selectedIndex}
      onSelect={() => {}}
    />,
  );
}

async function expectWrappedPath(path: string) {
  const row = within(screen.getByRole('option'));
  const label = row.getByText(path, { exact: true });
  await document.fonts.ready;
  expect(label).toBeVisible();
  expect(getComputedStyle(label).webkitLineClamp).toBe('2');

  const range = new Range();
  range.selectNodeContents(label);
  const lines = [...range.getClientRects()];
  expect(new Set(lines.map((line) => line.top)).size).toBe(2);
  const box = label.getBoundingClientRect();
  for (const line of lines) {
    expect(line.right).toBeLessThanOrEqual(box.right + 1);
    expect(line.bottom).toBeLessThanOrEqual(box.bottom + 1);
  }
}

describe('WikiLinkSuggestionMenu — link visibility', () => {
  test('a page row renders its full documentPath when it differs from the title', async () => {
    renderMenu([PAGE]);
    await expectWrappedPath(PAGE.documentPath);
  });

  test('an asset row wraps its full path', async () => {
    renderMenu([ASSET]);
    await expectWrappedPath(ASSET.path);
  });

  test('a create row renders the would-be filename without single-line truncation', async () => {
    const create: WikiLinkSuggestionItem = {
      kind: 'create',
      documentPath: `${LONG}/new-doc`,
      title: 'new doc',
      actionLabel: 'Insert unresolved link "new doc"',
    };
    renderMenu([create]);
    await expectWrappedPath(`${create.documentPath}.md`);
  });
});

describe('WikiLinkSuggestionMenu — same-stem pages', () => {
  const PLAN_MD: WikiLinkSuggestionItem = { kind: 'page', documentPath: 'plan.md', title: 'Plan' };
  const PLAN_MDX: WikiLinkSuggestionItem = {
    kind: 'page',
    documentPath: 'plan.mdx',
    title: 'Plan',
  };

  test('pages that share a title show their full file names', () => {
    renderMenu([PLAN_MD, PLAN_MDX]);
    const [first, second] = screen.getAllByRole('option');
    expect(within(first as HTMLElement).getByText('plan.md', { exact: true })).toBeVisible();
    expect(within(second as HTMLElement).getByText('plan.mdx', { exact: true })).toBeVisible();
  });

  test('selecting one of them announces its file name', () => {
    renderMenu([PLAN_MD, PLAN_MDX], 1);
    const live = document.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(live?.textContent).toBe('plan.mdx');
  });
});

describe('WikiLinkSuggestionMenu — existing behavior preserved', () => {
  test('the selected option is aria-selected and data-selected', () => {
    renderMenu([PAGE, ASSET], 1);
    const options = screen.getAllByRole('option');
    expect(options[0]?.getAttribute('aria-selected')).toBe('false');
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options[1]?.getAttribute('data-selected')).toBe('true');
  });

  test('non-anchor rows render an icon glyph', () => {
    renderMenu([PAGE, ASSET]);
    for (const option of screen.getAllByRole('option')) {
      expect(option.querySelector('svg')).not.toBeNull();
    }
  });

  test('an anchor row still renders its H{level} badge and heading text', () => {
    renderMenu([ANCHOR]);
    const option = screen.getByRole('option');
    expect(option.textContent).toContain('H2');
    expect(option.textContent).toContain('A heading');
  });

  test('the empty state surfaces the no-pages copy', () => {
    renderWithI18n(
      <WikiLinkSuggestionMenu items={[]} query="" selectedIndex={0} onSelect={() => {}} />,
    );
    expect(screen.getByText('No pages found')).toBeDefined();
  });
});
