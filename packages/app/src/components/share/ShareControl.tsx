import { useLingui } from '@lingui/react/macro';
import { Building2, Globe, Link, Lock, Share2, Users } from 'lucide-react';
import { type ReactNode, type RefObject, useId, useState } from 'react';
import { CopyLabelButton, CopyLabelWords } from '@/components/copy/CopyLabelButton';
import { CopyGlyph, CopyStatus, TooltipWords } from '@/components/copy/copy-trigger';
import { useCopyAction } from '@/components/copy/use-copy';
import type { PublishIndicator } from '@/components/publish/PublishSite';
import { StatusDot } from '@/components/publish/publish-status';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { copyLinkWithToast } from '@/lib/copy-text-with-toast';
import type { ShareAudience } from '@/lib/share/share-people';
import { cn } from '@/lib/utils';
import type { ShareDocumentModel } from './use-share-document';

export function ShareAudienceIcon({
  audience,
  className = 'size-3.5',
}: {
  audience: ShareAudience;
  className?: string;
}) {
  const Icon = audience === 'workspace' ? Building2 : audience === 'people' ? Users : Lock;
  return <Icon aria-hidden="true" data-audience={audience} className={className} />;
}

function ShareStatusIcon({
  audience,
  indicator,
  surface,
  unknown,
}: {
  audience: ShareAudience | null;
  indicator: PublishIndicator;
  surface: 'button' | 'menu';
  unknown: ReactNode;
}) {
  const size = surface === 'menu' ? 'size-4' : 'size-3.5';
  if (indicator !== null)
    return (
      <span
        className="relative flex"
        data-testid={surface === 'button' ? 'share-control-published' : undefined}
        data-state={indicator}
      >
        <Globe aria-hidden="true" className={size} />
        <StatusDot
          state={indicator}
          className={cn(
            'absolute -end-1 -top-1 ring-2 forced-colors:border-4 forced-colors:border-current',
            surface === 'menu' ? 'ring-popover' : 'ring-background',
            indicator === 'failed' && 'outline-1 outline-offset-1 outline-destructive/70',
          )}
        />
      </span>
    );
  if (audience !== null) return <ShareAudienceIcon audience={audience} className={size} />;
  return unknown;
}

function useAudienceWords(): (audience: ShareAudience, workspace: string | null) => string {
  const { t } = useLingui();
  return (audience, workspace) => {
    switch (audience) {
      case 'workspace':
        return workspace === null ? t`Everyone in the workspace` : t`Everyone in ${workspace}`;
      case 'people':
        return t`Shared with people`;
      case 'project':
        return t`Only people with access`;
    }
  };
}

export function PublishedDot({ indicator }: { indicator: Exclude<PublishIndicator, null> }) {
  return (
    <span
      aria-hidden="true"
      data-testid="share-control-published"
      data-state={indicator}
      className={cn(
        'pointer-events-none absolute -end-[3px] -top-[3px] size-[5px] rounded-full pointer-coarse:top-0 forced-colors:forced-color-adjust-none forced-colors:bg-[ButtonText] forced-colors:outline-[ButtonText]',
        indicator === 'live'
          ? 'bg-success'
          : 'bg-destructive outline-1 outline-offset-1 outline-destructive/70',
      )}
    />
  );
}

function shareButtonAppearance(labelled: boolean) {
  return {
    variant: 'ghost',
    size: labelled ? 'sm' : 'icon-sm',
    className: cn(
      'relative data-disabled:pointer-events-auto focus-visible:outline-hidden',
      labelled && 'px-1.5',
    ),
  } as const;
}

export function ShareCopyLinkButton({
  model,
  size,
}: {
  model: Pick<ShareDocumentModel, 'linkToCopy' | 'canCopyLink'>;
  size: 'sm' | 'default';
}) {
  const { t } = useLingui();
  const copy = useCopyAction(model.linkToCopy);
  return (
    <CopyLabelButton
      action={copy}
      label={t`Copy link`}
      variant="outline"
      size={size}
      glyph="link"
      disabled={!model.canCopyLink}
    />
  );
}

function PageCopyLinkButton({
  model,
  labelled,
}: {
  model: Pick<ShareDocumentModel, 'linkToCopy' | 'canCopyLink'>;
  labelled: boolean;
}) {
  const { t } = useLingui();
  const reasonId = useId();
  const copy = useCopyAction(model.linkToCopy);
  const label = t`Copy link`;
  const pending = !model.canCopyLink;
  const reason = pending ? t`The page link is still being prepared.` : null;
  const tooltip = reason ?? (labelled ? null : <TooltipWords label={label} state={copy.state} />);
  return (
    <>
      <Tooltip disabled={tooltip === null}>
        <TooltipTrigger
          closeOnClick={false}
          aria-describedby={pending ? reasonId : undefined}
          render={
            <Button
              {...shareButtonAppearance(labelled)}
              aria-label={label}
              disabled={pending}
              focusableWhenDisabled
              onClick={pending ? undefined : copy.copy}
            />
          }
        >
          <CopyGlyph state={copy.state} rest="link" />
          {labelled ? <CopyLabelWords action={copy} label={label} /> : null}
        </TooltipTrigger>
        {tooltip === null ? null : <TooltipContent>{tooltip}</TooltipContent>}
      </Tooltip>
      {pending ? (
        <span id={reasonId} hidden>
          {reason}
        </span>
      ) : null}
      <CopyStatus state={copy.state} note="none" />
    </>
  );
}

