import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import {
  dismissLocaleLoadFailureNotice,
  showLocaleLoadFailureNotice,
} from './locale-load-failure-notice';

function renderToaster() {
  return renderWithI18n(<BaseToaster />);
}

afterEach(async () => {
  await dynamicActivate('en');
  toast.clearAll();
});

describe('showLocaleLoadFailureNotice', () => {
  test('names the language that failed, in the language still on screen', async () => {
    await dynamicActivate('es');
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'zh-Hans', reload: () => {} });

    await screen.findByText(/chino simplificado/);
    expect(screen.queryByText(/简体中文/)).toBeNull();
  });

  test('offers an action that carries out the retry', async () => {
    const reload = vi.fn();
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'es', reload });

    await userEvent.click(await screen.findByRole('button', { name: /reload/i }));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('can be sent away without acting on it', async () => {
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });
    await userEvent.click(await screen.findByRole('button', { name: /close toast/i }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /reload/i })).toBeNull();
    });
  });

  test('a second failure replaces the notice rather than stacking another', async () => {
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });
    await screen.findByRole('button', { name: /reload/i });
    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /reload/i })).toHaveLength(1);
    });
  });

  test('the notice does not take the interface away from the user', async () => {
    renderWithI18n(
      <>
        <BaseToaster />
        <a href="/somewhere">Underneath</a>
      </>,
    );

    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });
    await screen.findByRole('button', { name: /reload/i });

    expect(screen.getByRole('link', { name: 'Underneath' })).toBeTruthy();
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  });

  test('dismissing on success clears a notice the user never acted on', async () => {
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });
    await screen.findByRole('button', { name: /reload/i });
    dismissLocaleLoadFailureNotice();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /reload/i })).toBeNull();
    });
  });

  test('dismissing the notice leaves everything else the app is saying alone', async () => {
    renderToaster();

    toast.show({ title: 'Saved to disk', tone: 'success', lifetime: { kind: 'until-closed' } });
    showLocaleLoadFailureNotice({ locale: 'es', reload: () => {} });
    await screen.findByRole('button', { name: /reload/i });
    dismissLocaleLoadFailureNotice();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /reload/i })).toBeNull();
    });
    expect(screen.queryByText('Saved to disk')).not.toBeNull();
  });

  test('the language name resolves at call time, not at module load', async () => {
    renderToaster();

    showLocaleLoadFailureNotice({ locale: 'zh-Hans', reload: () => {} });
    await screen.findByText(/Simplified Chinese/);

    await dynamicActivate('es');
    showLocaleLoadFailureNotice({ locale: 'zh-Hans', reload: () => {} });

    await waitFor(() => {
      expect(screen.queryByText(/chino simplificado/)).not.toBeNull();
    });
    expect(i18n.locale).toBe('es');
  });
});
