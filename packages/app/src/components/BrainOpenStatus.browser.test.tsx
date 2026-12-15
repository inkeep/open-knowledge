import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { switchBrainScope } from '@/lib/brain-scope';
import { IMPORT_AGAIN_PROBE_INTERVAL_MS } from '@/lib/import-again';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainOpenStatus } from './BrainOpenStatus';

const RETRY_PATH = '/v1/local/brain-open/retry';

const realFetch = globalThis.fetch;
let importAgainCalls: string[];
let healthChecks: number;

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

function serveImportAgain(
  answer: () => Promise<Response>,
  health: () => Promise<Response> = async () => new Response('ok'),
) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(requestUrl(input), window.location.origin).pathname;
    if (path === RETRY_PATH) {
      importAgainCalls.push(init?.method ?? (input instanceof Request ? input.method : 'GET'));
      return answer();
    }
    if (path === '/healthz') {
      healthChecks += 1;
      return health();
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as typeof fetch;
}

function failed(failureCount: number, files: readonly string[]): BrainOpenState {
  const [first, ...rest] = files.map((file, index) => ({
    file,
    mismatch: index % 2 === 0 ? ('stored-copy' as const) : ('history' as const),
  }));
  if (first === undefined) throw new Error('a failed check names at least one file');
  return { phase: 'failed', failures: [first, ...rest], failureCount };
}

function render() {
  renderWithI18n(<BrainOpenStatus />);
}

function announcer(): HTMLElement {
  return screen.getByTestId('project-open-announcer');
}

function installDesktopWindow(): void {
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: { e2eSmoke: false, ptyAvailable: false },
    },
  });
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: window.location.origin,
    name: 'notes',
    folder: '/projects/notes',
  });
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const FAILED_TITLE = "This brain couldn't finish opening, so editing is off.";

function liveAncestor(element: HTMLElement): Element | null {
  return element.parentElement?.closest('[role="alert"],[role="status"],[aria-live]') ?? null;
}

function failureMessage(): HTMLElement {
  const banner = screen.getByTestId('project-open-failed');
  const message = within(banner)
    .getAllByRole('alert')
    .find((alert) => alert.textContent?.includes(FAILED_TITLE));
  if (message === undefined) throw new Error('the failed banner announces no failure');
  return message;
}

beforeEach(() => {
  importAgainCalls = [];
  healthChecks = 0;
});

