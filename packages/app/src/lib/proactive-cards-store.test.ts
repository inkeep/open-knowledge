import { describe, expect, it } from 'vitest';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import {
  createProactiveCardsSession,
  createProactiveCardsStore,
  type MarketingSubscription,
  NEWSLETTER_CARD_MAX_WAIT_MS,
  type ProactiveCardsAccount,
  type ProactiveCardsStore,
} from './proactive-cards-store';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-06-01T00:00:00Z');
const SIGNED_OUT: ProactiveCardsAccount = { kind: 'signed-out' };

function signedInAs(
  subscription: MarketingSubscription,
  accountId = 'usr_reader',
): ProactiveCardsAccount {
  return { kind: 'signed-in', accountId, createdAt: new Date(T0).toISOString(), subscription };
}

function memoryItem(initial: string | null = null) {
  let value = initial;
  const watchers = new Set<(value: string | null) => void>();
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
    watch(onChange) {
      watchers.add(onChange);
      return () => watchers.delete(onChange);
    },
  };
  return {
    item,
    raw: () => value,
    writeElsewhere(next: string) {
      value = next;
      for (const watcher of watchers) watcher(next);
    },
    writeUnannounced(next: string) {
      value = next;
    },
  };
}

const STAR_DUE = JSON.stringify({
  firstSeenAt: T0,
  filesCreated: 5,
});

const NEWSLETTER_DUE = JSON.stringify({ doneAt: { star: T0, feedback: T0 } });

function createFiles(store: ProactiveCardsStore, count: number): void {
  for (let i = 0; i < count; i++) store.noteFileCreated();
}

function decideAt(
  store: ProactiveCardsStore,
  now: number,
  account: ProactiveCardsAccount = SIGNED_OUT,
) {
  const session = createProactiveCardsSession(store);
  session.decide({ account, now });
  return session.card();
}

function showAt(
  store: ProactiveCardsStore,
  now: number,
  account: ProactiveCardsAccount = SIGNED_OUT,
) {
  const session = createProactiveCardsSession(store);
  session.decide({ account, now });
  const card = session.card();
  if (card !== null) session.seen(card, now);
  return card;
}

