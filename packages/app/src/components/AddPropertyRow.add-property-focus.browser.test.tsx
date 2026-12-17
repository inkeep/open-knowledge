import type { FrontmatterType, FrontmatterValue } from '@inkeep/openknowledge-core';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { type AddDraft, AddPropertyRow } from './FrontmatterRow';
import { defaultValueForType } from './PropertyWidgets';

const typeChoices = [
  ['text', 'Text'],
  ['number', 'Number'],
  ['boolean', 'Checkbox'],
  ['date', 'Date'],
  ['list', 'List'],
] satisfies Array<[FrontmatterType, string]>;

const nameInput = page.getByTestId('add-property-name-input');
const addButton = page.getByRole('button', { name: 'Add', exact: true });
const typePicker = page.getByTestId('type-icon-button');

withAppStylesheet();

function PropertyPanelHarness({
  initialDraft,
  onCommit,
}: {
  initialDraft: AddDraft;
  onCommit: (valueOverride?: FrontmatterValue | null) => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <AddPropertyRow
      draft={draft}
      onChangeName={(name) => setDraft((p) => ({ ...p, name, error: null }))}
      onChangeType={(type) => {
        setDraft((p) => ({ ...p, type, value: defaultValueForType(type), error: null }));
      }}
      onChangeValue={(value) => setDraft((p) => ({ ...p, value }))}
      onCommit={onCommit}
      onCancel={() => {}}
    />
  );
}

function renderRow(overrides: Partial<AddDraft> = {}) {
  const onCommit = vi.fn<(valueOverride?: FrontmatterValue | null) => void>();
  renderWithI18n(
    <PropertyPanelHarness
      initialDraft={{ name: '', type: 'text', value: '', error: null, ...overrides }}
      onCommit={onCommit}
    />,
  );
  return onCommit;
}

describe('AddPropertyRow — typing target stays focused after type change (PropertyPanel consumer)', () => {
  test('autoFocus lands on the name input on first mount (sanity)', async () => {
    renderRow();
    await expect.element(nameInput).toHaveFocus();
  });

  test.each(typeChoices)(
    'after picking %s, the next keystrokes reach the name input',
    async (type, label) => {
      renderRow();
      await expect.element(nameInput).toHaveFocus();
      await typePicker.click();
      await page.getByRole('menuitemradio', { name: label, exact: true }).click();

      await expect.element(typePicker).toHaveAttribute('data-type', type);
      await expect.element(nameInput).toHaveFocus();
      await userEvent.keyboard('prop_name');
      await expect.element(nameInput).toHaveValue('prop_name');
    },
  );

  test('focus stays on name input — and partial typing is preserved — when type is changed after partial name entry', async () => {
    renderRow();
    await expect.element(nameInput).toHaveFocus();
    await userEvent.keyboard('my_prop');
    await typePicker.click();
    await page.getByRole('menuitemradio', { name: 'Number', exact: true }).click();

    await expect.element(nameInput).toHaveFocus();
    await expect.element(nameInput).toHaveValue('my_prop');
  });
});

describe('AddPropertyRow — value-channel ADD gates on non-empty name AND value', () => {
  test('disabled with empty name and empty text value (initial mount)', async () => {
    renderRow();
    await expect.element(addButton).toBeDisabled();
  });

  test('still disabled after typing a name when value is empty (text type)', async () => {
    renderRow();
    await expect.element(nameInput).toHaveFocus();
    await userEvent.keyboard('my_prop');
    await expect.element(nameInput).toHaveValue('my_prop');
    await expect.element(addButton).toBeDisabled();
  });

  test('enabled when value is `false` (boolean) — false is a valid stored value', async () => {
    renderRow({ name: 'my_flag', type: 'boolean', value: false });
    await expect.element(addButton).toBeEnabled();
  });

  test('enabled when value is `0` (number) — 0 is a valid stored value', async () => {
    renderRow({ name: 'my_count', type: 'number', value: 0 });
    await expect.element(addButton).toBeEnabled();
  });

  test('Enter in the VALUE field commits the property (text) — no mouse needed', async () => {
    const onCommit = renderRow({ name: 'status' });
    const input = page.getByTestId('text-widget');
    await expect.element(nameInput).toHaveFocus();
    await userEvent.tab();
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('active{Enter}');
    expect(onCommit.mock.calls).toEqual([['active']]);
  });

  test('Enter in the VALUE field commits the property (number) with the typed value', async () => {
    const onCommit = renderRow({ name: 'count', type: 'number', value: 0 });
    const input = page.getByTestId('number-widget');
    await input.fill('42');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([[42]]);
  });

  test('Enter in the VALUE field commits the property (date) with a valid parsed date', async () => {
    const onCommit = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');
    await input.fill('Jan 20, 2026');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([['2026-01-20']]);
  });

  test('Enter in the VALUE field with an INVALID date does not commit (no silent onSubmit(undefined))', async () => {
    const onCommit = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');
    await input.fill('not-a-date');
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue('not-a-date');
    await userEvent.keyboard('{Enter}');
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('Enter-key path bypasses the button gate — consumer must hold the line', async () => {
    const onCommit = renderRow();
    await expect.element(nameInput).toHaveFocus();
    await userEvent.keyboard('my_prop');
    await expect.element(nameInput).toHaveValue('my_prop');
    await expect.element(addButton).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
