import { cleanup, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DateWidget, NumberWidget, TextWidget } from './PropertyWidgets';

function WithOtherButton({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <Button type="button">Elsewhere</Button>
    </>
  );
}

const leaveField = () => userEvent.click(page.getByRole('button', { name: 'Elsewhere' }));

afterEach(() => {
  cleanup();
});

describe('a property field that you leave without a change', () => {
  test('a number field shows the number that arrived while it had the focus, and saves nothing', async () => {
    const commits: number[] = [];
    const field = (value: number) => (
      <WithOtherButton>
        <NumberWidget keyName="count" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field(1));
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.click(input);
    view.rerender(field(2));
    await leaveField();

    await expect.element(input).toHaveValue(2);
    expect(commits).toEqual([]);
  });

  test('a date field shows the date that arrived while it had the focus, and saves nothing', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <WithOtherButton>
        <DateWidget keyName="due" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field('2026-01-05'));
    const input = page.getByRole('textbox', { name: 'due value' });
    await userEvent.click(input);
    view.rerender(field('2026-02-07'));
    await leaveField();

    await expect.element(input).toHaveValue('Feb 7, 2026');
    expect(commits).toEqual([]);
  });
});

describe('a property field that you change', () => {
  test('a number changed back to its value at focus time is saved', async () => {
    const commits: number[] = [];
    const field = (value: number) => (
      <WithOtherButton>
        <NumberWidget keyName="count" value={value} onCommit={(next) => commits.push(next)} />
      </WithOtherButton>
    );
    const view = renderWithI18n(field(0));
    const input = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.fill(input, '5');
    view.rerender(field(5));
    await userEvent.fill(input, '0');
    await leaveField();

    expect(commits).toEqual([0]);
  });

  test('a text field stays open while someone else changes its value to a link', async () => {
    const commits: string[] = [];
    const field = (value: string) => (
      <TextWidget keyName="site" value={value} onCommit={(next) => commits.push(next)} />
    );
    const view = renderWithI18n(field('first draft'));
    const textarea = page.getByRole('textbox', { name: 'site value' });
    await userEvent.fill(textarea, 'my notes');
    view.rerender(field('https://example.com'));

    await expect.element(textarea).toHaveFocus();
    await expect.element(textarea).toHaveValue('my notes');
    await userEvent.keyboard('{Enter}');
    expect(commits).toEqual(['my notes']);
  });

  test.each([
    { reportedBy: 'isComposing', event: { isComposing: true } },
    { reportedBy: 'keyCode 229', event: { keyCode: 229 } },
  ])(
    'Enter that picks a character in an input method ($reportedBy) keeps the text field open',
    async ({ event }) => {
      const commits: string[] = [];
      renderWithI18n(
        <TextWidget keyName="memo" value="memo" onCommit={(next) => commits.push(next)} />,
      );
      const textarea = page.getByRole('textbox', { name: 'memo value' });
      await userEvent.fill(textarea, 'メモ');
      fireEvent.keyDown(textarea.element(), { key: 'Enter', ...event });

      await expect.element(textarea).toHaveFocus();
      expect(commits).toEqual([]);
    },
  );

  test('Enter in an empty number or date field of a new property submits no value', async () => {
    const submitted: unknown[] = [];
    const commits: unknown[] = [];
    renderWithI18n(
      <>
        <NumberWidget
          keyName="count"
          value={0}
          onCommit={(next) => commits.push(next)}
          onSubmit={(next) => submitted.push(next)}
        />
        <DateWidget
          keyName="due"
          value="2026-01-05"
          onCommit={(next) => commits.push(next)}
          onSubmit={(next) => submitted.push(next)}
        />
      </>,
    );
    const number = page.getByRole('spinbutton', { name: 'count value' });
    await userEvent.fill(number, '');
    await userEvent.keyboard('{Enter}');
    const date = page.getByRole('textbox', { name: 'due value' });
    await userEvent.fill(date, '');
    await userEvent.keyboard('{Enter}');

    expect(submitted).toEqual([null, null]);
    expect(commits).toEqual([]);
  });

  test('Enter with key code 229 in an edited date field keeps the field open', async () => {
    const commits: string[] = [];
    renderWithI18n(
      <DateWidget keyName="due" value="2026-01-05" onCommit={(next) => commits.push(next)} />,
    );
    const input = page.getByRole('textbox', { name: 'due value' });
    await userEvent.fill(input, 'Feb 7, 2026');
    fireEvent.keyDown(input.element(), { key: 'Enter', keyCode: 229 });

    await expect.element(input).toHaveFocus();
    expect(commits).toEqual([]);
  });
});
