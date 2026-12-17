import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { contactEmailStore } from '@/lib/contact-email-store';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackFormDialog } from './FeedbackFormDialog';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer('https://app.openknowledge.com'));

function renderDialog(
  props: Pick<React.ComponentProps<typeof FeedbackFormDialog>, 'onSuccess'> = {},
) {
  renderWithI18n(
    <TooltipProvider>
      <FeedbackFormDialog open onOpenChange={() => {}} source="test" {...props} />
    </TooltipProvider>,
  );
}

const findFormBody = () => screen.findByRole('radio', { name: 'Good' }, { timeout: 5000 });

describe('FeedbackFormDialog', () => {
  test('keeps its own title rather than the card heading', async () => {
    renderDialog({ onSuccess: () => {} });
    const dialog = await screen.findByRole('dialog', { name: 'How do you like OpenKnowledge?' });
    await findFormBody();

    expect(within(dialog).queryByText("Tell us how it's going")).toBeNull();
  });

  test('renders the whole form up front, with no rating picked', async () => {
    renderDialog();

    expect(await findFormBody()).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Not great' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Send' })).toBeVisible();
    expect(screen.getByPlaceholderText('Tell us more (optional)')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: 'Share your email for followups' })).toBeVisible();
  });
});

describe('FeedbackFormDialog on Cloud web', () => {
  beforeEach(() => {
    installClients(
      createWebClients({
        cloudServer: SERVER,
        onSignedIn: () => {},
      }),
    );
  });

  afterEach(() => {
    cleanup();
    resetPageAccountForTests();
    document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
    localStorage.clear();
  });

  function loadCloudWebPageAs(accountId: string): void {
    if (document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`) === null) {
      const meta = document.createElement('meta');
      meta.name = LAUNCHER_SHELL_META_NAME;
      meta.content = CLOUD_WEB_SHELL_META_CONTENT;
      document.head.append(meta);
    }
    resetPageAccountForTests();
    contactEmailStore.syncFromStorage();
    bindPageAccount(accountId);
  }

  const shareEmailBox = () =>
    screen.getByRole('checkbox', { name: 'Share your email for followups' });

  test('pre-fills the address the signed-in account sent feedback with', async () => {
    loadCloudWebPageAs('account-a');
    contactEmailStore.remember('a@example.com');

    renderDialog();
    await findFormBody();

    expect(shareEmailBox().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByPlaceholderText<HTMLInputElement>('you@company.com').value).toBe(
      'a@example.com',
    );
  });

  test('a second account in the same browser gets no address pre-filled', async () => {
    loadCloudWebPageAs('account-a');
    contactEmailStore.remember('a@example.com');
    loadCloudWebPageAs('account-b');

    renderDialog();
    await findFormBody();

    expect(shareEmailBox().getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByPlaceholderText('you@company.com')).toBeNull();
  });
});
