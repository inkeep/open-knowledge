import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import type { LocalBrains, LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import {
  focusManager,
  onlineManager,
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { createDesktopClients, type DesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { endAccountRoots } from '@/lib/data/query-roots';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BackgroundProcessMessage } from './desktop-window/background-process-message';
import { ShellDirection } from './ShellDirection';
import { ThisMacHomeScreen, type ThisMacHomeScreenInputs } from './ThisMacHomeScreen';
import {
  folderArrival,
  localBrain,
  THIS_MAC_HOME_PATH,
  thisMacHomeInputs,
} from './this-mac-home.test-helper';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;

const RECONNECT_BUDGET_MS = subscriptionRetryDelayMs(0, 1) + 1_000;

const LONG_AWAY_MS = 60 * 60 * 1000;

type ListAnswer = LocalBrains | Response;

interface DesktopWindow {
  readonly endpoint: LocalEndpointStandIn;
  readonly clients: DesktopClients;
  readonly queries: QueryClient;
  listReads(): number;
  answer(next: () => ListAnswer | Promise<ListAnswer>): void;
  answerBrains(brains: readonly LocalListedBrain[]): void;
  answerListFailure(): void;
}

function listFailure(): Response {
  const failed = publicApiErrorEnvelope(
    'INTERNAL_SERVER_ERROR',
    'This computer’s brains could not be listed.',
  );
  return new Response(failed.body, { status: failed.status, headers: failed.headers });
}

function openDesktopWindow(): DesktopWindow {
  const endpoint = createLocalEndpointStandIn();
  const clients = createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs });
  installClients(clients);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  let reads = 0;
  let answer: () => ListAnswer | Promise<ListAnswer> = () => ({ items: [], nextCursor: null });
  endpoint.answerLocal('brains.list', () => {
    reads += 1;
    return answer();
  });
  return {
    endpoint,
    clients,
    queries,
    listReads: () => reads,
    answer(next) {
      answer = next;
    },
    answerBrains(brains) {
      answer = () => ({ items: [...brains], nextCursor: null });
    },
    answerListFailure() {
      answer = listFailure;
    },
  };
}

function screenInputs(): ThisMacHomeScreenInputs {
  const { brains: _list, ...inputs } = thisMacHomeInputs();
  return inputs;
}

function renderInWindow(queries: QueryClient, page: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => page }),
    history: createMemoryHistory({ initialEntries: [THIS_MAC_HOME_PATH] }),
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  return renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellDirection>
        <RouterProvider router={router} />
      </ShellDirection>
    </QueryClientProvider>,
  );
}

function jumpBackIn() {
  return within(screen.getByRole('region', { name: 'Jump back in' }));
}

function cardNames() {
  return jumpBackIn()
    .queryAllByRole('link')
    .map((link) => link.textContent);
}

function placeholderCount() {
  return document.querySelectorAll('[data-slot="skeleton"]').length;
}

function actionNames() {
  return within(screen.getByRole('main'))
    .queryAllByRole('button')
    .map((button) => button.textContent);
}

function failureShown() {
  return screen.queryByText("Brains couldn't be loaded.") !== null;
}

async function failedReadRendered(desktop: DesktopWindow, failures: number) {
  await expect
    .poll(
      () =>
        desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.errorUpdateCount,
    )
    .toBe(failures);
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

async function eventStreamOpen(desktop: DesktopWindow, states: readonly string[] = ['open']) {
  await expect
    .poll(() => desktop.endpoint.connections.map(({ state }) => state), {
      timeout: RECONNECT_BUDGET_MS,
    })
    .toEqual(states);
}

async function waitForInitialBrainReads(desktop: DesktopWindow) {
  await eventStreamOpen(desktop);
  await expect.poll(() => desktop.listReads()).toBe(2);
  await expect
    .poll(
      () => desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.fetchStatus,
    )
    .toBe('idle');
}

async function returnToWindow() {
  onTestFinished(() => focusManager.setFocused(undefined));
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

function firstJumpBackIn(): Promise<{ cards: string[]; placeholders: number }> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const region = screen.queryByRole('region', { name: 'Jump back in' });
      if (region === null) return;
      observer.disconnect();
      resolve({
        cards: within(region)
          .queryAllByRole('link')
          .map((link) => link.textContent ?? ''),
        placeholders: region.querySelectorAll('[data-slot="skeleton"]').length,
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

const atlas = localBrain('brn_atlas', 'Atlas', { lastOpenedAt: '2026-11-14T10:00:00.000Z' });
const beta = localBrain('brn_beta', 'Beta', { lastOpenedAt: '2026-11-16T09:00:00.000Z' });
const cedar = localBrain('brn_cedar', 'Cedar');

test('shows the brains this computer lists, in the order Home gives them', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([cedar, atlas, beta]);

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas', 'Cedar']));
  expect(placeholderCount()).toBe(0);
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);
});

test('shows the brains while the computer is offline, since the list never leaves it', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  onTestFinished(() => onlineManager.setOnline(true));
  onlineManager.setOnline(false);

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
});

test('shows the empty Home when this computer lists no brains', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([]);

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  expect(
    await screen.findByRole('heading', { level: 1, name: 'Welcome to OpenKnowledge' }),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: /^New brain/ })).toBeVisible();
});

