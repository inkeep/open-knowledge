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

async function embedSizeField(name: 'Width' | 'Height', values: Record<string, unknown>) {
  renderWithI18n(
    <PropPanel
      descriptor={getDescriptor('Embed')}
      values={{ src: 'https://example.com', ...values }}
      onChange={() => {}}
    />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
  return screen.getByRole('textbox', { name });
}

test.each(['100px', '100pt', '2in', 'auto', 'calc(100% - 2rem)', '300'])(
  'an Embed height of %s shows no error',
  async (height) => {
    const field = await embedSizeField('Height', { height });

    expect(field).toHaveValue(height);
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(field).toHaveAccessibleDescription('');
  },
);

test('an empty Embed width shows no error', async () => {
  const field = await embedSizeField('Width', {});

  expect(field).toHaveValue('');
  expect(field).not.toHaveAttribute('aria-invalid');
});

test('a numeric Embed width shows as its text', async () => {
  const field = await embedSizeField('Width', { width: 300 });

  expect(field).toHaveValue('300');
});

test('a negative Embed width is told sizes cannot be negative', async () => {
  const field = await embedSizeField('Width', { width: '-42px' });

  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field).toHaveAccessibleDescription("Width and height can't be negative.");
});

test('an Embed width that is no size gets the format hint in a polite live region, not an alert', async () => {
  const field = await embedSizeField('Width', { width: 'abc' });

  expect(field).toHaveAttribute('aria-invalid', 'true');
  const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '');
  expect(hint).toHaveAttribute('aria-live', 'polite');
  expect(hint).toHaveTextContent(
    'Enter a number (e.g. 100), a CSS length (e.g. 100px, 50%, 26rem) or a sizing value such as auto or calc(100% - 2rem).',
  );
  expect(screen.queryByRole('alert')).toBeNull();
});

test('the size hint region is already on the page before the first message, so the message is announced', async () => {
  const props = { descriptor: getDescriptor('Embed'), onChange: () => {} };
  const view = renderWithI18n(
    <PropPanel {...props} values={{ src: 'https://example.com', width: '100px' }} />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
  const field = screen.getByRole('textbox', { name: 'Width' });
  const region = document.getElementById(`${field.id}-error`);
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(region).toBeEmptyDOMElement();
  expect(field).not.toHaveAttribute('aria-describedby');

  view.rerender(<PropPanel {...props} values={{ src: 'https://example.com', width: '-42px' }} />);

  expect(document.getElementById(`${field.id}-error`)).toBe(region);
  expect(region).toHaveTextContent("Width and height can't be negative.");
  expect(field).toHaveAccessibleDescription("Width and height can't be negative.");
});
