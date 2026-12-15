import {
  CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY,
  CLOUD_REPORT_APP_ATTRIBUTE,
} from '@inkeep/openknowledge-core/bug-report-consent';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setReportBugPrefill } from '@/lib/report-bug-prefill';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CloudReportBugHost } from './CloudReportBugHost';
import { HelpPopover } from './HelpPopover';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

function syntheticPage(): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 3;
  const context = canvas.getContext('2d');
  if (context === null) return Promise.resolve(null);
  context.fillStyle = '#3366ff';
  context.fillRect(0, 0, 4, 3);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

function renderCloudApp() {
  return renderWithI18n(
    <TooltipProvider>
      <HelpPopover />
      <CloudReportBugHost />
    </TooltipProvider>,
  );
}

describe('the Cloud web app answers bug reports itself', () => {
  beforeEach(() => {
    onTestFinished(enterCloudWebPage());
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      snapshot: () => ({ route: '/project', events: [], console: [] }),
      capture: syntheticPage,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
  });

  test('claims the page for as long as it is mounted, so the widget hands reports over', () => {
    const claimed = () => document.documentElement.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE);
    const { unmount } = renderCloudApp();
    expect(claimed()).toBe(true);
    unmount();
    expect(claimed()).toBe(false);
  });

  test('Help > Report a bug opens the app dialog with a removable screenshot of the page', async () => {
    renderCloudApp();
    await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
    const nav = screen.getByRole('navigation', { name: 'Resources' });
    await userEvent.click(within(nav).getByRole('button', { name: 'Report a bug' }));

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(
      within(dialog).getByRole('button', { name: 'Enlarge automatic screenshot' }),
    ).not.toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Send report' })).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Create report' })).toBeNull();
  });

  test('the widget launcher and shortcut, which dispatch the open event, open the same dialog', async () => {
    renderCloudApp();
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });
    expect(
      await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 }),
    ).not.toBeNull();
  });

  test('a page capture that finishes after the dialog has opened still attaches to the report', async () => {
    const pending = Promise.withResolvers<Blob | null>();
    let captures = 0;
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      snapshot: () => ({ route: '/project', events: [], console: [] }),
      capture: () => {
        captures += 1;
        return pending.promise;
      },
    });
    renderCloudApp();
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(captures, 'the page capture had started when the dialog opened').toBe(1);
    expect(
      within(dialog).queryByRole('button', { name: 'Enlarge automatic screenshot' }),
    ).toBeNull();

    pending.resolve(await syntheticPage());

    expect(
      await within(dialog).findByRole(
        'button',
        { name: 'Enlarge automatic screenshot' },
        { timeout: 15_000 },
      ),
    ).not.toBeNull();
  });

  test('a report reopened from its failure message comes back with its description', async () => {
    renderCloudApp();
    setReportBugPrefill('Synthetic description to send again');
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(
      (within(dialog).getByRole('textbox', { name: /what happened/i }) as HTMLTextAreaElement)
        .value,
    ).toBe('Synthetic description to send again');
  });
});