test('shows the loading cards until the first answer arrives', async () => {
  const desktop = openDesktopWindow();
  const first = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => first.promise);

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  await expect.poll(() => desktop.listReads()).toBe(1);
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  expect(placeholderCount()).toBe(3);
  expect(actionNames()).toEqual(['New brain', 'Open folder', 'Open file']);

  first.resolve({ items: [atlas], nextCursor: null });
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  expect(placeholderCount()).toBe(0);
});

test('keeps the loading cards, with no failure, while the background process is still starting, then shows the list once it serves', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  desktop.endpoint.holdNoneYet();

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  await screen.findByRole('heading', { level: 1 });
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  expect(placeholderCount()).toBe(3);
  expect(desktop.listReads()).toBe(0);
  expect(failureShown()).toBe(false);

  desktop.endpoint.serve();

  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);
  expect(failureShown()).toBe(false);
});

test('shows the list in its first render when Home opens again in a window that showed it, after a sign-out and however long ago', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const first = renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas']));
  first.unmount();
  endAccountRoots(desktop.queries);
  await act(() => vi.advanceTimersByTimeAsync(LONG_AWAY_MS));

  const shown = firstJumpBackIn();
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);

  expect(await shown).toEqual({ cards: ['Beta', 'Atlas'], placeholders: 0 });
});

test('reads the list again when the background process says it changed, and when its event stream comes back', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await waitForInitialBrainReads(desktop);

  desktop.answerBrains([atlas, beta]);
  desktop.endpoint.sendEvent('brains');

  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas']));
  expect(desktop.listReads()).toBe(3);

  desktop.answerBrains([beta]);
  desktop.endpoint.dropEvents();

  await eventStreamOpen(desktop, ['closed', 'open']);
  await waitFor(() => expect(cardNames()).toEqual(['Beta']));
  expect(desktop.listReads()).toBe(4);
});

test('never reads the list again on a timer', async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldAdvanceTime: true,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await waitForInitialBrainReads(desktop);

  await act(() => vi.advanceTimersByTimeAsync(LONG_AWAY_MS));

  expect(desktop.listReads()).toBe(2);
  desktop.endpoint.sendEvent('brains');
  await expect.poll(() => desktop.listReads()).toBe(3);
});

test('reads the list again when the window is returned to', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await waitForInitialBrainReads(desktop);

  desktop.answerBrains([atlas, cedar]);
  await returnToWindow();

  await waitFor(() => expect(cardNames()).toEqual(['Atlas', 'Cedar']));
  expect(desktop.listReads()).toBe(3);
});

test('keeps the cards it shows, and says nothing, when a later read fails', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas']));
  await waitForInitialBrainReads(desktop);

  desktop.answerListFailure();
  desktop.endpoint.sendEvent('brains');
  await failedReadRendered(desktop, 1);

  expect(desktop.listReads()).toBe(3);
  expect(cardNames()).toEqual(['Beta', 'Atlas']);
  expect(failureShown()).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();

  desktop.endpoint.becomeUnavailable();
  await returnToWindow();
  await failedReadRendered(desktop, 2);

  expect(desktop.listReads()).toBe(3);
  expect(cardNames()).toEqual(['Beta', 'Atlas']);
  expect(failureShown()).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('says the brains could not be loaded in the cards’ place, keeps the greeting and the actions, and Try again reads the list again', async () => {
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  const inputs = screenInputs();
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...inputs} />);

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent("Brains couldn't be loaded.");
  expect(jumpBackIn().getByRole('alert')).toBe(alert);
  expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('data-slot', 'arrival-heading');
  expect(placeholderCount()).toBe(0);
  const page = within(screen.getByRole('main'));
  expect(page.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'New brain',
    'Open folder',
    'Open file',
    'Try again',
  ]);
  await userEvent.click(page.getByRole('button', { name: 'New brain' }));
  await userEvent.click(page.getByRole('button', { name: 'Open folder' }));
  await userEvent.click(page.getByRole('button', { name: 'Open file' }));
  expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
  expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith();
  expect(inputs.openFile).toHaveBeenCalledExactlyOnceWith();

  await waitForInitialBrainReads(desktop);
  const retry = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => retry.promise);
  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await userEvent.click(tryAgain);
  await expect.poll(() => desktop.listReads()).toBe(3);

  expect(jumpBackIn().getByRole('alert')).toHaveTextContent("Brains couldn't be loaded.");
  expect(document.activeElement).toBe(tryAgain);

  retry.resolve({ items: [atlas], nextCursor: null });

  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  expect(failureShown()).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
});

