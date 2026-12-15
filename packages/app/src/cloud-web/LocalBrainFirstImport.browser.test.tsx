import { screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectTabReachesEachWithFocusMark } from '@/components/ui/focus-mark.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { LocalBrainFirstImport } from './LocalBrainFirstImport';
import {
  expectNothingOutsidePage,
  narrowWindow,
  REFLOW_WIDTH,
  readIn,
  shownPage,
  showOnBrainRoute,
} from './local-brain-page.test-helper';
import type { FirstImportInputs, FirstImportProgress } from './local-brain-page-inputs';

const STEP_WORDS = /Finding Markdown files|Reading documents|Checking|Finishing up/;
const TIME_LEFT = /min left|minute left/;

function inputs(overrides: Partial<FirstImportInputs> = {}): FirstImportInputs {
  return {
    brainName: 'Team Wiki',
    progress: null,
    cancel: vi.fn(),
    ...overrides,
  };
}

function importing(done: number, total: number): FirstImportProgress {
  return { phase: 'importing', done, total };
}

async function showFirstImport(shown: FirstImportInputs) {
  const route = showOnBrainRoute(<LocalBrainFirstImport {...shown} />);
  await screen.findByRole('heading', { name: `Setting up ${shown.brainName}` });
  return {
    show: (next: FirstImportInputs) => route.show(<LocalBrainFirstImport {...next} />),
  };
}

function importBar(): HTMLElement {
  return screen.getByRole('progressbar', { name: 'Setup progress' });
}

describe('before the first progress arrives', () => {
  test('says the brain is being set up and offers Cancel, with no step, bar or time left', async () => {
    await showFirstImport(inputs());
    const status = within(shownPage()).getByRole('status');
    expect(status.textContent).toContain('Setting up Team Wiki');
    expect(status.textContent).toContain("This brain opens here by itself when it's ready.");
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(shownPage().textContent).not.toMatch(STEP_WORDS);
    expect(shownPage().textContent).not.toMatch(TIME_LEFT);
  });
});

describe('while the folder is read in', () => {
  test('names each step in its own words, with its counts, and the bar fills as documents are done', async () => {
    const view = await showFirstImport(
      inputs({ progress: { phase: 'scanning', done: 0, total: 0 } }),
    );
    expect(screen.getByText('Finding Markdown files')).toBeTruthy();

    view.show(inputs({ progress: importing(1_200, 8_843) }));
    expect(screen.getByText('Reading documents: 1,200 / 8,843')).toBeTruthy();
    const fewerImported = Number(importBar().getAttribute('aria-valuenow'));
    view.show(inputs({ progress: importing(7_000, 8_843) }));
    expect(Number(importBar().getAttribute('aria-valuenow'))).toBeGreaterThan(fewerImported);

    view.show(inputs({ progress: { phase: 'verifying', done: 10, total: 40 } }));
    expect(screen.getByText('Checking: 10 / 40')).toBeTruthy();
    const fewerChecked = Number(importBar().getAttribute('aria-valuenow'));
    view.show(inputs({ progress: { phase: 'verifying', done: 30, total: 40 } }));
    expect(Number(importBar().getAttribute('aria-valuenow'))).toBeGreaterThan(fewerChecked);

    view.show(inputs({ progress: { phase: 'activating', done: 0, total: 0 } }));
    expect(screen.getByText('Finishing up')).toBeTruthy();
  });

  test.each(['scanning', 'importing', 'verifying', 'activating'] as const)(
    'a %s step with nothing counted yet does not read as finished',
    async (phase) => {
      await showFirstImport(inputs({ progress: { phase, done: 0, total: 0 } }));
      const bar = importBar();
      expect(bar.getAttribute('aria-valuenow')).not.toBe('100');
      expect(bar.getAttribute('aria-valuetext')).not.toBe('100%');
    },
  );

  test('estimates the time left from the pace of the import once it has enough to go on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = Date.UTC(2026, 10, 16, 9, 0, 0);
    vi.setSystemTime(start);
    const view = await showFirstImport(inputs({ progress: importing(120, 8_843) }));
    expect(screen.getByText('Reading documents: 120 / 8,843')).toBeTruthy();
    expect(shownPage().textContent).not.toMatch(TIME_LEFT);

    vi.setSystemTime(start + 1_000);
    view.show(inputs({ progress: importing(150, 8_843) }));
    expect(screen.getByText('Reading documents: 150 / 8,843')).toBeTruthy();
    expect(shownPage().textContent).not.toMatch(TIME_LEFT);

    vi.setSystemTime(start + 60_000);
    view.show(inputs({ progress: importing(3_120, 8_843) }));
    expect(screen.getByText('About 3 min left')).toBeTruthy();

    vi.setSystemTime(start + 120_000);
    view.show(inputs({ progress: importing(8_500, 8_843) }));
    expect(screen.getByText('Less than a minute left')).toBeTruthy();
    expect(screen.queryByText('About 3 min left')).toBeNull();
  });
});

