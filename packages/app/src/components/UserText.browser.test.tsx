import { render, screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { UserText } from './UserText';

describe('UserText', () => {
  test('renders the string in an element that takes its direction from the text', () => {
    render(
      <div dir="rtl">
        <UserText data-testid="subject">notes.md</UserText>
      </div>,
    );

    const rendered = screen.getByTestId('subject');
    const style = getComputedStyle(rendered);
    expect(rendered.textContent).toBe('notes.md');
    expect(style.direction).toBe('ltr');
    expect(style.unicodeBidi).toBe('isolate');
  });

  test('takes a right-to-left direction from right-to-left text inside a left-to-right page', () => {
    render(
      <div dir="ltr">
        <UserText data-testid="subject">ملاحظات.md</UserText>
      </div>,
    );

    expect(getComputedStyle(screen.getByTestId('subject')).direction).toBe('rtl');
  });

  test('carries layout classes, so it can replace the span that held the string', () => {
    render(
      <UserText className="min-w-0 truncate" data-testid="subject">
        a-very-long-document-name.md
      </UserText>,
    );

    const { classList } = screen.getByTestId('subject');
    expect(classList).toContain('min-w-0');
    expect(classList).toContain('truncate');
  });

  test('isolates markup-bearing content as one string', () => {
    render(
      <UserText data-testid="subject">
        <mark>quarterly</mark>-report.md
      </UserText>,
    );

    const rendered = screen.getByTestId('subject');
    expect(rendered.tagName).toBe('BDI');
    expect(rendered.textContent).toBe('quarterly-report.md');
    expect(within(rendered).getByText('quarterly').tagName).toBe('MARK');
  });
});
