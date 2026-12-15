import { cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { expectVisualClassTokens } from '@/test-utils/visual-contract';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from './base-empty';

afterEach(cleanup);

function slot(container: HTMLElement, name: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-slot="${name}"]`);
  if (!found) throw new Error(`no element with data-slot="${name}"`);
  return found;
}

describe('Empty', () => {
  test('renders every part under its own slot, nested as composed', () => {
    const { container } = render(
      <Empty>
        <EmptyMedia variant="icon">
          <svg aria-hidden="true" />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>Nothing here</EmptyTitle>
          <EmptyDescription>Add something to get started.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <span>action</span>
        </EmptyContent>
      </Empty>,
    );

    const root = slot(container, 'empty');
    for (const name of ['empty-icon', 'empty-header', 'empty-title', 'empty-description']) {
      expect(root.contains(slot(container, name))).toBe(true);
    }
    expect(slot(container, 'empty-header').contains(slot(container, 'empty-title'))).toBe(true);
    expect(screen.getByText('Nothing here')).toBeTruthy();
    expect(screen.getByText('Add something to get started.')).toBeTruthy();
  });

  test('caller className composes with the base classes rather than replacing them', () => {
    const { container } = render(<Empty className="h-full gap-8">empty</Empty>);

    expectVisualClassTokens(slot(container, 'empty').getAttribute('class'), [
      'flex-col',
      'items-center',
      'justify-center',
      'h-full',
      'gap-8',
    ]);
  });

  test('conflicting caller utilities win over the base classes', () => {
    const { container } = render(<Empty className="gap-8 p-8">empty</Empty>);

    const className = slot(container, 'empty').getAttribute('class') ?? '';
    expect(className).not.toContain('gap-4');
    expect(className).not.toContain('p-6');
  });

  test('replacing the root padding needs a shorthand, not longhand alone', () => {
    const { container: longhandOnly } = render(<Empty className="px-0 py-8">empty</Empty>);
    expect(slot(longhandOnly, 'empty').getAttribute('class')).toContain('p-6');

    cleanup();

    const { container: withShorthand } = render(<Empty className="p-0 py-8">empty</Empty>);
    const className = slot(withShorthand, 'empty').getAttribute('class') ?? '';
    expect(className).not.toContain('p-6');
    expectVisualClassTokens(className, ['p-0', 'py-8']);
  });

  test('caller props override the primitive defaults, including its own slot', () => {
    render(
      <Empty role="status" aria-label="Nothing to show" data-slot="large-file-editor-state">
        empty
      </Empty>,
    );

    const root = screen.getByRole('status');
    expect(root.getAttribute('data-slot')).toBe('large-file-editor-state');
    expect(root.getAttribute('aria-label')).toBe('Nothing to show');
  });

  test('media records its variant so call sites can target the icon treatment', () => {
    const { container: iconVariant } = render(
      <EmptyMedia variant="icon">
        <svg aria-hidden="true" />
      </EmptyMedia>,
    );
    expect(slot(iconVariant, 'empty-icon').getAttribute('data-variant')).toBe('icon');

    cleanup();

    const { container: defaultVariant } = render(
      <EmptyMedia>
        <svg aria-hidden="true" />
      </EmptyMedia>,
    );
    expect(slot(defaultVariant, 'empty-icon').getAttribute('data-variant')).toBe('default');
  });
});

describe('EmptyTitle', () => {
  test('renders a plain container by default', () => {
    const { container } = render(<EmptyTitle>Nothing here</EmptyTitle>);

    expect(slot(container, 'empty-title').tagName).toBe('DIV');
    expect(screen.queryByRole('heading')).toBeNull();
  });

  test('leaves the text colour to the caller, so a consumer heading keeps its own contrast', () => {
    const { container } = render(<EmptyTitle>Nothing here</EmptyTitle>);

    const tokens = (slot(container, 'empty-title').getAttribute('class') ?? '')
      .split(/\s+/)
      .filter((token) => token.length > 0);

    expect(tokens.toSorted()).toEqual(
      ['font-heading', 'font-medium', 'text-sm', 'tracking-tight'].toSorted(),
    );
  });

  test('a render element keeps the caller element, so a heading stays a heading', () => {
    const { container } = render(<EmptyTitle render={<h2>Nothing here</h2>} />);

    const title = slot(container, 'empty-title');
    expect(title.tagName).toBe('H2');
    expect(screen.getByRole('heading', { name: 'Nothing here' })).toBe(title);
  });

  test('a render element keeps the caller attributes and ref needed to label and focus the title', () => {
    const headingRef = createRef<HTMLHeadingElement>();
    render(
      <EmptyTitle
        render={
          <h2 ref={headingRef} id="empty-title-probe" tabIndex={-1}>
            Nothing here
          </h2>
        }
      />,
    );

    const heading = screen.getByRole('heading', { name: 'Nothing here' });
    expect(heading.id).toBe('empty-title-probe');
    expect(headingRef.current).toBe(heading);
    headingRef.current?.focus();
    expect(document.activeElement).toBe(heading);
  });

  test('a render element still takes the title className, so caller sizing wins', () => {
    const { container } = render(
      <EmptyTitle render={<h2>Nothing here</h2>} className="text-2xl font-light" />,
    );

    const className = slot(container, 'empty-title').getAttribute('class') ?? '';
    expect(className).not.toContain('text-sm');
    expect(className).not.toContain('font-medium');
    expectVisualClassTokens(className, ['text-2xl', 'font-light', 'tracking-tight']);
  });
});
