import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const pageList = pageListDouble({ assetPaths: new Set() });
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');
const { getDescriptor } = await import('../registry');

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function advancedSwitch(
  component: string,
  values: Record<string, unknown>,
  switchName: string,
) {
  const onChange = vi.fn();
  renderWithI18n(
    <PropPanel descriptor={getDescriptor(component)} values={values} onChange={onChange} />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
  const control = await vi.waitFor(() => screen.getByRole('switch', { name: switchName }));
  return { control, onChange };
}

describe('Properties switches for props the source leaves out', () => {
  test('a collapsible Callout without defaultOpen shows Default Open on, as it renders', async () => {
    const { control } = await advancedSwitch('Callout', { collapsible: true }, 'Default Open');
    expect(control.getAttribute('aria-checked')).toBe('true');
  });

  test('a Callout with defaultOpen={false} shows Default Open off', async () => {
    const { control } = await advancedSwitch(
      'Callout',
      { collapsible: true, defaultOpen: false },
      'Default Open',
    );
    expect(control.getAttribute('aria-checked')).toBe('false');
  });

  test.each(['audio', 'video'])(
    '%s without controls shows Controls on, as it plays',
    async (component) => {
      const { control } = await advancedSwitch(
        component,
        { src: 'https://media.example.invalid/harvest-walk' },
        'Controls',
      );
      expect(control.getAttribute('aria-checked')).toBe('true');
    },
  );

  test('turning off a switch shown on by default writes false', async () => {
    const { control, onChange } = await advancedSwitch(
      'Callout',
      { collapsible: true },
      'Default Open',
    );
    await userEvent.click(control);
    expect(onChange).toHaveBeenCalledWith('defaultOpen', false);
  });
});
