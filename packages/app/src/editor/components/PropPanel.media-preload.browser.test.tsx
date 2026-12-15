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

async function preloadField(component: 'video' | 'audio', values: Record<string, unknown>) {
  const onChange = vi.fn();
  renderWithI18n(
    <PropPanel descriptor={getDescriptor(component)} values={values} onChange={onChange} />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
  return { field: screen.getByRole('combobox', { name: 'Preload' }), onChange };
}

test.each(['video', 'audio'] as const)(
  '%s that leaves out preload shows Default, not the none value',
  async (component) => {
    const { field } = await preloadField(component, { src: 'https://example.com/clip.webm' });
    expect(field).toHaveTextContent('Default');
  },
);

test.each(['video', 'audio'] as const)('%s that sets preload shows it', async (component) => {
  const { field } = await preloadField(component, {
    src: 'https://example.com/clip.webm',
    preload: 'none',
  });
  expect(field).toHaveTextContent('none');
});

test('choosing none for a video that leaves out preload writes it', async () => {
  const { field, onChange } = await preloadField('video', { src: 'https://example.com/clip.webm' });

  await userEvent.click(field);
  await userEvent.click(await screen.findByRole('option', { name: 'none' }));

  expect(onChange).toHaveBeenCalledWith('preload', 'none');
});

test('choosing Default removes preload', async () => {
  const { field, onChange } = await preloadField('audio', {
    src: 'https://example.com/tone.wav',
    preload: 'auto',
  });

  await userEvent.click(field);
  await userEvent.click(await screen.findByRole('option', { name: 'Default' }));

  expect(onChange).toHaveBeenCalledWith('preload', undefined);
});
