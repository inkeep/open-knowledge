import { render } from '@testing-library/react';
import { useState } from 'react';
import { assert, describe, expect, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from './combobox';

const LANGUAGES = ['English', 'Vietnamese'];

function ChipsHarness() {
  const anchor = useComboboxAnchor();
  const [selected, setSelected] = useState(['English']);
  return (
    <Combobox multiple items={LANGUAGES} value={selected} onValueChange={setSelected}>
      <ComboboxChips ref={anchor}>
        <ComboboxValue>
          {selected.map((language) => (
            <ComboboxChip key={language} removeLabel={`Remove ${language}`}>
              {language}
            </ComboboxChip>
          ))}
        </ComboboxValue>
        <ComboboxChipsInput aria-label="Languages" />
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxEmpty>No languages found.</ComboboxEmpty>
        <ComboboxList>
          {(language: string) => (
            <ComboboxItem key={language} value={language}>
              {language}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

withAppStylesheet();

describe('Combobox chips', () => {
  test('the popup opens and closes without motion when reduced motion is requested', async ({
    onTestFinished,
  }) => {
    const media = cdp();
    onTestFinished(async () => {
      await media.send('Emulation.setEmulatedMedia', { features: [] });
    });
    const popupMotion: string[] = [];
    const recordPopupMotion = (event: Event) => {
      if (event.target instanceof HTMLElement && event.target.dataset.slot === 'combobox-content') {
        popupMotion.push(event.type);
      }
    };
    for (const type of ['animationstart', 'transitionrun']) {
      document.addEventListener(type, recordPopupMotion, true);
      onTestFinished(() => document.removeEventListener(type, recordPopupMotion, true));
    }
    await media.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    render(<ChipsHarness />);
    const input = page.getByRole('combobox', { name: 'Languages' });
    const listbox = page.getByRole('listbox');
    await input.click();
    await expect.element(listbox).toBeVisible();
    await expect.poll(() => popupMotion).toContain('animationstart');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(listbox).not.toBeInTheDocument();

    await media.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    popupMotion.length = 0;

    await input.click();
    await expect.element(listbox).toBeVisible();
    const popup = document.querySelector('[data-slot="combobox-content"]');
    assert(popup instanceof HTMLElement);
    await expect.poll(() => popup.hasAttribute('data-starting-style')).toBe(false);
    expect(popup.style.transition).toBe('');
    const style = getComputedStyle(popup);
    expect(style.animationName).toBe('none');
    expect(style.transitionDuration).toBe('0s');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(listbox).not.toBeInTheDocument();
    expect(popupMotion).toEqual([]);
  });

  test('selecting and removing chips updates the selected options', async () => {
    render(<ChipsHarness />);
    const input = page.getByRole('combobox', { name: 'Languages' });
    const vietnamese = page.getByRole('option', { name: 'Vietnamese' });
    await input.click();
    await vietnamese.click();
    const remove = page.getByRole('button', { name: 'Remove Vietnamese' });
    await expect.element(vietnamese).toHaveAttribute('aria-selected', 'true');

    await remove.click();

    await expect.element(remove).not.toBeInTheDocument();
    await expect
      .element(page.getByRole('option', { name: 'English' }))
      .toHaveAttribute('aria-selected', 'true');
    await expect.element(vietnamese).toHaveAttribute('aria-selected', 'false');
  });
});
