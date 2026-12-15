import { Trans, useLingui } from '@lingui/react/macro';
import { Star } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { FeedbackForm, type FeedbackRating } from '@/components/FeedbackForm';
import { FollowUsLinks, NudgeCard } from '@/components/NudgeCard';
import { SubscribeEmailForm } from '@/components/SubscribeForm';
import { buttonVariants } from '@/components/ui/base-button';
import { useProactiveCard } from '@/hooks/use-proactive-cards';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import {
  type ProactiveCard,
  type ProactiveCardsSession,
  proactiveCardsSession,
} from '@/lib/proactive-cards-store';
import { GITHUB_REPO_URL } from '@/lib/social-links';
import { useMarketingSubscription } from '@/lib/use-marketing-subscription';
import { cn } from '@/lib/utils';

export const FEEDBACK_CARD_SOURCE = 'proactive_card';

export function StarCard({ onClose }: { onClose: () => void }) {
  const { t } = useLingui();
  return (
    <NudgeCard
      label={t`Spread the word`}
      title={<Trans>Spread the word</Trans>}
      description={<Trans>Help others find OpenKnowledge.</Trans>}
      onClose={onClose}
      actions={
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(buttonVariants(), 'w-full')}
          onClick={(e) => {
            dispatchExternalLinkClick(e, GITHUB_REPO_URL);
            onClose();
          }}
          onAuxClick={(e) => {
            if (e.button !== 1) return;
            dispatchExternalLinkClick(e, GITHUB_REPO_URL);
            onClose();
          }}
        >
          <Star aria-hidden="true" />
          <Trans>Star on GitHub</Trans>
        </a>
      }
    />
  );
}

export function FeedbackNudgeCard({
  onClose,
  onSuccess,
}: {
  onClose: () => void;
  onSuccess?: () => void;
}) {
  const { t } = useLingui();
  const [sent, setSent] = useState<FeedbackRating | null>(null);
  return (
    <NudgeCard
      label={t`Share feedback`}
      title={<Trans>Tell us how it's going</Trans>}
      onClose={onClose}
      thanks={
        sent === null
          ? null
          : {
              title: <Trans>Thanks for the feedback!</Trans>,
              children: sent === 'positive' ? <FollowUsLinks /> : undefined,
            }
      }
    >
      <FeedbackForm
        compact
        source={FEEDBACK_CARD_SOURCE}
        successToast={false}
        onSuccess={(rating) => {
          setSent(rating);
          onSuccess?.();
        }}
      />
    </NudgeCard>
  );
}

export function NewsletterCard({
  onClose,
  onSubscribed,
}: {
  onClose: () => void;
  onSubscribed?: () => void;
}) {
  const { t } = useLingui();
  const { subscribed: accountSubscribed, recordSubscribed } = useMarketingSubscription();
  const [subscribed, setSubscribed] = useState(false);
  const subscribedElsewhere = accountSubscribed && !subscribed;
  const closeSubscribedElsewhere = useEffectEvent(onClose);
  useEffect(() => {
    if (subscribedElsewhere) closeSubscribedElsewhere();
  }, [subscribedElsewhere]);
  return (
    <NudgeCard
      label={t`Stay in the loop`}
      title={<Trans>Stay in the loop</Trans>}
      description={<Trans>Product updates in your inbox.</Trans>}
      onClose={onClose}
      thanks={
        subscribed
          ? {
              title: <Trans>Thanks for subscribing!</Trans>,
              description: <Trans>Watch your inbox for product updates.</Trans>,
              children: <FollowUsLinks />,
            }
          : null
      }
    >
      <SubscribeEmailForm
        source="post_update_card"
        compactSubmit
        onSubscribed={() => {
          setSubscribed(true);
          recordSubscribed();
          onSubscribed?.();
        }}
      />
    </NudgeCard>
  );
}

function ShownCard({
  card,
  onClose,
  onUsed,
}: {
  card: ProactiveCard;
  onClose: () => void;
  onUsed: () => void;
}) {
  switch (card) {
    case 'star':
      return <StarCard onClose={onClose} />;
    case 'feedback':
      return <FeedbackNudgeCard onClose={onClose} onSuccess={onUsed} />;
    case 'newsletter':
      return <NewsletterCard onClose={onClose} onSubscribed={onUsed} />;
  }
}

export function CornerCardStack({
  session = proactiveCardsSession,
  hidden = false,
  onFocusLost,
}: {
  session?: ProactiveCardsSession;
  hidden?: boolean;
  onFocusLost?: () => void;
}) {
  const { t } = useLingui();
  const stack = useRef<HTMLElement>(null);
  const card = useProactiveCard(session, { onScreen: !hidden });
  const close = () => {
    const hadFocus = stack.current?.contains(document.activeElement) === true;
    session.close(Date.now());
    if (hadFocus) onFocusLost?.();
  };
  return (
    <section
      ref={stack}
      hidden={hidden}
      aria-label={t`Updates and feedback`}
      data-testid="corner-card-stack"
      className="pointer-events-none fixed start-3 bottom-3 z-40 w-72 max-w-[calc(100vw-1.5rem)] has-[>:empty]:hidden"
    >
      <div
        data-testid="corner-card-stack-column"
        className="corner-card-column flex max-h-[calc(100vh-var(--ok-app-header-height,2.75rem)-1.5rem)] flex-col gap-2"
      >
        {card === null ? null : (
          <ShownCard card={card} onClose={close} onUsed={() => session.used(card, Date.now())} />
        )}
      </div>
    </section>
  );
}
