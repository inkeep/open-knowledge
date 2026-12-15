import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import {
  type SignedInAccountRead,
  signedInSessionQueryOptions,
  useSignedInAccount,
} from '@/cloud-web/shell-data';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { useOnboardingChecklistShowing } from '@/lib/onboarding-card-store';
import {
  CORNER_CARD_SEEN_AFTER_MS,
  type MarketingSubscription,
  type ProactiveCard,
  type ProactiveCardsAccount,
  type ProactiveCardsSession,
  type ProactiveCardsStore,
  proactiveCardsSession,
  proactiveCardsStore,
} from '@/lib/proactive-cards-store';
import { useKnownMarketingSubscription } from '@/lib/use-marketing-subscription';

function subscriptionOf(
  profile: SignedInAccountRead,
  subscription: MarketingSubscription,
): MarketingSubscription {
  if (profile.data !== undefined) return subscription;
  return profile.isError ? 'unavailable' : 'loading';
}

export function useProactiveCardsCoordinator({
  brainOpen,
  cardsCanShow,
  store = proactiveCardsStore,
  session = proactiveCardsSession,
  now = Date.now,
}: {
  brainOpen: boolean;
  cardsCanShow: boolean;
  store?: ProactiveCardsStore;
  session?: ProactiveCardsSession;
  now?: () => number;
}): void {
  const ended = useAccountSessionEnded();
  const sessionAnswer = useQuery({ ...signedInSessionQueryOptions(), enabled: !ended });
  const profile = useSignedInAccount();
  const knownSubscription = useKnownMarketingSubscription();
  const accountId =
    !ended && sessionAnswer.data?.status === 'signed-in'
      ? sessionAnswer.data.account.accountId
      : null;
  const signedIn = accountId !== null;
  const signedOut = ended || sessionAnswer.data?.status === 'signed-out';
  const subscription = subscriptionOf(profile, knownSubscription);
  const account = (known: MarketingSubscription): ProactiveCardsAccount =>
    accountId === null
      ? { kind: 'signed-out' }
      : {
          kind: 'signed-in',
          accountId,
          createdAt: profile.data?.createdAt ?? null,
          subscription: known,
        };

  useEffect(() => {
    if (brainOpen) store.recordFirstSeen(now());
  }, [brainOpen, store, now]);

  useEffect(() => {
    if (signedIn) store.markSignedInHere();
  }, [signedIn, store]);

  const noteAccount = useEffectEvent(() => session.accountSeen(account(subscription)));
  useEffect(() => {
    if (accountId !== null || signedOut) noteAccount();
  }, [accountId, signedOut]);

  const decide = useEffectEvent((known: MarketingSubscription) => {
    session.decide({ account: account(known), now: now() });
  });
  useEffect(() => {
    if (cardsCanShow && (signedIn || signedOut)) decide(subscription);
  }, [cardsCanShow, signedIn, signedOut, subscription]);
}

export function useProactiveCard(
  session: ProactiveCardsSession = proactiveCardsSession,
  { onScreen = true, now = Date.now }: { onScreen?: boolean; now?: () => number } = {},
): ProactiveCard | null {
  const card = useSyncExternalStore(session.subscribe, session.card, session.card);
  const checklistShowing = useOnboardingChecklistShowing();
  useEffect(() => {
    if (checklistShowing) session.setAside();
  }, [checklistShowing, session]);
  const visible = checklistShowing ? null : card;
  useEffect(() => {
    if (visible === null || !onScreen) return;
    const timer = setTimeout(() => session.seen(visible, now()), CORNER_CARD_SEEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [visible, onScreen, session, now]);
  return visible;
}
