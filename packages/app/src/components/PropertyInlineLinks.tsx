import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { ComponentProps, ReactNode } from 'react';
import { useFrontmatterDocName } from '@/components/FrontmatterBindingContext';
import { UserText } from '@/components/UserText';
import { claimFileUrlLinkClick, opensFileUrlLink } from '@/editor/file-url-link-click';
import {
  chipLinkActivation,
  sectionHashHref,
  toInternalHashHref,
} from '@/editor/internal-link-helpers';
import {
  linksToMissingPage,
  markdownLinkAddress,
  openMarkdownLink,
  resolveMarkdownLink,
} from '@/editor/markdown-link-destination';
import type { PageListCacheSnapshot } from '@/editor/page-list-cache';
import { claimSingleFileLinkClick, linksToAnotherFile } from '@/editor/single-file-link-click';
import { usePageListCache } from '@/editor/use-page-list-cache';
import { routeHref, useCurrentRoute } from '@/lib/app-route';
import { fileLinkOpenAddress } from '@/lib/asset-download';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { toast, toastId } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  hasInlineLinks,
  type PropertyInlineSegment,
  tokenizePropertyInlineLinks,
} from './property-inline-link-tokens';

const LINK_CLASS = cn(
  'text-link underline decoration-link/40 underline-offset-2 hover:decoration-link',
  'focus-visible:outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring',
);

interface PropertyInlineLinksProps {
  text: string;
  className?: string;
}

export function PropertyInlineLinks({ text, className }: PropertyInlineLinksProps): ReactNode {
  const pageList = usePageListCache();
  if (!hasInlineLinks(text)) {
    return <UserText className={className}>{text}</UserText>;
  }

  const segments = tokenizePropertyInlineLinks(text);
  return (
    <UserText className={className} data-testid="property-inline-links">
      {segments.map((seg, i) => renderSegment(seg, i, pageList))}
    </UserText>
  );
}

function renderSegment(
  seg: PropertyInlineSegment,
  index: number,
  pageList: PageListCacheSnapshot | null,
): ReactNode {
  const key = index;
  switch (seg.type) {
    case 'text':
      return <span key={key}>{seg.value}</span>;

    case 'wikilink': {
      const label = seg.alias ?? (seg.anchor ? `${seg.target}#${seg.anchor}` : seg.target);
      const hash = toInternalHashHref({ docName: seg.target, anchor: seg.anchor }, pageList);
      return (
        <a
          key={key}
          href={hash === null ? undefined : routeHref(hash)}
          data-testid="property-inline-wikilink"
          data-target={seg.target}
          title={seg.target}
          className={cn(
            'rounded-sm px-0.5 text-link underline decoration-link/40 underline-offset-2 hover:decoration-link',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          {label}
        </a>
      );
    }

    case 'link':
      return <MarkdownLink key={key} href={seg.url} label={seg.text} pageList={pageList} />;

    case 'autolink':
      return (
        <ExternalLink key={key} url={seg.url} label={seg.url} testId="property-inline-autolink" />
      );
  }
}

function ExternalLink({ url, label, testId }: { url: string; label: string; testId: string }) {
  const address = fileLinkOpenAddress(url);
  return (
    <a
      href={address}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      onClick={(e) => dispatchExternalLinkClick(e, address)}
      onAuxClick={(e) => {
        if (e.button === 1) dispatchExternalLinkClick(e, address);
      }}
      title={url}
      className={LINK_CLASS}
    >
      {label}
    </a>
  );
}

function MarkdownLink({
  href,
  label,
  pageList,
}: {
  href: string;
  label: string;
  pageList: PageListCacheSnapshot | null;
}) {
  const docName = useFrontmatterDocName();
  const singleFileHost = useLocalSingleFileHost();
  const link = { text: href, kind: 'markdown' } as const;
  const opensFile = opensFileUrlLink(href);
  const besideNote = !opensFile && singleFileHost !== null && linksToAnotherFile(link, docName);
  if (besideNote && singleFileHost === 'browser') {
    return (
      <span title={href}>
        {label}
        <span className="sr-only">
          {' '}
          <Trans>This link won't open in the browser.</Trans>
        </span>
      </span>
    );
  }

  const destination = resolveMarkdownLink({ href, docName, cache: pageList });
  const inApp = destination === null || destination.kind === 'external' ? null : destination;
  if (inApp === null && !besideNote && !opensFile) {
    return <ExternalLink url={href} label={label} testId="property-inline-link" />;
  }

  const follow = (newTab: boolean, repeat: boolean, newWindow?: boolean) =>
    claimFileUrlLinkClick(href, { repeat }) ??
    claimSingleFileLinkClick(link, docName, { repeat }) ??
    (inApp !== null && openMarkdownLink(inApp, { docName, newTab, newWindow }));
  if (inApp?.kind === 'section') {
    return (
      <SectionLink
        anchor={inApp.anchor}
        docName={docName}
        pageList={pageList}
        title={href}
        {...chipLinkActivation(follow, () => {})}
      >
        {label}
      </SectionLink>
    );
  }

  const address = inApp === null ? href : markdownLinkAddress(inApp, pageList);
  const refused = inApp !== null && !besideNote && linksToMissingPage(inApp, pageList);
  return (
    <a
      href={address ?? undefined}
      data-testid="property-inline-link"
      {...(refused ? missingPageActivation(href) : chipLinkActivation(follow, () => {}, address))}
      title={href}
      className={LINK_CLASS}
    >
      {label}
    </a>
  );
}

function missingPageActivation(href: string) {
  const refuse = (event: { preventDefault(): void }) => {
    event.preventDefault();
    toast.show({
      id: toastId(`property-link-not-found:${href}`),
      title: t`Page not found`,
      tone: 'error',
    });
  };
  return {
    onClick: refuse,
    onAuxClick: (event: { readonly button: number; preventDefault(): void }) => {
      if (event.button === 1) refuse(event);
    },
  };
}

function SectionLink({
  anchor,
  docName,
  pageList,
  children,
  ...linkProps
}: Omit<ComponentProps<'a'>, 'href' | 'className'> & {
  anchor: string;
  docName: string;
  pageList: PageListCacheSnapshot | null;
}) {
  const route = useCurrentRoute();
  const hash = sectionHashHref(anchor, docName, route, pageList);
  return (
    <a
      href={hash === null ? undefined : routeHref(hash)}
      data-testid="property-inline-link"
      {...linkProps}
      className={LINK_CLASS}
    >
      {children}
    </a>
  );
}
