import { screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../tests/foundation/theme-contrast.test-helper';
import { EditorBreadcrumb } from './EditorBreadcrumb';

withAppStylesheet();

describe.each([
  {
    name: 'folder',
    props: { documentPath: 'Guides/Examples/Charlie.md' },
    labels: ['Guides', 'Examples'],
  },
  {
    name: 'filename',
    props: {
      documentPath: 'Guides/Examples/Charlie.md',
      includeCurrentPage: true,
      emphasizeCurrentPage: false,
      showFolders: false,
    },
    labels: ['Charlie'],
  },
])('EditorBreadcrumb $name contrast', ({ name, props, labels }) => {
  test.each(THEMES)('keeps text readable and secondary in the %s theme', async (theme) => {
    applyTheme(theme);
    const { container } = renderWithI18n(
      <div className="bg-background p-4 text-foreground">
        <h1>Document title</h1>
        <EditorBreadcrumb {...props} />
      </div>,
    );
    const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    const title = textMeasurement(screen.getByRole('heading'));

    for (const label of labels) {
      const element = within(breadcrumb).getByText(label);
      const measurement = textMeasurement(element);
      const report = await colorContrastOf(element);
      const evidence = JSON.stringify({ theme, name, label, measurement, title, report });

      console.info(evidence);
      expect.soft(measurement.ratio, evidence).toBeGreaterThanOrEqual(4.5);
      expect.soft(measurement.ratio, evidence).toBeLessThan(title.ratio);
      expect.soft(report.checked, evidence).toHaveLength(1);
      expect.soft(report.failing, evidence).toEqual([]);
      expect.soft(report.undetermined, evidence).toEqual([]);
    }

    await page.screenshot({
      element: container,
      path: `test-results/breadcrumb-${name}-${theme}.png`,
    });
  });
});

describe('EditorBreadcrumb emphasized current page contrast', () => {
  test.each(THEMES)('keeps the emphasized current page readable in the %s theme', async (theme) => {
    applyTheme(theme);
    renderWithI18n(
      <div className="bg-background p-4 text-foreground">
        <EditorBreadcrumb documentPath="Guides/Examples/Charlie.md" includeCurrentPage />
      </div>,
    );
    const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    const current = within(breadcrumb).getByText('Charlie');
    expect(current.closest('[aria-current="page"]')).not.toBeNull();
    const measurement = textMeasurement(current);
    const report = await colorContrastOf(current);
    const evidence = JSON.stringify({ theme, measurement, report });

    expect.soft(measurement.ratio, evidence).toBeGreaterThanOrEqual(4.5);
    expect.soft(report.checked, evidence).toHaveLength(1);
    expect.soft(report.failing, evidence).toEqual([]);
    expect.soft(report.undetermined, evidence).toEqual([]);
  });
});

describe('EditorBreadcrumb collapsed path contrast', () => {
  test.each(THEMES)(
    'keeps the omitted-folders cue at least 3:1 against its background in the %s theme',
    async (theme) => {
      applyTheme(theme);
      const { container } = renderWithI18n(
        <div className="bg-background p-4 text-foreground">
          <EditorBreadcrumb documentPath="alpha/beta/gamma/delta/epsilon/zeta/long-path" />
        </div>,
      );
      const breadcrumb = screen.getByRole('navigation', { name: 'breadcrumb' });
      const cue = within(breadcrumb).getByTitle('beta / gamma / delta').querySelector('svg');
      if (!cue) throw new Error('Collapsed breadcrumb rendered no omission glyph');
      const stroke = getComputedStyle(cue).stroke;
      const measurement = textMeasurement(cue);
      const evidence = JSON.stringify({ theme, stroke, measurement });

      console.info(evidence);
      expect.soft(stroke, evidence).toBe(measurement.foreground);
      expect.soft(measurement.ratio, evidence).toBeGreaterThanOrEqual(3);

      await page.screenshot({
        element: container,
        path: `test-results/breadcrumb-collapsed-${theme}.png`,
      });
    },
  );
});

describe('EditorBreadcrumb path display', () => {
  test('renders nothing for a null documentPath', () => {
    const { container } = renderWithI18n(<EditorBreadcrumb documentPath={null} />);
    expect(container.firstChild).toBeNull();
  });

  test('renders nothing for a project-root documentPath (no folder prefix)', () => {
    const { container } = renderWithI18n(<EditorBreadcrumb documentPath="notes" />);
    expect(container.firstChild).toBeNull();
  });

  test('optionally renders the active document as the current breadcrumb page', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="meetings/2026/notes" includeCurrentPage />);

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const pages = [...nav.querySelectorAll('[data-slot="breadcrumb-page"]')];
    expect(pages.map((page) => page.textContent)).toEqual(['meetings', '2026', 'notes']);
    expect(pages[0]?.getAttribute('aria-current')).toBeNull();
    expect(pages[1]?.getAttribute('aria-current')).toBeNull();
    expect(pages[2]?.getAttribute('aria-current')).toBe('page');
    const folder = within(nav).getByText('2026');
    const current = within(nav).getByText('notes');
    expect(Number(getComputedStyle(current).fontWeight)).toBeGreaterThan(
      Number(getComputedStyle(folder).fontWeight),
    );
    expect(getComputedStyle(current).color).not.toBe(getComputedStyle(folder).color);
  });

  test('a folder or page name with a bidi override shows escaped, collapsed segments included', () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    renderWithI18n(
      <EditorBreadcrumb
        documentPath={`a${rlo}1/b${rlo}2/c${rlo}3/d${rlo}4/notes${rlo}y`}
        includeCurrentPage
      />,
    );

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const pages = [...nav.querySelectorAll('[data-slot="breadcrumb-page"]')];
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)?.textContent).toBe(`notes${shown}y`);
    expect(pages.at(-1)?.getAttribute('title')).toBe(`notes${shown}y`);
    expect(pages[0]?.textContent).toBe(`a${shown}1`);
    expect(nav.textContent).toContain(`b${shown}2`);
    expect(nav.textContent).not.toContain(rlo);
  });

  test('renders a root-level document when the current page is requested', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="notes" includeCurrentPage />);

    const currentPage = screen
      .getByRole('navigation', { name: /breadcrumb/i })
      .querySelector('[data-slot="breadcrumb-page"]');
    expect(currentPage?.textContent).toBe('notes');
    expect(currentPage?.getAttribute('aria-current')).toBe('page');
  });

  test('renders folder segments with chevron separators for a nested documentPath', () => {
    renderWithI18n(
      <div className="flex">
        <EditorBreadcrumb documentPath="meetings/2026/q1/notes" />
      </div>,
    );

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    expect(nav).toBeTruthy();
    expect(getComputedStyle(nav).minWidth).toBe('0px');

    const itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(itemEls.length).toBe(3);
    expect(itemEls[0]?.textContent).toBe('meetings');
    expect(itemEls[1]?.textContent).toBe('2026');
    expect(itemEls[2]?.textContent).toBe('q1');

    const separatorEls = nav.querySelectorAll('li[data-slot="breadcrumb-separator"]');
    expect(separatorEls.length).toBe(2);

    const list = within(nav).getByRole('list');
    expect(list.firstElementChild?.getAttribute('data-slot')).toBe('breadcrumb-item');
    expect(getComputedStyle(list).overflowX).toBe('hidden');
  });

  test('renders the basename folder for a one-deep documentPath', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="meetings/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(itemEls.length).toBe(1);
    expect(itemEls[0]?.textContent).toBe('meetings');
    const separatorEls = nav.querySelectorAll('li[data-slot="breadcrumb-separator"]');
    expect(separatorEls.length).toBe(0);
  });

  test('exposes the full segment text via title for truncation reveal', () => {
    renderWithI18n(
      <EditorBreadcrumb documentPath="a-very-long-folder-name/another-folder/some-doc" />,
    );
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const itemEls = Array.from(
      nav.querySelectorAll<HTMLLIElement>('li[data-slot="breadcrumb-item"]'),
    );
    const titleHosts = itemEls.map((li) => li.querySelector('[data-slot="breadcrumb-page"]'));
    expect(titleHosts[0]?.getAttribute('title')).toBe('a-very-long-folder-name');
    expect(titleHosts[1]?.getAttribute('title')).toBe('another-folder');
  });

  test('deep paths collapse middle segments into an accessible ellipsis', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="one/two/three/four/five/six/notes" />);

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const itemEls = Array.from(
      nav.querySelectorAll<HTMLLIElement>('li[data-slot="breadcrumb-item"]'),
    );
    expect(itemEls.map((li) => li.textContent)).toEqual([
      'one',
      'two / three / four',
      'five',
      'six',
    ]);

    const ellipsis = itemEls[1];
    expect(ellipsis?.querySelector('[aria-hidden="true"]')?.getAttribute('title')).toBe(
      'two / three / four',
    );
    expect(ellipsis?.querySelector('.sr-only')?.textContent).toBe('two / three / four');
  });

  test('reactivity: changing documentPath re-renders with new segments', () => {
    const { rerender } = renderWithI18n(<EditorBreadcrumb documentPath="alpha/notes" />);
    let nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    let itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(Array.from(itemEls).map((li) => li.textContent)).toEqual(['alpha']);

    rerender(<EditorBreadcrumb documentPath="beta/gamma/notes" />);
    nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(Array.from(itemEls).map((li) => li.textContent)).toEqual(['beta', 'gamma']);

    rerender(<EditorBreadcrumb documentPath="notes" />);
    expect(screen.queryByRole('navigation', { name: /breadcrumb/i })).toBeNull();
  });

  test('emits no click/hover handlers — breadcrumb is pure display', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="meetings/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    expect(nav.tagName.toLowerCase()).toBe('nav');
    for (const li of nav.querySelectorAll('li[data-slot="breadcrumb-item"]')) {
      expect(li.tagName.toLowerCase()).toBe('li');
    }
    for (const span of nav.querySelectorAll('[data-slot="breadcrumb-page"]')) {
      expect(span.tagName.toLowerCase()).toBe('span');
      expect(span.getAttribute('href')).toBeNull();
      expect(span.getAttribute('role')).toBeNull();
    }
  });

  test('folder segments do not carry aria-current="page" — only the current page should', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="meetings/2026/q1/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const pages = nav.querySelectorAll('[data-slot="breadcrumb-page"]');
    expect(pages.length).toBe(3);
    for (const span of pages) {
      expect(span.getAttribute('aria-current')).toBeNull();
    }
  });

  test('folder segments take their direction from the folder name', () => {
    renderWithI18n(<EditorBreadcrumb documentPath="meetings/עברית/q1/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const segments = [...nav.querySelectorAll('[data-slot="breadcrumb-page"]')];
    const names = segments.map((segment) => segment.querySelector('bdi') ?? expect.unreachable());
    expect(names.map((name) => name.textContent)).toEqual(['meetings', 'עברית', 'q1']);
    expect(names.map((name) => getComputedStyle(name).direction)).toEqual(['ltr', 'rtl', 'ltr']);
  });
});
