/**
 * Exercises `render` under the jsdom substrate (precedent #no-new-jsdom-tests).
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { expectVisualClassTokens } from '@/test-utils/visual-contract';
import { EditorBreadcrumb } from './EditorBreadcrumb';

describe('EditorBreadcrumb (Tier-3 mount)', () => {
  afterEach(() => {
    cleanup();
  });

  test('renders nothing for a null docName', () => {
    const { container } = render(<EditorBreadcrumb docName={null} />);
    expect(container.firstChild).toBeNull();
  });

  test('renders nothing for a project-root docName (no folder prefix)', () => {
    const { container } = render(<EditorBreadcrumb docName="notes" />);
    expect(container.firstChild).toBeNull();
  });

  test('optionally renders the active document as the current breadcrumb page', () => {
    render(<EditorBreadcrumb docName="meetings/2026/notes" includeCurrentPage />);

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const pages = [...nav.querySelectorAll('[data-slot="breadcrumb-page"]')];
    expect(pages.map((page) => page.textContent)).toEqual(['meetings', '2026', 'notes']);
    expect(pages[0]?.getAttribute('aria-current')).toBeNull();
    expect(pages[1]?.getAttribute('aria-current')).toBeNull();
    expect(pages[2]?.getAttribute('aria-current')).toBe('page');
    expectVisualClassTokens(nav.querySelector('[data-slot="breadcrumb-list"]')?.className, [
      'text-sm',
    ]);
    expectVisualClassTokens(pages[2]?.className, ['font-medium', 'text-foreground']);
  });

  test('a folder or page name with a bidi override shows escaped, collapsed segments included', () => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    render(
      <EditorBreadcrumb
        docName={`a${rlo}1/b${rlo}2/c${rlo}3/d${rlo}4/notes${rlo}y`}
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
    render(<EditorBreadcrumb docName="notes" includeCurrentPage />);

    const currentPage = screen
      .getByRole('navigation', { name: /breadcrumb/i })
      .querySelector('[data-slot="breadcrumb-page"]');
    expect(currentPage?.textContent).toBe('notes');
    expect(currentPage?.getAttribute('aria-current')).toBe('page');
  });

  test('renders folder segments with chevron separators for a nested docName', () => {
    render(<EditorBreadcrumb docName="meetings/2026/q1/notes" />);

    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    expect(nav).toBeTruthy();
    expectVisualClassTokens(nav.className, ['min-w-0']);

    const itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(itemEls.length).toBe(3);
    expect(itemEls[0]?.textContent).toBe('meetings');
    expect(itemEls[1]?.textContent).toBe('2026');
    expect(itemEls[2]?.textContent).toBe('q1');

    const separatorEls = nav.querySelectorAll('li[data-slot="breadcrumb-separator"]');
    expect(separatorEls.length).toBe(2);

    const list = nav.querySelector('ol[data-slot="breadcrumb-list"]');
    expect(list?.firstElementChild?.getAttribute('data-slot')).toBe('breadcrumb-item');
    expectVisualClassTokens(list?.className, ['text-xs', 'overflow-hidden']);
  });

  test('renders the basename folder for a one-deep docName', () => {
    render(<EditorBreadcrumb docName="meetings/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(itemEls.length).toBe(1);
    expect(itemEls[0]?.textContent).toBe('meetings');
    const separatorEls = nav.querySelectorAll('li[data-slot="breadcrumb-separator"]');
    expect(separatorEls.length).toBe(0);
  });

  test('exposes the full segment text via title for truncation reveal', () => {
    render(<EditorBreadcrumb docName="a-very-long-folder-name/another-folder/some-doc" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const itemEls = Array.from(
      nav.querySelectorAll<HTMLLIElement>('li[data-slot="breadcrumb-item"]'),
    );
    const titleHosts = itemEls.map((li) => li.querySelector('[data-slot="breadcrumb-page"]'));
    expect(titleHosts[0]?.getAttribute('title')).toBe('a-very-long-folder-name');
    expect(titleHosts[1]?.getAttribute('title')).toBe('another-folder');
  });

  test('deep paths collapse middle segments into an accessible ellipsis', () => {
    render(<EditorBreadcrumb docName="one/two/three/four/five/six/notes" />);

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

  test('reactivity: changing docName re-renders with new segments', () => {
    const { rerender } = render(<EditorBreadcrumb docName="alpha/notes" />);
    let nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    let itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(Array.from(itemEls).map((li) => li.textContent)).toEqual(['alpha']);

    rerender(<EditorBreadcrumb docName="beta/gamma/notes" />);
    nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    itemEls = nav.querySelectorAll('li[data-slot="breadcrumb-item"]');
    expect(Array.from(itemEls).map((li) => li.textContent)).toEqual(['beta', 'gamma']);

    rerender(<EditorBreadcrumb docName="notes" />);
    expect(screen.queryByRole('navigation', { name: /breadcrumb/i })).toBeNull();
  });

  test('emits no click/hover handlers — breadcrumb is pure display', () => {
    render(<EditorBreadcrumb docName="meetings/notes" />);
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
    render(<EditorBreadcrumb docName="meetings/2026/q1/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const pages = nav.querySelectorAll('[data-slot="breadcrumb-page"]');
    expect(pages.length).toBe(3);
    for (const span of pages) {
      expect(span.getAttribute('aria-current')).toBeNull();
    }
  });

  test('folder segments take their direction from the folder name', () => {
    render(<EditorBreadcrumb docName="meetings/2026/q1/notes" />);
    const nav = screen.getByRole('navigation', { name: /breadcrumb/i });
    const segments = [...nav.querySelectorAll('[data-slot="breadcrumb-page"]')];
    expect(segments.length).toBe(3);
    for (const segment of segments) {
      const isolated = segment.querySelector('bdi');
      expect(isolated?.textContent).toBe(segment.textContent);
    }
  });
});
