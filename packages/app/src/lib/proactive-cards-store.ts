import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { msSince } from '@/lib/time';

export const PROACTIVE_CARDS_STORAGE_NAME = 'ok-proactive-cards-v1';

export const PROACTIVE_CARDS = ['star', 'feedback', 'newsletter'] as const;

export type ProactiveCard = (typeof PROACTIVE_CARDS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

export const STAR_CARD_MIN_AGE_MS = 3 * DAY_MS;
export const STAR_CARD_MIN_CREATED_FILES = 5;
export const FEEDBACK_CARD_DELAY_MS = 3 * DAY_MS;
export const CORNER_CARD_SEEN_AFTER_MS = 3000;
export const NEWSLETTER_CARD_DELAY_MS = 7 * DAY_MS;
export const NEWSLETTER_CARD_MAX_WAIT_MS = 10_000;

export interface ProactiveCardsState {
  readonly firstSeenAt: number | null;
  readonly filesCreated: number;
  readonly signedInHere: boolean;
  readonly doneAt: Readonly<Record<ProactiveCard, number | null>>;
}

export const DEFAULT_PROACTIVE_CARDS_STATE: ProactiveCardsState = {
  firstSeenAt: null,
  filesCreated: 0,
  signedInHere: false,
  doneAt: { star: null, feedback: null, newsletter: null },
};

export type MarketingSubscription = 'loading' | 'unavailable' | 'subscribed' | 'not-subscribed';

export type ProactiveCardsAccount =
  | {
      readonly kind: 'signed-in';
      readonly accountId: string;
      readonly createdAt: string | null;
      readonly subscription: MarketingSubscription;
    }
  | { readonly kind: 'signed-out' };

function mayOfferNewsletter(state: ProactiveCardsState, account: ProactiveCardsAccount): boolean {
  if (account.kind === 'signed-out') return !state.signedInHere;
  return account.subscription === 'loading' || account.subscription === 'not-subscribed';
}

function isDue(
  card: ProactiveCard,
  state: ProactiveCardsState,
  account: ProactiveCardsAccount,
  now: number,
): boolean {
  switch (card) {
    case 'star': {
      const sinceSignUp = account.kind === 'signed-in' ? msSince(account.createdAt, now) : null;
      const sinceFirstSeen = state.firstSeenAt === null ? null : now - state.firstSeenAt;
      const age = sinceSignUp ?? sinceFirstSeen;
      return (
        age !== null &&
        age >= STAR_CARD_MIN_AGE_MS &&
        state.filesCreated >= STAR_CARD_MIN_CREATED_FILES
      );
    }
    case 'feedback':
      return state.doneAt.star !== null && now - state.doneAt.star >= FEEDBACK_CARD_DELAY_MS;
    case 'newsletter':
      return (
        mayOfferNewsletter(state, account) &&
        state.doneAt.feedback !== null &&
        now - state.doneAt.feedback >= NEWSLETTER_CARD_DELAY_MS
      );
  }
}

export function dueProactiveCard(
  state: ProactiveCardsState,
  account: ProactiveCardsAccount,
  now: number,
): ProactiveCard | null {
  for (const card of PROACTIVE_CARDS) {
    if (state.doneAt[card] !== null) continue;
    return isDue(card, state, account, now) ? card : null;
  }
  return null;
}

function asEpochMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function coerceState(parsed: unknown): ProactiveCardsState {
  if (typeof parsed !== 'object' || parsed === null) return DEFAULT_PROACTIVE_CARDS_STATE;
  const stored = parsed as Record<string, unknown>;
  const doneAt =
    typeof stored.doneAt === 'object' && stored.doneAt !== null
      ? (stored.doneAt as Record<string, unknown>)
      : {};
  return {
    firstSeenAt: asEpochMs(stored.firstSeenAt),
    filesCreated:
      typeof stored.filesCreated === 'number' && Number.isInteger(stored.filesCreated)
        ? Math.min(Math.max(stored.filesCreated, 0), STAR_CARD_MIN_CREATED_FILES)
        : 0,
    signedInHere: stored.signedInHere === true,
    doneAt: {
      star: asEpochMs(doneAt.star),
      feedback: asEpochMs(doneAt.feedback),
      newsletter: asEpochMs(doneAt.newsletter),
    },
  };
}

function parse(raw: string | null): ProactiveCardsState {
  if (raw === null) return DEFAULT_PROACTIVE_CARDS_STATE;
  try {
    return coerceState(JSON.parse(raw));
  } catch {
    return DEFAULT_PROACTIVE_CARDS_STATE;
  }
}

function merge(a: ProactiveCardsState, b: ProactiveCardsState): ProactiveCardsState {
  return {
    firstSeenAt: a.firstSeenAt ?? b.firstSeenAt,
    filesCreated: Math.max(a.filesCreated, b.filesCreated),
    signedInHere: a.signedInHere || b.signedInHere,
    doneAt: {
      star: a.doneAt.star ?? b.doneAt.star,
      feedback: a.doneAt.feedback ?? b.doneAt.feedback,
      newsletter: a.doneAt.newsletter ?? b.doneAt.newsletter,
    },
  };
}

export interface ProactiveCardsStore {
  getSnapshot(): ProactiveCardsState;
  read(): ProactiveCardsState;
  subscribe(listener: () => void): () => void;
  recordFirstSeen(now: number): void;
  noteFileCreated(): void;
  markSignedInHere(): void;
  markDone(card: ProactiveCard, now: number): void;
}

export function createProactiveCardsStore(item: StoredItem): ProactiveCardsStore {
  let loaded: ProactiveCardsState | null = null;
  let watching = false;
  const listeners = new Set<() => void>();
  const state = (): ProactiveCardsState => {
    loaded ??= parse(item.read());
    return loaded;
  };

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function update(change: (current: ProactiveCardsState) => ProactiveCardsState): void {
    const current = merge(state(), parse(item.read()));
    const next = change(current);
    loaded = next;
    if (next !== current) item.write(JSON.stringify(next));
    notify();
  }

  return {
    getSnapshot: state,
    read() {
      loaded = merge(state(), parse(item.read()));
      return loaded;
    },
    subscribe(listener) {
      if (!watching) {
        watching = true;
        item.watch((raw) => {
          loaded = merge(state(), parse(raw));
          notify();
        });
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    recordFirstSeen(now) {
      if (state().firstSeenAt !== null) return;
      update((current) =>
        current.firstSeenAt !== null ? current : { ...current, firstSeenAt: now },
      );
    },
    noteFileCreated() {
      if (state().filesCreated >= STAR_CARD_MIN_CREATED_FILES) return;
      update((current) =>
        current.filesCreated >= STAR_CARD_MIN_CREATED_FILES
          ? current
          : { ...current, filesCreated: current.filesCreated + 1 },
      );
    },
    markSignedInHere() {
      if (state().signedInHere) return;
      update((current) => (current.signedInHere ? current : { ...current, signedInHere: true }));
    },
    markDone(card, now) {
      if (state().doneAt[card] !== null) return;
      update((current) =>
        current.doneAt[card] !== null
          ? current
          : { ...current, doneAt: { ...current.doneAt, [card]: now } },
      );
    },
  };
}

export const proactiveCardsStore: ProactiveCardsStore = createProactiveCardsStore(
  localItem(PROACTIVE_CARDS_STORAGE_NAME, {
    per: 'app',
    because:
      'each card shows once per device, whoever is signed in, so signing out or switching accounts never brings one back',
  }),
);

export function noteFileCreated(): void {
  proactiveCardsStore.noteFileCreated();
}

export interface ProactiveCardsSession {
  decided(): boolean;
  card(): ProactiveCard | null;
  decide(input: { readonly account: ProactiveCardsAccount; readonly now: number }): void;
  accountSeen(account: ProactiveCardsAccount): void;
  seen(card: ProactiveCard, now: number): void;
  used(card: ProactiveCard, now: number): void;
  complete(card: ProactiveCard, now: number): void;
  close(now: number): void;
  setAside(): void;
  subscribe(listener: () => void): () => void;
}

function accountIdOf(account: ProactiveCardsAccount): string | null {
  return account.kind === 'signed-in' ? account.accountId : null;
}

export function createProactiveCardsSession(
  store: ProactiveCardsStore = proactiveCardsStore,
): ProactiveCardsSession {
  let decided = false;
  let card: ProactiveCard | null = null;
  let shownTo: string | null = null;
  let waitingSince: number | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function hide(): void {
    if (card === null) return;
    card = null;
    notify();
  }

  return {
    decided: () => decided,
    card: () => card,
    decide({ account, now }) {
      if (decided) return;
      const due = dueProactiveCard(store.read(), account, now);
      if (
        due === 'newsletter' &&
        account.kind === 'signed-in' &&
        account.subscription === 'loading'
      ) {
        waitingSince ??= now;
        return;
      }
      decided = true;
      const tooLate = waitingSince !== null && now - waitingSince > NEWSLETTER_CARD_MAX_WAIT_MS;
      card = tooLate ? null : due;
      shownTo = accountIdOf(account);
      notify();
    },
    accountSeen(account) {
      if (card === 'newsletter' && accountIdOf(account) !== shownTo) hide();
    },
    seen(shown, now) {
      if (card === shown) store.markDone(shown, now);
    },
    used(done, now) {
      store.markDone(done, now);
    },
    complete(done, now) {
      store.markDone(done, now);
      if (card === done) hide();
    },
    close(now) {
      if (card !== null) store.markDone(card, now);
      hide();
    },
    setAside() {
      decided = true;
      waitingSince = null;
      hide();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// precedent #project-scope-as-one-unit app-wide: the app decides once per session, so the decision outlives brain switches.
export const proactiveCardsSession: ProactiveCardsSession = createProactiveCardsSession();
