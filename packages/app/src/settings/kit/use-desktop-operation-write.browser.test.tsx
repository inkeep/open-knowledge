import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { SettingsActionRow } from './settings-action-row';
import { SettingsSavedCheck, SettingsStatusLine } from './settings-row';
import {
  type DesktopOperationAnswer,
  useDesktopOperationWrite,
} from './use-desktop-operation-write';

type Answer = DesktopOperationAnswer<'disk-full'>;

function mount(
  run: () => Promise<Answer>,
  observe?: { commit: (sent: boolean) => void; saved: () => void },
) {
  function Row({ label }: { label: string }) {
    const write = useDesktopOperationWrite(run, (reason) =>
      reason === 'disk-full' ? 'Free some disk space.' : undefined,
    );
    return (
      <section aria-label={label}>
        <SettingsActionRow
          entry={null}
          action={
            <Button
              aria-busy={write.saving}
              onClick={() => {
                const sent = write.commit(
                  undefined,
                  observe === undefined ? undefined : { onSaved: observe.saved },
                );
                observe?.commit(sent);
              }}
            >
              {label}
            </Button>
          }
        >
          <SettingsSavedCheck status={write.status} />
          <SettingsStatusLine status={write.status} />
        </SettingsActionRow>
      </section>
    );
  }
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <Row label="First operation" />
      <Row label="Second operation" />
    </QueryClientProvider>,
  );
  return screen.getByRole('button', { name: 'First operation' });
}

test('a desktop operation completes while the window is offline', async () => {
  const online = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(online));
  onlineManager.setOnline(false);
  const answer = Promise.withResolvers<Answer>();
  const button = mount(() => answer.promise);
  await userEvent.click(button);
  await expect.element(button).toHaveAttribute('aria-busy', 'true');
  await act(async () => answer.resolve({ kind: 'succeeded' }));
  await expect
    .element(document.querySelector('[data-slot="settings-saved-check"]'))
    .toHaveAttribute('data-shown');
});

test('a desktop refusal shows its reason at the row that sent it', async () => {
  await userEvent.click(mount(async () => ({ kind: 'refused', reason: 'disk-full' })));
  const first = within(screen.getByRole('region', { name: 'First operation' }));
  expect(await first.findByRole('alert')).toHaveTextContent('Free some disk space.');
  expect(
    within(screen.getByRole('region', { name: 'Second operation' })).queryByRole('alert'),
  ).toBeNull();
});

test('backing out of a desktop operation ends saving quietly', async () => {
  const answer = Promise.withResolvers<Answer>();
  const button = mount(() => answer.promise);
  const row = screen.getByRole('region', { name: 'First operation' });
  await userEvent.click(button);
  await expect.element(button).toHaveAttribute('aria-busy', 'true');
  await act(async () => answer.resolve({ kind: 'cancelled' }));
  await expect.element(button).toHaveAttribute('aria-busy', 'false');
  expect(within(row).queryByRole('alert')).toBeNull();
  expect(row.querySelector('[data-slot="settings-saved-check"]')).not.toHaveAttribute('data-shown');
});

test('a rejected desktop call logs the raw error and shows the fallback at its row', async () => {
  const raw = 'IPC channel closed';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await userEvent.click(mount(() => Promise.reject(new Error(raw))));
  const first = within(screen.getByRole('region', { name: 'First operation' }));
  expect(await first.findByRole('alert')).toHaveTextContent(
    'Something went wrong. Please try again.',
  );
  expect(document.body.textContent).not.toContain(raw);
  expect(warn.mock.calls.flat().map(String).join(' ')).toContain(raw);
  expect(
    within(screen.getByRole('region', { name: 'Second operation' })).queryByRole('alert'),
  ).toBeNull();
});

test('two activations before the desktop answers start one operation and keep its saved feedback', async () => {
  const answer = Promise.withResolvers<Answer>();
  const run = vi.fn(() => answer.promise);
  const observe = { commit: vi.fn(), saved: vi.fn() };
  const button = mount(run, observe);
  act(() => {
    button.click();
    button.click();
  });
  await expect.element(button).toHaveAttribute('aria-busy', 'true');
  expect(run).toHaveBeenCalledTimes(1);
  expect(observe.commit.mock.calls).toEqual([[true], [false]]);
  await act(async () => answer.resolve({ kind: 'succeeded' }));
  expect(observe.saved).toHaveBeenCalledTimes(1);
  await expect
    .element(
      screen
        .getByRole('region', { name: 'First operation' })
        .querySelector('[data-slot="settings-saved-check"]'),
    )
    .toHaveAttribute('data-shown');
});