describe('proactive cards', () => {
  it('shows Spread the word 3 days after the first brain opened, once 5 files were created', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 4);
    expect(createProactiveCardsSession(store).card()).toBeNull();
    const early = createProactiveCardsSession(store);
    early.decide({ account: SIGNED_OUT, now: T0 + 5 * DAY });
    expect(early.card()).toBeNull();

    store.noteFileCreated();
    expect(decideAt(store, T0 + 3 * DAY - 1)).toBeNull();
    expect(decideAt(store, T0 + 3 * DAY)).toBe('star');
  });

  it('stops counting at five', () => {
    const storage = memoryItem();
    const store = createProactiveCardsStore(storage.item);
    createFiles(store, 9);
    expect(JSON.parse(storage.raw() ?? '{}')).toMatchObject({ filesCreated: 5 });
  });

  it('times Spread the word from sign-up when signed in, not from the first brain opened', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0 - 30 * DAY);
    createFiles(store, 5);
    const signedIn = (createdAt: number): ProactiveCardsAccount => ({
      kind: 'signed-in',
      accountId: 'usr_reader',
      createdAt: new Date(createdAt).toISOString(),
      subscription: 'loading',
    });
    expect(decideAt(store, T0, signedIn(T0 - 2 * DAY))).toBeNull();
    expect(decideAt(store, T0, signedIn(T0 - 3 * DAY))).toBe('star');
  });

  it('times Spread the word from the first brain opened when the account has no creation time', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 5);
    const noCreatedAt: ProactiveCardsAccount = {
      kind: 'signed-in',
      accountId: 'usr_reader',
      createdAt: null,
      subscription: 'loading',
    };
    expect(decideAt(store, T0 + 3 * DAY - 1, noCreatedAt)).toBeNull();
    expect(decideAt(store, T0 + 3 * DAY, noCreatedAt)).toBe('star');
  });

  it('chains feedback 3 days after Spread the word and the newsletter 7 days after feedback', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 5);
    const starShown = T0 + 3 * DAY;
    expect(showAt(store, starShown)).toBe('star');

    expect(decideAt(store, starShown + 3 * DAY - 1)).toBeNull();
    const feedbackShown = starShown + 3 * DAY;
    expect(showAt(store, feedbackShown)).toBe('feedback');

    expect(decideAt(store, feedbackShown + 7 * DAY - 1)).toBeNull();
    expect(showAt(store, feedbackShown + 7 * DAY)).toBe('newsletter');
    expect(decideAt(store, feedbackShown + 100 * DAY)).toBeNull();
  });

  it('holds every later card back until Spread the word has shown', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 2);
    expect(decideAt(store, T0 + 365 * DAY)).toBeNull();
  });

  it('counts a Help menu send as done and starts the next clock from it', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 5);
    expect(showAt(store, T0 + 3 * DAY)).toBe('star');
    const sentFromMenu = T0 + 4 * DAY;
    store.markDone('feedback', sentFromMenu);
    expect(decideAt(store, T0 + 10 * DAY)).toBeNull();
    expect(decideAt(store, sentFromMenu + 7 * DAY)).toBe('newsletter');
  });

  it('never offers the newsletter to signed-out people on a device someone signed in on', () => {
    const flaggedStore = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    flaggedStore.markSignedInHere();
    expect(decideAt(flaggedStore, T0 + 30 * DAY)).toBeNull();

    const freshStore = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    expect(decideAt(freshStore, T0 + 30 * DAY)).toBe('newsletter');
  });

  it('offers the newsletter to a signed-in account that has not subscribed, 7 days after feedback', () => {
    const store = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    store.markSignedInHere();
    const account = signedInAs('not-subscribed');
    expect(decideAt(store, T0 + 7 * DAY - 1, account)).toBeNull();
    expect(showAt(store, T0 + 7 * DAY, account)).toBe('newsletter');
    expect(decideAt(store, T0 + 100 * DAY, account)).toBeNull();
  });

  it('never offers the newsletter to a subscribed account, even on a device that never showed it', () => {
    const storage = memoryItem(NEWSLETTER_DUE);
    const store = createProactiveCardsStore(storage.item);
    expect(decideAt(store, T0 + 30 * DAY, signedInAs('subscribed'))).toBeNull();
    expect(decideAt(store, T0 + 365 * DAY, signedInAs('subscribed'))).toBeNull();
    expect(store.getSnapshot().doneAt.newsletter).toBeNull();
  });

  it('skips the newsletter for a session that cannot learn whether the account subscribed', () => {
    const store = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    expect(decideAt(store, T0 + 30 * DAY, signedInAs('unavailable'))).toBeNull();
    expect(decideAt(store, T0 + 31 * DAY, signedInAs('not-subscribed'))).toBe('newsletter');
  });

  it('waits a short while to learn whether the account subscribed, then offers the newsletter', () => {
    const store = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    const session = createProactiveCardsSession(store);
    const opened = T0 + 30 * DAY;
    session.decide({ account: signedInAs('loading'), now: opened });
    expect(session.decided()).toBe(false);
    expect(session.card()).toBeNull();

    session.decide({
      account: signedInAs('not-subscribed'),
      now: opened + NEWSLETTER_CARD_MAX_WAIT_MS,
    });
    expect(session.card()).toBe('newsletter');
  });

  it('leaves the newsletter for the next session when the answer comes too late', () => {
    const store = createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item);
    const session = createProactiveCardsSession(store);
    const opened = T0 + 30 * DAY;
    session.decide({ account: signedInAs('loading'), now: opened });
    session.decide({
      account: signedInAs('not-subscribed'),
      now: opened + NEWSLETTER_CARD_MAX_WAIT_MS + 1,
    });
    expect(session.decided()).toBe(true);
    expect(session.card()).toBeNull();
    expect(decideAt(store, opened + DAY, signedInAs('not-subscribed'))).toBe('newsletter');
  });

  it('does not wait on the subscription to show the cards before the newsletter', () => {
    const store = createProactiveCardsStore(memoryItem(STAR_DUE).item);
    expect(decideAt(store, T0 + 3 * DAY, signedInAs('loading'))).toBe('star');
  });

  it.each([
    ['someone signs in', SIGNED_OUT, signedInAs('not-subscribed')],
    ['they sign out', signedInAs('not-subscribed'), SIGNED_OUT],
    ['another account signs in', signedInAs('not-subscribed'), signedInAs('loading', 'usr_other')],
  ])('closes a shown newsletter when %s', (_change, shownTo, next) => {
    const session = createProactiveCardsSession(
      createProactiveCardsStore(memoryItem(NEWSLETTER_DUE).item),
    );
    session.decide({ account: shownTo, now: T0 + 30 * DAY });
    session.accountSeen(shownTo);
    expect(session.card()).toBe('newsletter');
    session.accountSeen(next);
    expect(session.card()).toBeNull();
  });

  it('offers a card again next launch when this session never got to show it', () => {
    const storage = memoryItem(STAR_DUE);
    expect(decideAt(createProactiveCardsStore(storage.item), T0 + 3 * DAY)).toBe('star');
    expect(storage.raw()).toBe(STAR_DUE);

    expect(decideAt(createProactiveCardsStore(storage.item), T0 + 3 * DAY + 1)).toBe('star');
  });

  it('counts a card closed before it was seen as done', () => {
    const store = createProactiveCardsStore(memoryItem(STAR_DUE).item);
    const session = createProactiveCardsSession(store);
    session.decide({ account: SIGNED_OUT, now: T0 + 3 * DAY });
    session.close(T0 + 3 * DAY + 1);
    expect(session.card()).toBeNull();
    expect(store.getSnapshot().doneAt.star).toBe(T0 + 3 * DAY + 1);
  });

  it('decides once per session and never brings a card up later in it', () => {
    const store = createProactiveCardsStore(memoryItem().item);
    store.recordFirstSeen(T0);
    createFiles(store, 4);
    const session = createProactiveCardsSession(store);
    session.decide({ account: SIGNED_OUT, now: T0 + 3 * DAY });
    store.noteFileCreated();
    session.decide({ account: SIGNED_OUT, now: T0 + 4 * DAY });
    expect(session.decided()).toBe(true);
    expect(session.card()).toBeNull();
  });

  it('does not bring a shown card back after the app quits without closing it', () => {
    const storage = memoryItem();
    const first = createProactiveCardsStore(storage.item);
    first.recordFirstSeen(T0);
    createFiles(first, 5);
    expect(showAt(first, T0 + 3 * DAY)).toBe('star');

    const afterRelaunch = createProactiveCardsStore(memoryItem(storage.raw()).item);
    expect(decideAt(afterRelaunch, T0 + 3 * DAY + 1)).toBeNull();
  });

  it('keeps what another window recorded when this one writes, without being told of it', () => {
    const storage = memoryItem();
    const store = createProactiveCardsStore(storage.item);
    store.recordFirstSeen(T0);
    storage.writeUnannounced(
      JSON.stringify({ firstSeenAt: T0, filesCreated: 2, doneAt: { star: T0 } }),
    );
    store.noteFileCreated();
    expect(JSON.parse(storage.raw() ?? '{}')).toMatchObject({
      filesCreated: 3,
      doneAt: { star: T0 },
    });
  });

  it('offers nothing in a window that loaded before another window showed the card', () => {
    const storage = memoryItem(STAR_DUE);
    const first = createProactiveCardsStore(storage.item);
    const second = createProactiveCardsStore(storage.item);
    first.getSnapshot();
    second.getSnapshot();
    expect(showAt(first, T0 + 3 * DAY)).toBe('star');
    expect(decideAt(second, T0 + 3 * DAY)).toBeNull();
  });

  it('closes the shown card when it is completed elsewhere, and leaves it up for another card', () => {
    const store = createProactiveCardsStore(memoryItem(STAR_DUE).item);
    const session = createProactiveCardsSession(store);
    session.decide({ account: SIGNED_OUT, now: T0 + 3 * DAY });
    session.seen('star', T0 + 3 * DAY);
    expect(session.card()).toBe('star');

    session.complete('feedback', T0 + 4 * DAY);
    expect(session.card()).toBe('star');
    expect(store.getSnapshot().doneAt.feedback).toBe(T0 + 4 * DAY);

    session.complete('star', T0 + 5 * DAY);
    expect(session.card()).toBeNull();
    expect(store.getSnapshot().doneAt.star).toBe(T0 + 3 * DAY);
  });
});