afterEach(() => {
  cleanup();
  act(() => setBrainOpenState(BRAIN_OPEN));
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('the brain opening status', () => {
  test('an open project shows nothing and announces nothing', () => {
    render();

    expect(screen.queryByTestId('project-open-status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(announcer().getAttribute('role')).toBe('status');
    expect(announcer().textContent).toBe('');
  });

  test('the check shows its progress, then says the brain is ready', async () => {
    render();

    act(() => setBrainOpenState({ phase: 'checking', done: 1, total: 1 }));
    expect(screen.getByTestId('project-open-status').textContent).toContain('Checking 1 of 1 page');
    act(() => setBrainOpenState({ phase: 'checking', done: 3_200, total: 10_000 }));

    const status = screen.getByTestId('project-open-status');
    expect(status.textContent).toContain('Finishing opening. You can edit in a few seconds.');
    expect(status.textContent).toContain('Checking 3,200 of 10,000 pages');
    expect(status.querySelector('[role="status"]:not([aria-hidden="true"])')).toBeNull();
    expect(announcer().textContent).toBe('Finishing opening. You can edit in a few seconds.');

    act(() => setBrainOpenState(BRAIN_OPEN));

    await waitFor(() => expect(screen.queryByTestId('project-open-status')).toBeNull());
    expect(announcer().textContent).toBe('Ready for editing.');
  });

  test('a check whose page count has not arrived yet shows no count until it does', () => {
    render();

    act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 0 }));
    const status = screen.getByTestId('project-open-status');
    expect(status.textContent).toBe('Finishing opening. You can edit in a few seconds.');

    act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 10_000 }));
    expect(screen.getByTestId('project-open-status').textContent).toContain(
      'Checking 0 of 10,000 pages',
    );
  });

  test('a failed check on one page names it and announces only the failure', () => {
    render();

    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));

    const banner = screen.getByTestId('project-open-failed');
    const message = failureMessage();
    expect(message.textContent).toContain(
      "OpenKnowledge's copy of notes/plan.md doesn't match the file. Your files on disk are unchanged.",
    );
    expect(within(message).queryAllByRole('button')).toEqual([]);
    for (const alert of within(banner).getAllByRole('alert')) {
      expect(liveAncestor(alert)).toBeNull();
    }
    expect(screen.queryByTestId('project-open-status')).toBeNull();
    expect(announcer().textContent).toBe('');
  });

  test('a failed check on several pages counts the others and lists them behind Show details', async () => {
    render();
    act(() => setBrainOpenState(failed(4, ['notes/plan.md', 'notes/log.md', 'a.md'])));

    const banner = screen.getByTestId('project-open-failed');
    expect(banner.textContent).toContain(
      "OpenKnowledge's copies of notes/plan.md and 3 other files don't match the files.",
    );
    const toggle = screen.getByRole('button', { name: 'Show details' });
    const details = window.document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(details?.hidden).toBe(true);
    expect(details === null || failureMessage().contains(details)).toBe(false);

    await userEvent.click(toggle);

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Hide details');
    expect(details?.hidden).toBe(false);
    expect([...(details?.querySelectorAll('li') ?? [])].map((item) => item.textContent)).toEqual([
      "notes/plan.md Its stored copy doesn't match the file.",
      "notes/log.md Its saved edit history doesn't match the file.",
      "a.md Its stored copy doesn't match the file.",
      'And 1 more file',
    ]);

    await userEvent.click(toggle);
    expect(details?.hidden).toBe(true);
  });

  test('a failed check on two pages counts one other file', () => {
    render();
    act(() => setBrainOpenState(failed(2, ['notes/plan.md', 'notes/log.md'])));

    expect(screen.getByTestId('project-open-failed').textContent).toContain(
      "OpenKnowledge's copies of notes/plan.md and 1 other file don't match the files.",
    );
  });

  test('Import again asks the server once and waits while the import starts', async () => {
    serveImportAgain(async () => Response.json({ started: true }));
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));

    const button = screen.getByRole('button', { name: 'Import again' });
    await userEvent.click(button);

    await waitFor(() => expect(importAgainCalls).toEqual(['POST']));
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));
    act(() => button.click());
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(importAgainCalls).toEqual(['POST']);
    expect(screen.getByTestId('project-open-failed').textContent).not.toContain(
      "Couldn't start importing again.",
    );
  });

  test('while the server has not answered the press yet, Import again is unavailable and the banner says it is importing', async () => {
    const { promise: held, resolve: answer } = Promise.withResolvers<Response>();
    onTestFinished(() => answer(Response.json({ started: false })));
    serveImportAgain(() => held);
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    const banner = screen.getByTestId('project-open-failed');
    const button = screen.getByRole('button', { name: 'Import again' });

    await userEvent.click(button);
    await waitFor(() => expect(importAgainCalls).toEqual(['POST']));

    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));
    expect(within(banner).getByRole('status').textContent).toBe('Importing again…');

    answer(Response.json({ started: false }));
    await waitFor(() => expect(banner.textContent).toContain("Couldn't start importing again."));
  });

  test('while Import again runs, the banner says so in a status region that was there before it started', async () => {
    serveImportAgain(async () => Response.json({ started: true }));
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    const banner = screen.getByTestId('project-open-failed');
    const status = within(banner).getByRole('status');
    expect(status.textContent).toBe('');

    await userEvent.click(screen.getByRole('button', { name: 'Import again' }));

    await waitFor(() => expect(status.textContent).toBe('Importing again…'));
    expect(within(banner).getByRole('status')).toBe(status);
    expect(liveAncestor(status)).toBeNull();
    act(() => setBrainOpenState(failed(1, ['notes/log.md'])));
    expect(status.textContent).toBe('');
  });

  test('when the banner goes away with focus inside it, focus moves to the document area, and focus elsewhere stays where it is', async () => {
    renderWithI18n(
      <>
        <button type="button">Elsewhere</button>
        <main>
          <BrainOpenStatus />
          <div tabIndex={-1} data-editor-region="" data-testid="document-area" />
        </main>
      </>,
    );

    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    act(() => screen.getByRole('button', { name: 'Show details' }).focus());
    act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 1 }));
    await nextFrame();
    expect(document.activeElement).toBe(screen.getByTestId('document-area'));

    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    act(() => elsewhere.focus());
    act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 1 }));
    await nextFrame();
    expect(document.activeElement).toBe(elsewhere);
  });

  test('when the new import fails its check too, Import again stops waiting, shows the new failure and can be pressed again', async () => {
    serveImportAgain(async () => Response.json({ started: true }));
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    const button = screen.getByRole('button', { name: 'Import again' });
    await userEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));

    act(() => setBrainOpenState(failed(1, ['notes/log.md'])));

    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(failureMessage().textContent).toContain(
      "OpenKnowledge's copy of notes/log.md doesn't match the file.",
    );
    expect(screen.getByTestId('project-open-failed').textContent).not.toContain(
      "Couldn't start importing again.",
    );
    await userEvent.click(button);
    await waitFor(() => expect(importAgainCalls).toEqual(['POST', 'POST']));
  });

  test.each([
    ['answers that nothing started', async () => Response.json({ started: false })],
    [
      'drops the request but still answers',
      async () => Promise.reject(new TypeError('Failed to fetch')),
    ],
  ])('Import again says so when the server %s, and can be tried again', async (_case, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serveImportAgain(answer);
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));

    const button = screen.getByRole('button', { name: 'Import again' });
    await userEvent.click(button);

    const banner = screen.getByTestId('project-open-failed');
    await waitFor(() => expect(banner.textContent).toContain("Couldn't start importing again."));
    const notStarted = within(banner).getByText("Couldn't start importing again.");
    expect(notStarted.getAttribute('role')).toBe('alert');
    expect(liveAncestor(notStarted)).toBeNull();
    expect(banner.textContent).not.toContain('again to reopen this brain.');
    expect(button.getAttribute('aria-disabled')).toBe('false');
    await userEvent.click(button);
    await waitFor(() => expect(importAgainCalls).toEqual(['POST', 'POST']));
  });

  test('a press that cannot reach the server says the server stopped and how to start it again, in place of Import again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serveImportAgain(
      async () => Promise.reject(new TypeError('Failed to fetch')),
      async () => Promise.reject(new TypeError('Failed to fetch')),
    );
    render();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));

    await userEvent.click(screen.getByRole('button', { name: 'Import again' }));

    const banner = screen.getByTestId('project-open-failed');
    await waitFor(() =>
      expect(banner.textContent).toContain('The server stopped before the import finished.'),
    );
    expect(banner.textContent).not.toContain("Couldn't start importing again.");
    expect(within(banner).queryByRole('button', { name: 'Import again' })).toBeNull();
    expect(banner.textContent).toContain('Run openknowledge start again to reopen this brain.');
    expect(importAgainCalls).toEqual(['POST']);
  });
});

