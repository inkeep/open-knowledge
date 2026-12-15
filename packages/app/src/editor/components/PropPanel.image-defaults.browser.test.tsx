import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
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

async function imageProperties(values: Record<string, unknown>) {
  const onChange = vi.fn();
  renderWithI18n(
    <PropPanel descriptor={getDescriptor('img')} values={values} onChange={onChange} />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
  return { field: (name: string) => screen.getByRole('combobox', { name }), onChange };
}

test('an image that leaves out its loading hints shows the ones it loads with', async () => {
  const { field } = await imageProperties({ src: 'photo.png' });

  expect(field('Loading')).toHaveTextContent('lazy');
  expect(field('Decoding')).toHaveTextContent('auto');
  expect(field('Fetchpriority')).toHaveTextContent('auto');
  expect(field('Crossorigin')).toHaveTextContent('None');
});

test('an image that sets its loading hints shows them', async () => {
  const { field } = await imageProperties({
    src: 'photo.png',
    loading: 'eager',
    crossorigin: 'anonymous',
  });

  expect(field('Loading')).toHaveTextContent('eager');
  expect(field('Crossorigin')).toHaveTextContent('anonymous');
});

test('choosing None for Crossorigin removes the attribute', async () => {
  const { field, onChange } = await imageProperties({
    src: 'photo.png',
    crossorigin: 'anonymous',
  });

  await userEvent.click(field('Crossorigin'));
  await userEvent.click(await screen.findByRole('option', { name: 'None' }));

  expect(onChange).toHaveBeenCalledWith('crossorigin', undefined);
});