function ShareMenuItem({
  model,
  shareName,
  shareWords,
  onIntent,
}: {
  model: ShareDocumentModel;
  shareName: string;
  shareWords: string | null;
  onIntent?: () => void;
}) {
  const { t } = useLingui();
  const reasonId = useId();
  const { mode } = model;
  const settingUp = mode === 'pending';
  const [wasSettingUp, setWasSettingUp] = useState(settingUp);
  if (mode !== 'undecided' && wasSettingUp !== settingUp) setWasSettingUp(settingUp);
  if (mode === 'hidden' || (mode === 'undecided' && !wasSettingUp)) return null;
  mode satisfies 'undecided' | 'copy' | 'share' | 'pending';

  const copying = mode === 'copy';
  const sharing = mode === 'share';
  const label = copying ? t`Copy link` : t`Share`;
  const reason =
    mode === 'undecided'
      ? t`Checking sharing permissions…`
      : settingUp
        ? t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)
        : copying && !model.canCopyLink
          ? t`The page link is still being prepared.`
          : null;
  const words = sharing ? shareWords : null;
  const twoLines = words !== null || reason !== null;
  return (
    <DropdownMenuItem
      className={twoLines ? 'items-start *:first:mt-0.5' : undefined}
      disabled={reason !== null}
      label={label}
      aria-label={sharing ? shareName : label}
      aria-describedby={reason === null ? undefined : reasonId}
      onPointerEnter={sharing ? onIntent : undefined}
      onFocus={sharing ? onIntent : undefined}
      onClick={copying ? () => copyLinkWithToast(model.linkToCopy) : () => model.setOpen(true)}
    >
      {copying ? (
        <Link aria-hidden="true" />
      ) : sharing ? (
        <ShareStatusIcon
          audience={model.audience}
          indicator={model.publish.indicator}
          surface="menu"
          unknown={<Share2 aria-hidden="true" />}
        />
      ) : (
        <Share2 aria-hidden="true" />
      )}
      <span className="flex min-w-0 flex-col">
        <span>{label}</span>
        {words !== null ? (
          <span className="wrap-break-word text-muted-foreground text-xs">{words}</span>
        ) : null}
        {reason !== null && (
          <span id={reasonId} className="text-muted-foreground text-xs">
            {reason}
          </span>
        )}
      </span>
    </DropdownMenuItem>
  );
}

export function ShareControl({
  model,
  triggerRef,
  labelled,
  menu = false,
  onIntent,
}: {
  model: ShareDocumentModel;
  triggerRef: RefObject<HTMLButtonElement | null>;
  labelled: boolean;
  menu?: boolean;
  onIntent?: () => void;
}) {
  const { t } = useLingui();
  const audienceWords = useAudienceWords();
  const pending = model.mode === 'pending';
  const indicator = pending ? null : model.publish.indicator;
  const label = t`Share`;
  const words = pending
    ? t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)
    : indicator === 'live'
      ? t`Published to the web`
      : indicator === 'failed'
        ? t`Published to the web · Publish failed`
        : model.audience === null
          ? null
          : audienceWords(model.audience, model.workspaceName);
  const name = words === null ? label : t`Share. ${words}`;
  if (menu)
    return <ShareMenuItem model={model} shareName={name} shareWords={words} onIntent={onIntent} />;
  if (model.mode === 'hidden') return null;
  if (model.mode === 'undecided') return <span hidden />;
  if (model.mode === 'copy') return <PageCopyLinkButton model={model} labelled={labelled} />;
  model.mode satisfies 'share' | 'pending';
  const tooltip = labelled ? words : words === null ? label : t`Share · ${words}`;
  return (
    <Tooltip disabled={tooltip === null}>
      <TooltipTrigger
        render={
          <Button
            {...shareButtonAppearance(labelled)}
            type="button"
            disabled={pending}
            focusableWhenDisabled
            aria-label={labelled && words === null ? undefined : name}
            ref={triggerRef}
            data-testid="share-control"
            data-audience={pending ? undefined : (model.audience ?? undefined)}
            onPointerEnter={pending ? undefined : onIntent}
            onFocus={pending ? undefined : onIntent}
            onClick={pending ? undefined : () => model.setOpen(true)}
          />
        }
      >
        {labelled ? (
          <>
            <ShareStatusIcon
              audience={pending ? null : model.audience}
              indicator={indicator}
              surface="button"
              unknown={<Share2 aria-hidden="true" className="invisible size-3.5" />}
            />
            {label}
          </>
        ) : (
          <>
            <Share2 aria-hidden="true" className="size-3.5" />
            {indicator === null ? null : <PublishedDot indicator={indicator} />}
          </>
        )}
      </TooltipTrigger>
      {tooltip === null ? null : <TooltipContent>{tooltip}</TooltipContent>}
    </Tooltip>
  );
}
