import { Trans, useLingui } from '@lingui/react/macro';
import { X } from 'lucide-react';
import {
  type ComponentProps,
  type FC,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
} from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/base-card';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { DISCORD_INVITE_URL, X_PROFILE_URL } from '@/lib/social-links';
import DiscordIcon from './icons/discord.svg?react';
import XTwitterIcon from './icons/x-twitter.svg?react';

export const THANKS_AUTO_CLOSE_MS = 60_000;

export interface NudgeCardThanks {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly children?: ReactNode;
}

export function NudgeCard({
  label,
  title,
  description,
  onClose,
  children,
  actions,
  thanks = null,
  thanksCloseAfterMs = THANKS_AUTO_CLOSE_MS,
}: {
  label: string;
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  actions?: ReactNode;
  thanks?: NudgeCardThanks | null;
  thanksCloseAfterMs?: number;
}) {
  const { t } = useLingui();
  const thanked = thanks !== null;
  const cardRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const focusInCardAtSubmit = useRef(false);
  useEffect(() => {
    if (!thanked) return;
    const focused = document.activeElement;
    const focusLostFromCard =
      (focused === null || focused === document.body) && focusInCardAtSubmit.current;
    if (cardRef.current?.contains(focused) === true || focusLostFromCard) titleRef.current?.focus();
  }, [thanked]);
  const closeAfterThanks = useEffectEvent(onClose);
  useEffect(() => {
    if (!thanked) return;
    const timer = setTimeout(closeAfterThanks, thanksCloseAfterMs);
    return () => clearTimeout(timer);
  }, [thanked, thanksCloseAfterMs]);
  const shownDescription = thanks === null ? description : thanks.description;
  const body = thanks === null ? children : thanks.children;
  return (
    <Card
      render={
        <section
          ref={cardRef}
          aria-label={label}
          onSubmitCapture={() => {
            focusInCardAtSubmit.current =
              cardRef.current?.contains(document.activeElement) === true;
          }}
        />
      }
      size="sm"
      className="floating-card-surface subtle-scrollbar min-h-0 overflow-y-auto overscroll-contain rounded-lg ring-0 ring-transparent"
    >
      <CardHeader aria-live="polite">
        <CardTitle
          ref={titleRef}
          tabIndex={thanked ? -1 : undefined}
          className="focus:outline-none"
        >
          {thanks === null ? title : thanks.title}
        </CardTitle>
        {shownDescription ? <CardDescription>{shownDescription}</CardDescription> : null}
        <CardAction>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={t`Close`}
            className="-me-1.5 -mt-1 text-muted-foreground"
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </CardAction>
      </CardHeader>
      {body ? <CardContent>{body}</CardContent> : null}
      {thanks === null && actions ? (
        <CardFooter className="gap-2 border-t-0 bg-transparent pt-0">{actions}</CardFooter>
      ) : null}
    </Card>
  );
}

const FollowLink: FC<{ href: string; label: string; icon: FC<ComponentProps<'svg'>> }> = ({
  href,
  label,
  icon: Icon,
}) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    onClick={(e) => dispatchExternalLinkClick(e, href)}
    onAuxClick={(e) => dispatchExternalLinkClick(e, href)}
    aria-label={label}
    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
  >
    <Icon aria-hidden="true" className="size-3.5" />
  </a>
);

export function FollowUsLinks() {
  const { t } = useLingui();
  return (
    <nav
      aria-label={t`Follow us on social media`}
      className="flex items-center gap-1.5 text-muted-foreground text-xs"
    >
      <span className="me-0.5">
        <Trans>Follow us on</Trans>
      </span>
      <FollowLink href={X_PROFILE_URL} label={t`Follow us on X`} icon={XTwitterIcon} />
      <FollowLink href={DISCORD_INVITE_URL} label={t`Join us on Discord`} icon={DiscordIcon} />
    </nav>
  );
}