test('keeps the loading cards, with no failure of its own, while the background process cannot be reached, and shows the list once it serves again', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  desktop.clients.signals.subscribe(() => {});
  await eventStreamOpen(desktop);
  desktop.endpoint.becomeUnavailable();

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await failedReadRendered(desktop, 1);

  expect(desktop.listReads()).toBe(0);
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  expect(placeholderCount()).toBe(3);
  expect(failureShown()).toBe(false);
  expect(actionNames()).toEqual(['New brain', 'Open folder', 'Open file']);

  desktop.endpoint.serve();

  await waitFor(() => expect(cardNames()).toEqual(['Atlas']), { timeout: RECONNECT_BUDGET_MS });
  expect(desktop.listReads()).toBe(1);
});

test('keeps the loading cards, with no failure, when a read it sent gets no answer because the connection fails', async () => {
  const desktop = openDesktopWindow();
  desktop.answer(() => Promise.reject(new TypeError('Failed to fetch')));

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await failedReadRendered(desktop, 2);

  expect(desktop.listReads()).toBe(2);
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  expect(placeholderCount()).toBe(3);
  expect(failureShown()).toBe(false);
});

test('Home shows the background process recovery page in place of loading cards and the toast', async () => {
  const desktop = openDesktopWindow();
  desktop.endpoint.holdNoneYet();
  desktop.endpoint.setBackgroundHostStatus('connecting');
  renderInWindow(
    desktop.queries,
    <>
      <ThisMacHomeScreen {...screenInputs()} />
      <BackgroundProcessMessage />
      <BaseToaster />
    </>,
  );
  expect(await screen.findByRole('region', { name: 'Jump back in' })).toBeVisible();

  act(() => desktop.endpoint.setBackgroundHostStatus('could-not-start'));

  const heading = await screen.findByRole('heading', {
    name: "Can't open a brain on this computer right now",
  });
  const recoveryPage = within(screen.getByRole('main'));
  expect(recoveryPage.getByRole('alert')).toContainElement(heading);
  expect(await recoveryPage.findByRole('button', { name: 'Try again' })).toBeVisible();
  expect(await recoveryPage.findByRole('button', { name: 'Report a problem' })).toBeVisible();
  expect(recoveryPage.queryByRole('region', { name: 'Jump back in' })).toBeNull();
  expect(
    screen.queryByText("OpenKnowledge can't open a brain on this computer right now."),
  ).toBeNull();
  await waitFor(() => expect(heading).toHaveFocus());
});

test('focus kept outside the page stays there when Home turns into the recovery page', async () => {
  const outside = document.createElement('input');
  outside.setAttribute('aria-label', 'Find');
  document.body.append(outside);
  onTestFinished(() => outside.remove());
  const desktop = openDesktopWindow();
  desktop.endpoint.holdNoneYet();
  desktop.endpoint.setBackgroundHostStatus('connecting');
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  expect(await screen.findByRole('region', { name: 'Jump back in' })).toBeVisible();
  outside.focus();
  expect(outside).toHaveFocus();

  act(() => desktop.endpoint.setBackgroundHostStatus('could-not-start'));

  expect(
    await screen.findByRole('heading', { name: "Can't open a brain on this computer right now" }),
  ).toBeVisible();
  expect(outside).toHaveFocus();
});

test('Home returns to its brains and restores heading focus when the background process comes back', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  desktop.endpoint.holdNoneYet();
  desktop.endpoint.setBackgroundHostStatus('could-not-start');
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  const retry = await screen.findByRole('button', { name: 'Try again' });
  retry.focus();
  expect(retry).toHaveFocus();

  act(() => desktop.endpoint.setBackgroundHostStatus('connecting'));

  expect(await screen.findByRole('region', { name: 'Jump back in' })).toBeVisible();
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());

  act(() => desktop.endpoint.setBackgroundHostStatus('running'));
  desktop.endpoint.serve();

  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  expect(screen.queryByRole('button', { name: 'Report a problem' })).toBeNull();
});