describe('Cancel', () => {
  test('asks once however often it is pressed, reads Canceling, keeps focus and says nothing stopped', async () => {
    const cancel = vi.fn();
    await showFirstImport(inputs({ progress: importing(1_200, 8_843), cancel }));
    const button = screen.getByRole('button', { name: 'Cancel' });
    await userEvent.tab();
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard('{Enter}');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(button.textContent).toBe('Canceling');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);
    expect(shownPage().textContent).toContain('Canceling');
    expect(shownPage().textContent).not.toMatch(/stopped|canceled|cancelled/i);
  });
});

describe('without a Cancel from the route', () => {
  test('shows no Cancel control and the rest of the page as it would with one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = Date.UTC(2026, 10, 16, 9, 0, 0);
    vi.setSystemTime(start);
    const view = await showFirstImport(inputs({ progress: importing(120, 8_843) }));
    vi.setSystemTime(start + 60_000);
    view.show(inputs({ progress: importing(3_120, 8_843) }));
    expect(screen.getByText('About 3 min left')).toBeTruthy();
    const cancelText = screen.getByRole('button', { name: 'Cancel' }).textContent ?? '';
    const withCancel = shownPage().textContent ?? '';
    const barWithCancel = importBar().getAttribute('aria-valuenow');

    view.show(inputs({ progress: importing(3_120, 8_843), cancel: undefined }));
    expect(within(shownPage()).queryByRole('button')).toBeNull();
    expect(shownPage().textContent).toBe(withCancel.replace(cancelText, ''));
    expect(screen.getByText('About 3 min left')).toBeTruthy();
    expect(importBar().getAttribute('aria-valuenow')).toBe(barWithCancel);
  });
});

describe('in a narrow window', () => {
  test.each(['en', 'ar'] as const)(
    'a long name and the progress stay inside the page in %s',
    async (locale) => {
      readIn(locale);
      await narrowWindow(REFLOW_WIDTH);
      const longName = 'Quarterly-planning-notes-for-the-platform-and-infrastructure-team';
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const start = Date.UTC(2026, 10, 16, 9, 0, 0);
      vi.setSystemTime(start);
      const route = showOnBrainRoute(
        <LocalBrainFirstImport
          {...inputs({ brainName: longName, progress: importing(120, 88_843) })}
        />,
      );
      const heading = await screen.findByRole('heading', { name: new RegExp(longName) });
      vi.setSystemTime(start + 60_000);
      route.show(
        <LocalBrainFirstImport
          {...inputs({ brainName: longName, progress: importing(30_120, 88_843) })}
        />,
      );
      expectNothingOutsidePage([
        heading,
        screen.getByRole('progressbar'),
        ...screen.getAllByRole('button'),
      ]);
    },
  );
});

describe('the keyboard', () => {
  test.each([false, true])(
    'reaches Cancel with a visible focus mark (forced colors: %s)',
    async (forced) => {
      if (forced) await emulateForcedColors('light');
      await showFirstImport(inputs({ progress: importing(1_200, 8_843) }));
      await expectTabReachesEachWithFocusMark([screen.getByRole('button', { name: 'Cancel' })]);
    },
  );
});
