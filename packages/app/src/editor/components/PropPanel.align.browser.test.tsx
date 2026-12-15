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

afterEach(cleanup);

function alignProperties(values: Record<string, unknown>) {
  const onChange = vi.fn();
  renderWithI18n(
    <PropPanel descriptor={getDescriptor('HtmlAlignBlock')} values={values} onChange={onChange} />,
  );
  return { alignment: screen.getByRole('combobox', { name: 'Align' }), onChange };
}

test('an Align block with no alignment shows None, as it renders', () => {
  const { alignment } = alignProperties({ tag: 'div' });
  expect(alignment).toHaveTextContent('None');
});

test('an Align block with an alignment shows it', () => {
  const { alignment } = alignProperties({ tag: 'div', align: 'center' });
  expect(alignment).toHaveTextContent('center');
});

test('choosing an alignment for a block with none sets it', async () => {
  const { alignment, onChange } = alignProperties({ tag: 'div' });
  await userEvent.click(alignment);
  await userEvent.click(await screen.findByRole('option', { name: 'left' }));
  expect(onChange).toHaveBeenCalledWith('align', 'left');
});

test('choosing None removes the alignment', async () => {
  const { alignment, onChange } = alignProperties({ tag: 'div', align: 'right' });
  await userEvent.click(alignment);
  await userEvent.click(await screen.findByRole('option', { name: 'None' }));
  expect(onChange).toHaveBeenCalledWith('align', undefined);
});