function ArrivalRoute({
  inputs,
  arrival: handed,
}: {
  inputs: ThisMacHomeScreenInputs;
  arrival: ThisMacArrival;
}) {
  const [arrival, setArrival] = useState<ThisMacArrival | null>(handed);
  return (
    <ThisMacHomeScreen
      {...inputs}
      arrival={arrival}
      dismissArrival={() => {
        inputs.dismissArrival();
        setArrival(null);
      }}
    />
  );
}

function browserStorage() {
  return { local: { ...localStorage }, session: { ...sessionStorage } };
}

test('shows the arrival it is handed until it is dismissed, and keeps nothing of it: a remount shows only what it is handed again', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  const storedBefore = browserStorage();
  const arrival = folderArrival('folder-not-a-brain', '/Users/ana/Documents/Notes');
  const message = "Notes isn't a brain on this device.";
  const inputs = screenInputs();

  const withoutArrival = renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  const cachedBefore = desktop.queries.getQueriesData({});
  withoutArrival.unmount();

  const routed = renderInWindow(
    desktop.queries,
    <ArrivalRoute inputs={inputs} arrival={arrival} />,
  );
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss', description: message }));

  expect(inputs.dismissArrival).toHaveBeenCalledExactlyOnceWith();
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  routed.unmount();

  const withNone = renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  withNone.unmount();

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} arrival={arrival} />);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  expect(screen.getByRole('button', { name: 'Dismiss', description: message })).toBeVisible();

  expect(browserStorage()).toEqual(storedBefore);
  expect(desktop.queries.getQueriesData({})).toEqual(cachedBefore);
});

function SecondReader() {
  const list = useQuery(thisComputerBrainsReadOptions());
  return (
    <ul aria-label="This Mac's brains">
      {list.data?.map((brain) => (
        <li key={brain.id}>{brain.name}</li>
      ))}
    </ul>
  );
}

function secondReaderRows() {
  return within(screen.getByRole('list', { name: "This Mac's brains" }))
    .queryAllByRole('listitem')
    .map((row) => row.textContent);
}

test('a second reader of the list shares its answer and its refresh with Home', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  renderInWindow(
    desktop.queries,
    <>
      <SecondReader />
      <ThisMacHomeScreen {...screenInputs()} />
    </>,
  );

  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas']));
  expect(secondReaderRows()).toEqual(['Atlas', 'Beta']);
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);

  desktop.answerBrains([atlas, beta, cedar]);
  desktop.endpoint.sendEvent('brains');

  await waitFor(() => expect(secondReaderRows()).toEqual(['Atlas', 'Beta', 'Cedar']));
  expect(cardNames()).toEqual(['Beta', 'Atlas', 'Cedar']);
  expect(desktop.listReads()).toBe(3);
});

test('offers New brain, Open folder and Open file while the background process serves nothing yet, and no New file', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  desktop.endpoint.holdNoneYet();
  const inputs = screenInputs();

  renderInWindow(desktop.queries, <ThisMacHomeScreen {...inputs} />);
  await screen.findByRole('heading', { level: 1 });

  expect(desktop.listReads()).toBe(0);
  expect(actionNames()).toEqual(['New brain', 'Open folder', 'Open file']);
  const main = within(screen.getByRole('main'));
  await userEvent.click(main.getByRole('button', { name: 'New brain' }));
  await userEvent.click(main.getByRole('button', { name: 'Open folder' }));
  await userEvent.click(main.getByRole('button', { name: 'Open file' }));
  expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
  expect(inputs.openFolder).toHaveBeenCalledExactlyOnceWith();
  expect(inputs.openFile).toHaveBeenCalledExactlyOnceWith();
  expect(main.queryByRole('button', { name: 'New file' })).toBeNull();
});

test('moves focus to the heading when Try again ends without an answer because the background process went away', async () => {
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  desktop.clients.signals.subscribe(() => {});
  renderInWindow(desktop.queries, <ThisMacHomeScreen {...screenInputs()} />);
  await screen.findByRole('alert');
  await eventStreamOpen(desktop);
  desktop.endpoint.becomeUnavailable();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await failedReadRendered(desktop, 2);

  await waitFor(() => expect(failureShown()).toBe(false));
  expect(jumpBackIn().getByText('Loading')).toBeInTheDocument();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
});
