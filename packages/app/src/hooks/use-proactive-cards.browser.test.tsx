import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { showSignedInProfile } from '@/cloud-web/shell-data';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import type { SignedInProfile } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import {
  leaveSignedInCloudPage,
  SIGNED_IN_ACCOUNT,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import { showOnboardingChecklist } from '@/lib/onboarding-card-store';
import {
  CORNER_CARD_SEEN_AFTER_MS,
  createProactiveCardsSession,
  createProactiveCardsStore,
  dueProactiveCard,
  type ProactiveCardsSession,
  type ProactiveCardsStore,
  STAR_CARD_MIN_AGE_MS,
} from '@/lib/proactive-cards-store';
import { useProactiveCard, useProactiveCardsCoordinator } from './use-proactive-cards';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-01T00:00:00Z');

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  leaveSignedInCloudPage();
});

function signedInWithProfilePending(): void {
  showSignedInCloudPage();
  vi.stubGlobal(
    'fetch',
    (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      }),
  );
  queryClient.setQueryData(SIGNED_IN_SESSION_KEY, {
    status: 'signed-in',
    account: SIGNED_IN_ACCOUNT,
  });
}

function profileCreated(createdAt: number): SignedInProfile {
  return {
    userId: SIGNED_IN_ACCOUNT.accountId,
    name: 'Sam',
    email: 'sam@example.com',
    image: null,
    imageSource: null,
    createdAt: new Date(createdAt).toISOString(),
    companyDomain: null,
    deactivatedAt: null,
  };
}

function freshDeviceStoreWithFiveEdits(): ProactiveCardsStore {
  let value: string | null = JSON.stringify({
    firstSeenAt: NOW - DAY_MS,
    filesCreated: 5,
  });
  const item: StoredItem = {
    read: () => value,
    write(next) {
      value = next;
      return true;
    },
    remove() {
      value = null;
      return true;
    },
    watch: () => () => {},
  };
  return createProactiveCardsStore(item);
}

function freshDeviceWithFiveEdits(): ProactiveCardsSession {
  return createProactiveCardsSession(freshDeviceStoreWithFiveEdits());
}

function Coordinator({
  session,
  cardsCanShow,
}: {
  session: ProactiveCardsSession;
  cardsCanShow: boolean;
}) {
  useProactiveCardsCoordinator({ brainOpen: true, cardsCanShow, session, now: () => NOW });
  return null;
}

function mount(session: ProactiveCardsSession, cardsCanShow = true) {
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Coordinator session={session} cardsCanShow={cardsCanShow} />
    </QueryClientProvider>,
  );
  return (next: boolean) =>
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Coordinator session={session} cardsCanShow={next} />
      </QueryClientProvider>,
    );
}

test('decides at open from the signed-in session, and a profile that loads later starts nothing', () => {
  signedInWithProfilePending();
  const session = freshDeviceWithFiveEdits();
  mount(session);
  expect(session.decided()).toBe(true);

  act(() =>
    showSignedInProfile(SIGNED_IN_ACCOUNT, profileCreated(NOW - STAR_CARD_MIN_AGE_MS * 10)),
  );
  expect(session.card()).toBeNull();
});

test('holds the decision while cards cannot show, and makes it once they can', () => {
  signedInWithProfilePending();
  const session = freshDeviceWithFiveEdits();
  const showCards = mount(session, false);
  expect(session.decided()).toBe(false);
  showCards(true);
  expect(session.decided()).toBe(true);
});

const OLD_ACCOUNT = {
  kind: 'signed-in',
  accountId: SIGNED_IN_ACCOUNT.accountId,
  createdAt: new Date(NOW - STAR_CARD_MIN_AGE_MS * 10).toISOString(),
  subscription: 'not-subscribed',
} as const;

function ShownCard({ session }: { session: ProactiveCardsSession }) {
  return <p>{useProactiveCard(session) ?? 'no card'}</p>;
}

test('a card already showing hides when a checklist appears, stays away after it goes, and is not counted as shown', () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const store = freshDeviceStoreWithFiveEdits();
  const session = createProactiveCardsSession(store);
  const view = render(<ShownCard session={session} />);
  act(() => session.decide({ account: OLD_ACCOUNT, now: NOW }));
  const card = session.card();
  expect(card).not.toBeNull();
  expect(view.container.textContent).toBe(card);

  let hide = () => {};
  act(() => {
    hide = showOnboardingChecklist();
  });
  expect(view.container.textContent).toBe('no card');
  act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS));
  act(hide);

  expect(view.container.textContent).toBe('no card');
  act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS));
  expect(store.getSnapshot().doneAt).toMatchObject({ star: null });
});

test('a card counts as shown once it has been on screen for a few seconds', () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const store = freshDeviceStoreWithFiveEdits();
  const session = createProactiveCardsSession(store);
  render(<ShownCard session={session} />);
  act(() => session.decide({ account: OLD_ACCOUNT, now: NOW }));
  act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS - 1));
  expect(store.getSnapshot().doneAt).toMatchObject({ star: null });

  act(() => vi.advanceTimersByTime(1));

  expect(store.getSnapshot().doneAt.star).not.toBeNull();
});

function CardOnScreen({
  session,
  onScreen,
}: {
  session: ProactiveCardsSession;
  onScreen: boolean;
}) {
  return <p>{useProactiveCard(session, { onScreen }) ?? 'no card'}</p>;
}

test('only time a card is on screen counts toward it being shown', () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const store = freshDeviceStoreWithFiveEdits();
  const session = createProactiveCardsSession(store);
  const view = render(<CardOnScreen session={session} onScreen={false} />);
  act(() => session.decide({ account: OLD_ACCOUNT, now: NOW }));
  act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS * 2));
  expect(store.getSnapshot().doneAt).toMatchObject({ star: null });

  view.rerender(<CardOnScreen session={session} onScreen />);
  act(() => vi.advanceTimersByTime(CORNER_CARD_SEEN_AFTER_MS));

  expect(store.getSnapshot().doneAt.star).not.toBeNull();
});

test('a card due while a checklist is showing does not appear once the checklist goes', () => {
  const store = freshDeviceStoreWithFiveEdits();
  expect(dueProactiveCard(store.read(), OLD_ACCOUNT, NOW)).not.toBeNull();
  const session = createProactiveCardsSession(store);
  const hide = showOnboardingChecklist();
  const view = render(<ShownCard session={session} />);
  act(() => session.decide({ account: OLD_ACCOUNT, now: NOW }));
  expect(view.container.textContent).toBe('no card');

  act(hide);

  expect(view.container.textContent).toBe('no card');
});

test('a checklist that came and went before the decision leaves no card for this launch', () => {
  const store = freshDeviceStoreWithFiveEdits();
  const session = createProactiveCardsSession(store);
  const view = render(<ShownCard session={session} />);
  let hide = () => {};
  act(() => {
    hide = showOnboardingChecklist();
  });
  act(hide);
  act(() => session.decide({ account: OLD_ACCOUNT, now: NOW }));

  expect(view.container.textContent).toBe('no card');
  expect(store.getSnapshot().doneAt).toMatchObject({ star: null });
});
