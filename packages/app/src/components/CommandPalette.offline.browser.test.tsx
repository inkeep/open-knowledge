import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  createConnectivityRetry,
  newConnectivityBackoff,
  notifyConnectionRecovered,
} from '@/lib/connectivity-retry';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { COMMAND_PALETTE_SEARCH_TIMEOUT_MS } from './command-palette-search';

const OFFLINE = 'Not available offline. This will load when you reconnect.';
const OTHER_MESSAGE =
  /No matches|No matching commands|No tags yet|No tags match|No docs registered|Search failed|Failed to load tags|Failed to load docs|Try again later|Search matches file names|Searching|Loading tags|Loading docs|Preparing search/;
const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';

let pages = new Set<string>();

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pages }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: async () => {} }),
  };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/CreateBrainDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CreateBrainDialog')>();
  return {
    ...actual,
    CreateBrainDialog: () => null,
  };
});
vi.doMock('@/components/ReportBugDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ReportBugDialog')>();
  return {
    ...actual,
    ReportBugDialog: () => null,
  };
});
vi.doMock('@/components/FeedbackFormDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FeedbackFormDialog')>();
  return {
    ...actual,
    FeedbackFormDialog: () => null,
  };
});

const { CommandPalette } = await import('./CommandPalette');

const originalUrl = window.location.href;
let stopObserving = () => {};

function searchResponse(): Response {
  return Response.json({ items: [] });
}

function requestUrl(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : String(input), window.location.href);
}

function observeOfflineInterval(dialog: HTMLElement) {
  let armed = false;
  const violations: string[] = [];
  const capture = () => {
    const text = dialog.innerText;
    if (!armed && !text.includes(OFFLINE)) return;
    if (!text.includes(OFFLINE) || OTHER_MESSAGE.test(text)) violations.push(text);
  };
  const observer = new MutationObserver(capture);
  observer.observe(dialog, { childList: true, subtree: true, characterData: true });
  stopObserving = () => observer.disconnect();
  return {
    arm() {
      armed = true;
      capture();
    },
    finish() {
      capture();
      armed = false;
    },
    violations,
  };
}

async function openWithQuery(query: string) {
  renderWithI18n(
    <TooltipProvider>
      <CommandPalette open onOpenChange={() => {}} />
    </TooltipProvider>,
  );
  const dialog = screen.getByRole('dialog');
  const observed = observeOfflineInterval(dialog);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: query } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await vi.waitFor(() => expect(screen.queryAllByText(OFFLINE)).toHaveLength(1));
  expect(screen.getAllByText(OFFLINE)).toHaveLength(1);
  observed.arm();
  return { dialog, observed };
}

function failSearchAndTags() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = requestUrl(input).pathname;
      if (path.endsWith('/search') || path.includes('/tags')) {
        throw new TypeError('Failed to fetch');
      }
      return Response.json({ items: [], truncated: false });
    }),
  );
}

async function advanceThroughNextConnectivityRetry(attempts: number) {
  const backoff = newConnectivityBackoff();
  backoff.attempts = attempts - 1;
  backoff.reconciledRecovery = true;
  const retryOpportunity = vi.fn();
  const retry = createConnectivityRetry(retryOpportunity, backoff);
  onTestFinished(() => retry.dispose());
  retry.failed();
  const pendingTimers = vi.getTimerCount();
  for (let timer = 0; timer < pendingTimers && retryOpportunity.mock.calls.length === 0; timer++) {
    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
  }
  retry.dispose();
  expect(retryOpportunity).toHaveBeenCalledOnce();
}

beforeEach(() => {
  pages = new Set();
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(BRAIN_ID);
  resetBrainApiReportsForTests();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  act(() => presentPendingBrain(null));
  stopObserving();
  stopObserving = () => {};
  cleanup();
  await act(async () => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalUrl);
});

