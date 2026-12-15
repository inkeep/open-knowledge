import { HocuspocusProvider } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';

const SOURCE = '---\ntitle: Page\nmeta:\n  version: 1\n---\n';

const providers: HocuspocusProvider[] = [];

afterEach(() => {
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
});

function renderPanelWith(source: string) {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1',
    name: `cleared-value-${crypto.randomUUID()}`,
    autoConnect: false,
  });
  providers.push(provider);
  const ytext = provider.document.getText('source');
  provider.document.transact(() => ytext.insert(0, source));
  renderWithI18n(
    <TooltipProvider>
      <PropertyProvider>
        <PropertyPanel provider={provider} />
      </PropertyProvider>
    </TooltipProvider>,
  );
  return () => readFmMap(ytext.toString());
}

async function openAddRow(form: 'panel' | 'nested', parent = 'meta') {
  const trigger =
    form === 'panel'
      ? await screen.findByTestId('add-property-trigger')
      : await vi.waitFor(() => {
          const found = document.querySelector<HTMLButtonElement>(
            `button[data-testid="object-widget-add-trigger"][data-key="${parent}"]`,
          );
          if (!found) throw new Error(`no add trigger for ${parent}`);
          return found;
        });
  await userEvent.click(trigger);
}

function addRow(index = 0) {
  return page.getByTestId('add-property-row').nth(index);
}

async function startDraft(
  form: 'panel' | 'nested',
  typeLabel: string,
  role: 'spinbutton' | 'textbox',
) {
  await openAddRow(form);
  const name = page.getByRole('textbox', { name: 'New property name', exact: true });
  await userEvent.type(name, 'due');
  await userEvent.click(page.getByRole('button', { name: '__add__ type: Text. Click to change.' }));
  await userEvent.click(page.getByRole('menuitemradio', { name: typeLabel }));
  await expect.element(name).toHaveFocus();
  const value = page.getByRole(role, { name: '__add__ value', exact: true });
  await userEvent.clear(value);
  await expect.element(value).toHaveFocus();
  return { name, value };
}

function describedText(element: Element): string | null {
  const ids = element.getAttribute('aria-describedby')?.split(' ') ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ') || null;
}

const cases = [
  ['panel', 'Number', 'spinbutton', '0', 0],
  ['nested', 'Number', 'spinbutton', '0', 0],
  ['panel', 'Date', 'textbox', '2026-12-01', '2026-12-01'],
  ['nested', 'Date', 'textbox', '2026-12-01', '2026-12-01'],
] as const;

describe('a new property whose value you clear', () => {
  test.each(cases)(
    'in the %s form, a cleared %s stays empty and marks the value field until a value is typed',
    async (form, typeLabel, role, typed, saved) => {
      const fileMap = renderPanelWith(SOURCE);
      const before = fileMap();
      const { name, value } = await startDraft(form, typeLabel, role);
      await userEvent.keyboard('{Enter}');

      await expect.element(page.getByText('Value is required')).toBeVisible();
      await expect.element(value).toHaveAttribute('aria-invalid', 'true');
      await expect.element(name).not.toHaveAttribute('aria-invalid');

      await userEvent.click(name);
      await expect.element(value).toHaveValue(role === 'spinbutton' ? null : '');
      await expect.element(page.getByTestId('add-property-commit')).toBeDisabled();
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByText('Value is required')).toBeVisible();
      expect(fileMap()).toEqual(before);

      await userEvent.type(value, typed);
      await userEvent.click(name);
      await expect.element(page.getByText('Value is required')).not.toBeInTheDocument();
      await expect.element(value).not.toHaveAttribute('aria-invalid');
      await expect.element(page.getByTestId('add-property-commit')).toBeEnabled();
      await userEvent.keyboard('{Enter}');
      const added = form === 'panel' ? { due: saved } : { meta: { version: 1, due: saved } };
      await vi.waitFor(() => expect(fileMap()).toEqual({ ...before, ...added }));
    },
  );

  test.each(['panel', 'nested'] as const)(
    'in the %s form, a date cleared and left at once stays empty',
    async (form) => {
      const fileMap = renderPanelWith(SOURCE);
      const before = fileMap();
      const { name, value } = await startDraft(form, 'Date', 'textbox');

      await userEvent.click(name);

      await expect.element(value).toHaveValue('');
      await expect.element(page.getByTestId('add-property-commit')).toBeDisabled();
      expect(fileMap()).toEqual(before);
    },
  );
});

describe('the error of a new property', () => {
  test('two open nested forms each point to their own error', async () => {
    renderPanelWith('---\ntitle: Page\nmeta:\n  version: 1\nmore:\n  owner: Dima\n---\n');

    await openAddRow('nested', 'meta');
    await userEvent.type(addRow(0).getByRole('textbox', { name: 'New property name' }), 'version');
    await userEvent.type(addRow(0).getByRole('textbox', { name: '__add__ value' }), 'x');
    await userEvent.keyboard('{Enter}');
    await expect.element(addRow(0).getByText('Property "version" already exists')).toBeVisible();

    await openAddRow('nested', 'more');
    const second = addRow(1);
    await userEvent.type(second.getByRole('textbox', { name: 'New property name' }), 'due');
    await userEvent.click(
      second.getByRole('button', { name: '__add__ type: Text. Click to change.' }),
    );
    const typePicker = page.getByTestId('type-picker-menu');
    await expect.element(typePicker).toBeVisible();
    const popup = typePicker.element();
    popup.style.animationPlayState = 'paused';
    await userEvent.click(page.getByRole('menuitemradio', { name: 'Number' }));
    await expect.element(typePicker).toHaveAttribute('data-closed');
    const closingAnimations = popup.getAnimations();
    expect(closingAnimations).not.toHaveLength(0);
    const value = second.getByRole('spinbutton', { name: '__add__ value' });
    await expect.element(value).toBeVisible();
    value.element().addEventListener(
      'focus',
      () => {
        for (const animation of closingAnimations) animation.finish();
      },
      { once: true },
    );
    await userEvent.clear(value);
    await expect.element(typePicker).not.toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await expect.element(second.getByText('Value is required')).toBeVisible();

    expect(
      describedText(addRow(0).getByRole('textbox', { name: 'New property name' }).element()),
    ).toBe('Property "version" already exists');
    expect(describedText(value.element())).toBe('Value is required');
  });

  test('an empty list marks its entry field', async () => {
    renderPanelWith(SOURCE);
    await openAddRow('panel');
    const name = page.getByRole('textbox', { name: 'New property name', exact: true });
    await userEvent.type(name, 'labels');
    await userEvent.click(
      page.getByRole('button', { name: '__add__ type: Text. Click to change.' }),
    );
    await userEvent.click(page.getByRole('menuitemradio', { name: 'List' }));
    await expect.element(name).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    const entry = page.getByRole('textbox', { name: '__add__ value', exact: true });
    await expect.element(page.getByText('Value is required')).toBeVisible();
    await expect.element(entry).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(entry.element())).toBe('Value is required');
    await expect.element(name).not.toHaveAttribute('aria-invalid');
  });
});
