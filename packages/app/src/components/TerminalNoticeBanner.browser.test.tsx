import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { TerminalNoticeBanner } from './TerminalNoticeBanner';

withAppStylesheet();

describe('TerminalNoticeBanner', () => {
  afterEach(cleanup);

  test('is a non-shrinking status strip with a stable test id', () => {
    renderWithI18n(
      <TerminalNoticeBanner testId="terminal-test-notice" onDismiss={() => {}}>
        Recoverable notice
      </TerminalNoticeBanner>,
    );
    const banner = screen.getByTestId('terminal-test-notice');
    expect(banner.getAttribute('role')).toBe('status');
    expect(getComputedStyle(banner).flexShrink).toBe('0');
  });

  test('dismisses through the shared icon control', async () => {
    const onDismiss = vi.fn();
    renderWithI18n(
      <TerminalNoticeBanner testId="terminal-test-notice" onDismiss={onDismiss}>
        Recoverable notice
      </TerminalNoticeBanner>,
    );
    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  test('offers only the dismiss control when no action is supplied', () => {
    renderWithI18n(
      <TerminalNoticeBanner testId="terminal-test-notice" onDismiss={() => {}}>
        Recoverable notice
      </TerminalNoticeBanner>,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Dismiss');
  });

  test('renders a supplied action between the message and the dismiss control', () => {
    renderWithI18n(
      <TerminalNoticeBanner
        testId="terminal-test-notice"
        onDismiss={() => {}}
        action={<Button size="sm">Do the thing</Button>}
      >
        Recoverable notice
      </TerminalNoticeBanner>,
    );

    const message = screen.getByText('Recoverable notice');
    const action = screen.getByRole('button', { name: 'Do the thing' });
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });

    expect(message.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(action.compareDocumentPosition(dismiss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('an action click does not dismiss the notice', async () => {
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    renderWithI18n(
      <TerminalNoticeBanner
        testId="terminal-test-notice"
        onDismiss={onDismiss}
        action={
          <Button size="sm" onClick={onAction}>
            Do the thing
          </Button>
        }
      >
        Recoverable notice
      </TerminalNoticeBanner>,
    );

    await page.getByRole('button', { name: 'Do the thing' }).click();
    expect(onAction).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
