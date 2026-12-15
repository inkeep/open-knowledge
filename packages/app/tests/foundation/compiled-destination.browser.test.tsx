import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { MediaUnavailable } from '@/components/MediaUnavailable';
import { useFindInViewer } from '@/hooks/use-find-in-viewer';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from './render-with-i18n.test-helper';

type FindState = ReturnType<typeof useFindInViewer>;

function FindProbe({ pass, seen }: { pass: number; seen: FindState[] }) {
  const rootRef = useRef<HTMLDivElement>(null);
  seen.push(useFindInViewer(rootRef));
  return (
    <div ref={rootRef} data-pass={pass}>
      <button type="button">inside the viewer</button>
    </div>
  );
}

describe('the compiled browser destination', () => {
  afterEach(async () => {
    await act(() => dynamicActivate('en'));
  });

  test('a product hook compiled by the React Compiler returns the same object across a re-render that leaves its state unchanged', () => {
    const seen: FindState[] = [];
    const view = render(<FindProbe pass={0} seen={seen} />);
    view.rerender(<FindProbe pass={1} seen={seen} />);

    expect(seen).toHaveLength(2);
    expect(seen[1]?.findOpen).toBe(false);
    expect(seen[1]).toBe(seen[0]);
  });

  test('Ctrl+F inside the viewer opens find, and the compiled hook then returns a new object carrying it', async () => {
    const seen: FindState[] = [];
    const view = render(<FindProbe pass={0} seen={seen} />);
    const before = seen.at(-1);

    await userEvent.click(view.getByRole('button', { name: 'inside the viewer' }));
    await userEvent.keyboard('{Control>}f{/Control}');

    const after = seen.at(-1);
    expect(after?.findOpen).toBe(true);
    expect(after).not.toBe(before);
  });

  test('a product component renders its string from the real English catalog and from the real Spanish catalog once Spanish activates', async () => {
    const view = renderWithI18n(<MediaUnavailable onRetry={() => {}} />);
    const message = view.getByText("Couldn't load this media.");

    await act(() => dynamicActivate('es'));

    expect(message.textContent).toBe('No se pudo cargar este contenido multimedia.');
  });

  test('production CSS lays the component out in the real engine', () => {
    const view = renderWithI18n(<MediaUnavailable onRetry={() => {}} />);
    const notice = view.getByRole('alert');

    expect(getComputedStyle(notice).display).toBe('flex');
    expect(getComputedStyle(notice).columnGap).toBe('12px');
  });
});