function renderWindow(): void {
  renderWithI18n(
    <>
      <BrainOpenStatus />
      <BaseToaster />
    </>,
  );
}

async function afterToastDismissals(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function probeUntil(assertion: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await afterToastDismissals();
    await act(() => vi.advanceTimersByTimeAsync(IMPORT_AGAIN_PROBE_INTERVAL_MS));
    assertion();
  });
}

async function untilServerProbed(): Promise<void> {
  await probeUntil(() => expect(healthChecks).toBeGreaterThan(0));
}

function toastTitles(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[data-slot="toast-viewport"] [data-slot="notice-card"]',
    ),
  ]
    .filter((shown) => shown.dataset.removed !== 'true')
    .map((shown) => shown.querySelector('[data-slot="notice-title"]')?.textContent ?? '');
}

describe('the window while Import again copies the pages', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    act(() => toast.clearAll());
    vi.useRealTimers();
  });

  test('a copy that outlasts the disconnect grace never says the server stopped, and the banner keeps saying it is importing', async () => {
    serveImportAgain(async () => Response.json({ started: true }));
    renderWindow();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    act(() => screen.getByRole('button', { name: 'Import again' }).click());

    await untilServerProbed();
    await act(() => vi.advanceTimersByTimeAsync(15_000));

    expect(toastTitles()).toEqual([]);
    const banner = screen.getByTestId('project-open-failed');
    expect(within(banner).getByRole('status').textContent).toBe('Importing again…');
    act(() => setBrainOpenState({ phase: 'checking', done: 0, total: 1 }));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.queryByTestId('project-open-failed')).toBeNull();
    expect(toastTitles()).toEqual([]);
  });

  test('when the server stops during the copy, the banner says so before the disconnect grace ends and raises no toast', async () => {
    let serverAnswers = true;
    serveImportAgain(
      async () => Response.json({ started: true }),
      async () =>
        serverAnswers ? new Response('ok') : Promise.reject(new TypeError('Failed to fetch')),
    );
    renderWindow();
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    const button = screen.getByRole('button', { name: 'Import again' });
    act(() => button.click());
    await untilServerProbed();

    const banner = screen.getByTestId('project-open-failed');
    const stopped = within(banner)
      .getAllByRole('alert')
      .find((alert) => !alert.textContent?.includes(FAILED_TITLE));
    if (stopped === undefined) throw new Error('the banner has no alert for the import');

    serverAnswers = false;
    const disconnectedAt = Date.now();
    await probeUntil(() =>
      expect(stopped.textContent).toBe(
        'The server stopped before the import finished. Run openknowledge start again to reopen this brain.',
      ),
    );
    expect(toastTitles()).toEqual([]);

    expect(Date.now() - disconnectedAt).toBeLessThan(10_000);
    expect(within(banner).getByRole('status').textContent).toBe('');
    expect(button.isConnected).toBe(false);
    expect(within(banner).queryByRole('button', { name: 'Import again' })).toBeNull();
  });

  test.each([
    { host: 'a browser', recovery: 'Show details', desktop: false },
    { host: 'the desktop app', recovery: 'Restart server', desktop: true },
  ])(
    'when the server stops during the copy in $host, the banner offers its way back in place of Import again, and focus on Import again moves to $recovery',
    async ({ recovery, desktop }) => {
      if (desktop) installDesktopWindow();
      let serverAnswers = true;
      serveImportAgain(
        async () => Response.json({ started: true }),
        async () =>
          serverAnswers ? new Response('ok') : Promise.reject(new TypeError('Failed to fetch')),
      );
      render();
      act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
      const button = screen.getByRole('button', { name: 'Import again' });
      act(() => button.focus());
      act(() => button.click());
      await untilServerProbed();
      expect(document.activeElement).toBe(button);

      serverAnswers = false;
      const banner = screen.getByTestId('project-open-failed');
      await probeUntil(() =>
        expect(banner.textContent).toContain('The server stopped before the import finished.'),
      );

      expect(within(banner).queryByRole('button', { name: 'Import again' })).toBeNull();
      expect(within(banner).queryByRole('button', { name: 'Restart server' }) !== null).toBe(
        desktop,
      );
      expect(banner.textContent?.includes('Run openknowledge start again')).toBe(!desktop);
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(within(banner).getByRole('button', { name: recovery })),
      );
    },
  );

  test('when the server stops during the copy while focus is outside the banner, focus stays where it is', async () => {
    let serverAnswers = true;
    serveImportAgain(
      async () => Response.json({ started: true }),
      async () =>
        serverAnswers ? new Response('ok') : Promise.reject(new TypeError('Failed to fetch')),
    );
    renderWithI18n(
      <>
        <button type="button">Elsewhere</button>
        <BrainOpenStatus />
      </>,
    );
    act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
    act(() => screen.getByRole('button', { name: 'Import again' }).click());
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    act(() => elsewhere.focus());
    await untilServerProbed();

    serverAnswers = false;
    const banner = screen.getByTestId('project-open-failed');
    await probeUntil(() =>
      expect(banner.textContent).toContain('The server stopped before the import finished.'),
    );
    await nextFrame();
    expect(document.activeElement).toBe(elsewhere);
  });

  test.each(['TimeoutError', 'AbortError'])(
    'a server probe that fails with %s while the copy runs is not read as a stopped server',
    async (name) => {
      let probe = async (): Promise<Response> =>
        Promise.reject(new DOMException('no answer', name));
      serveImportAgain(
        async () => Response.json({ started: true }),
        () => probe(),
      );
      renderWindow();
      act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
      act(() => screen.getByRole('button', { name: 'Import again' }).click());

      await probeUntil(() => expect(healthChecks).toBeGreaterThan(2));
      await act(() => vi.advanceTimersByTimeAsync(0));
      const banner = screen.getByTestId('project-open-failed');
      expect(within(banner).getByRole('status').textContent).toBe('Importing again…');
      expect(banner.textContent).not.toContain('The server stopped before the import finished.');
      expect(toastTitles()).toEqual([]);

      probe = async () => Promise.reject(new TypeError('Failed to fetch'));
      await probeUntil(() =>
        expect(banner.textContent).toContain('The server stopped before the import finished.'),
      );
    },
  );

  test.each([
    {
      press: 'cannot reach the server',
      answer: async () => Promise.reject(new TypeError('Failed to fetch')),
      health: async () => Promise.reject(new TypeError('Failed to fetch')),
      outcome: 'The server stopped before the import finished.',
    },
    {
      press: 'is turned down by a server that still answers',
      answer: async () => Response.json({ started: false }),
      health: async () => new Response('ok'),
      outcome: "Couldn't start importing again.",
    },
  ])(
    'pressing Import again while the server is down says what happened when the press $press',
    async ({ answer, health, outcome }) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      serveImportAgain(answer, health);
      renderWindow();
      act(() => setBrainOpenState(failed(1, ['notes/plan.md'])));
      await act(() => vi.advanceTimersByTimeAsync(10_000));

      act(() => screen.getByRole('button', { name: 'Import again' }).click());
      await vi.waitFor(async () => {
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByTestId('project-open-failed').textContent).toContain(outcome);
      });
      expect(toastTitles()).toEqual([]);
      expect(importAgainCalls).toEqual(['POST']);
    },
  );
});