describe('Cloud palette offline messages', () => {
  test('offline search shows only the offline explanation', async () => {
    failSearchAndTags();
    const { observed } = await openWithQuery('needle');
    observed.finish();
    expect(observed.violations).toEqual([]);
  });

  test('offline search with a file-name match shows only the offline explanation', async () => {
    pages = new Set(['needle']);
    failSearchAndTags();
    const { observed } = await openWithQuery('needle');
    expect(screen.getByRole('option', { name: /needle/ })).toBeTruthy();
    observed.finish();
    expect(observed.violations).toEqual([]);
  });

  test('offline tag list shows only the offline explanation', async () => {
    failSearchAndTags();
    const { observed } = await openWithQuery('tag:');
    observed.finish();
    expect(observed.violations).toEqual([]);
  });

  test('reconnecting search keeps the offline explanation until results arrive', async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (!requestUrl(input).pathname.endsWith('/search')) {
          return Response.json({ items: [], truncated: false });
        }
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        started.resolve();
        return reply.promise;
      }),
    );
    const { observed } = await openWithQuery('needle');

    act(() => notifyConnectionRecovered());
    await started.promise;
    await act(async () => {});
    expect(attempts).toBe(2);
    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    observed.finish();

    await act(async () => {
      reply.resolve(searchResponse());
    });
    await vi.waitFor(() =>
      expect(
        screen.queryByText(
          'No matches. Some files are excluded from search (hidden or ignored files).',
        ),
      ).not.toBeNull(),
    );
    expect(screen.queryByText(OFFLINE)).toBeNull();
    expect(observed.violations).toEqual([]);
  });

  test('a timed-out retry keeps the offline explanation', async () => {
    const started = Promise.withResolvers<void>();
    let attempts = 0;
    let aborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!requestUrl(input).pathname.endsWith('/search')) {
          return Response.json({ items: [], truncated: false });
        }
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        if (attempts > 2) return searchResponse();
        const signal = input instanceof Request ? input.signal : init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            },
            { once: true },
          );
          started.resolve();
        });
      }),
    );
    const { observed } = await openWithQuery('needle');

    act(() => notifyConnectionRecovered());
    await started.promise;
    await act(async () => {});
    expect(attempts).toBe(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMMAND_PALETTE_SEARCH_TIMEOUT_MS);
    });
    expect(aborted).toBe(true);
    observed.finish();

    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    expect(observed.violations).toEqual([]);

    await act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
    await vi.waitFor(() =>
      expect(
        screen.queryByText(
          'No matches. Some files are excluded from search (hidden or ignored files).',
        ),
      ).not.toBeNull(),
    );
    expect(attempts).toBe(3);
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });

  test('reconnecting tag list keeps the offline explanation until tags arrive', async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const pendingReplies = new Set([reply]);
    let answered = false;
    let attempts = 0;
    onTestFinished(async () => {
      await act(async () => {
        for (const pending of pendingReplies) {
          pending.resolve(Response.json({ items: [], truncated: false }));
        }
        await Promise.all([...pendingReplies].map((pending) => pending.promise));
      });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (!requestUrl(input).pathname.endsWith('/tags')) {
          return Response.json({ items: [], truncated: false });
        }
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        const pending = attempts === 2 ? reply : Promise.withResolvers<Response>();
        pendingReplies.add(pending);
        started.resolve();
        const response = await pending.promise;
        if (pending === reply) answered = true;
        return response;
      }),
    );
    const { observed } = await openWithQuery('tag:');

    act(() => notifyConnectionRecovered());
    await started.promise;
    await act(async () => {});
    expect(attempts).toBe(2);
    expect(answered).toBe(false);
    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    await advanceThroughNextConnectivityRetry(attempts);
    expect(answered).toBe(false);
    expect.soft(attempts).toBe(2);
    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    observed.finish();

    await act(async () => {
      reply.resolve(Response.json({ items: [], truncated: false }));
    });
    expect(answered).toBe(true);
    await vi.waitFor(() =>
      expect(
        screen.queryByText('No tags yet — author `#tagname` in any doc to populate the index.'),
      ).not.toBeNull(),
    );
    expect(screen.queryByText(OFFLINE)).toBeNull();
    expect(observed.violations).toEqual([]);
  });

  test('reconnecting tagged documents keeps the offline explanation until results arrive', async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const pendingReplies = new Set([reply]);
    let answered = false;
    let attempts = 0;
    onTestFinished(async () => {
      await act(async () => {
        for (const pending of pendingReplies) {
          pending.resolve(Response.json({ items: [], truncated: false }));
        }
        await Promise.all([...pendingReplies].map((pending) => pending.promise));
      });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const path = requestUrl(input).pathname;
        if (path.endsWith('/tags')) {
          return Response.json({
            items: [{ name: 'topic', count: 1, isLeaf: true }],
            truncated: false,
          });
        }
        if (!path.endsWith('/tags/documents')) {
          return Response.json({ items: [], truncated: false });
        }
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        const pending = attempts === 2 ? reply : Promise.withResolvers<Response>();
        pendingReplies.add(pending);
        started.resolve();
        const response = await pending.promise;
        if (pending === reply) answered = true;
        return response;
      }),
    );
    const { observed } = await openWithQuery('tag:topic');

    act(() => notifyConnectionRecovered());
    await started.promise;
    await act(async () => {});
    expect(attempts).toBe(2);
    expect(answered).toBe(false);
    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    await advanceThroughNextConnectivityRetry(attempts);
    expect(answered).toBe(false);
    expect.soft(attempts).toBe(2);
    expect.soft(screen.queryAllByText(OFFLINE)).toHaveLength(1);
    observed.finish();

    await act(async () => {
      reply.resolve(Response.json({ items: [], truncated: false }));
    });
    expect(answered).toBe(true);
    await vi.waitFor(() =>
      expect(screen.queryByText('No docs registered under #topic.')).not.toBeNull(),
    );
    expect(screen.queryByText(OFFLINE)).toBeNull();
    expect(observed.violations).toEqual([]);
  });

  test('returning to tag mode after interrupted recovery restores normal feedback', async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const requests: Promise<Response>[] = [];
    let attempts = 0;
    let answered = false;
    let reentryStarted = false;
    onTestFinished(async () => {
      cleanup();
      await act(async () => {
        reply.resolve(Response.json({ items: [], truncated: false }));
        await Promise.allSettled(requests);
      });
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const request = (async () => {
          if (!requestUrl(input).pathname.endsWith('/tags')) {
            return Response.json({ items: [], truncated: false });
          }
          attempts += 1;
          if (attempts === 1) throw new TypeError('Failed to fetch');
          if (attempts === 2) {
            started.resolve();
            const response = await reply.promise;
            answered = true;
            return response;
          }
          return Response.json({
            items: reentryStarted
              ? [{ name: 'recovered-after-reentry', count: 1, isLeaf: true }]
              : [],
            truncated: false,
          });
        })();
        requests.push(request);
        return request;
      }),
    );
    const { observed } = await openWithQuery('tag:');

    act(() => notifyConnectionRecovered());
    await started.promise;
    await act(async () => {});
    expect(attempts).toBe(2);
    expect(answered).toBe(false);
    expect(screen.getAllByText(OFFLINE)).toHaveLength(1);
    observed.finish();
    expect(observed.violations).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'By tag' }));
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'By tag' }).getAttribute('aria-pressed')).toBe(
        'false',
      ),
    );
    expect(screen.getByRole('combobox')).toHaveProperty('value', '');
    expect(screen.queryByText(OFFLINE)).toBeNull();
    await act(async () => {
      reply.resolve(Response.json({ items: [], truncated: false }));
      await Promise.allSettled(requests);
    });
    expect(answered).toBe(true);

    reentryStarted = true;
    fireEvent.click(screen.getByRole('button', { name: 'By tag' }));
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'By tag' }).getAttribute('aria-pressed')).toBe(
        'true',
      ),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('option', { name: /recovered-after-reentry/ })).not.toBeNull(),
    );
    expect(screen.getByRole('option', { name: /recovered-after-reentry/ })).toBeVisible();
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });

  test.each([
    {
      mode: 'tag list',
      query: 'tag:',
      targetPath: '/tags',
      failureText: /Failed to load tags/,
    },
    {
      mode: 'tagged documents',
      query: 'tag:topic',
      targetPath: '/tags/documents',
      failureText: /Failed to load docs/,
    },
  ])(
    'a timed-out $mode retry keeps the offline explanation',
    async ({ query, targetPath, failureText }) => {
      const started = Promise.withResolvers<AbortSignal | null | undefined>();
      const reply = Promise.withResolvers<Response>();
      const apiStarted = Promise.withResolvers<void>();
      const apiReply = Promise.withResolvers<void>();
      const requests: Promise<Response>[] = [];
      let attempts = 0;
      const apiFailure = () =>
        Response.json(
          {
            defined: false,
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Internal server error',
          },
          { status: 500 },
        );
      onTestFinished(async () => {
        cleanup();
        await act(async () => {
          reply.resolve(apiFailure());
          apiReply.resolve();
          await Promise.allSettled(requests);
        });
      });
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const request = (async () => {
            const path = requestUrl(input).pathname;
            if (!path.endsWith(targetPath)) {
              if (path.endsWith('/tags')) {
                return Response.json({
                  items: [{ name: 'topic', count: 1, isLeaf: true }],
                  truncated: false,
                });
              }
              return Response.json({ items: [], truncated: false });
            }
            attempts += 1;
            if (attempts === 1) throw new TypeError('Failed to fetch');
            if (attempts === 2) {
              const signal = input instanceof Request ? input.signal : init?.signal;
              signal?.addEventListener('abort', () => reply.reject(signal.reason), { once: true });
              started.resolve(signal);
              return reply.promise;
            }
            apiStarted.resolve();
            await apiReply.promise;
            return apiFailure();
          })();
          requests.push(request);
          return request;
        }),
      );
      const { dialog, observed } = await openWithQuery(query);

      act(() => notifyConnectionRecovered());
      const signal = await started.promise;
      await act(async () => {});
      expect(attempts).toBe(2);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);
      expect(screen.queryAllByText(OFFLINE)).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS);
      });
      expect(signal?.aborted).toBe(true);
      expect(attempts).toBe(2);
      expect(screen.queryAllByText(OFFLINE)).toHaveLength(1);
      expect(OTHER_MESSAGE.test(dialog.innerText)).toBe(false);

      await advanceThroughNextConnectivityRetry(attempts);
      await apiStarted.promise;
      expect(attempts).toBe(3);
      observed.finish();
      expect(observed.violations).toEqual([]);
      await act(async () => {
        apiReply.resolve();
      });
      await vi.waitFor(() => expect(screen.queryByText(failureText)).not.toBeNull());
      expect(screen.queryByText(OFFLINE)).toBeNull();
    },
  );
});

describe('Cloud palette while the Brain is being set up', () => {
  test.each([
    ['a search', 'needle', '/search'],
    ['the tag list', 'tag:', '/tags'],
  ])(
    '%s says it is available when setup finishes and asks nothing, then asks once setup finishes',
    async (_name, query, route) => {
      const asked: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          asked.push(requestUrl(input).pathname);
          return route === '/search' ? searchResponse() : Response.json({ items: [] });
        }),
      );
      const askedFor = () => asked.filter((path) => path.includes(route));
      act(() => presentPendingBrain(BRAIN_ID));
      renderWithI18n(
        <TooltipProvider>
          <CommandPalette open onOpenChange={() => {}} />
        </TooltipProvider>,
      );
      fireEvent.change(screen.getByRole('combobox'), { target: { value: query } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      await vi.waitFor(() =>
        expect(screen.getByText('Available when setup finishes.')).toBeTruthy(),
      );
      expect(askedFor()).toEqual([]);

      act(() => presentPendingBrain(null));
      await vi.waitFor(() => expect(askedFor()).toHaveLength(1));
      expect(screen.queryByText('Available when setup finishes.')).toBeNull();
    },
  );
});
