import { useLingui } from '@lingui/react/macro';
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  use,
  useEffect,
  useSyncExternalStore,
} from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import {
  Block,
  type BlockProps,
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
  type StreamdownProps,
} from 'streamdown';
import { type ListedPageFilenames, useOptionalPageList } from '@/components/PageListContext';
import { currentChatMath, loadChatMath, subscribeChatMath } from '@/lib/acp/chat-math';
import { CHAT_REHYPE_PLUGINS } from '@/lib/acp/chat-rehype-plugins';
import { codeHighlighter } from '@/lib/acp/code-highlighter';
import { settleMathFences } from '@/lib/acp/math-fences';
import { remarkHardBreaks } from '@/lib/acp/remark-hard-breaks';
import { remarkUntrustedContent } from '@/lib/acp/remark-untrusted-content';
import { routeHref } from '@/lib/app-route';
import { useShownBrain } from '@/lib/brain-scope';
import { assetPathFromHash, docPathFromHash } from '@/lib/doc-hash';
import { cn } from '@/lib/utils';
import { localFilePathOfHref, openChatFileLink } from './chat-file-links';
import {
  isPagePathHref,
  rehypeNetworkPathLinksAsText,
  rehypeUnmatchedRelativePageLinksAsText,
  remarkDocPathLinks,
  withCloudPageFilenames,
} from './doc-path-links';
import { DocPathResolverReadyContext } from './doc-path-links-context';
import { type MentionLink, remarkMentionLinks } from './mention-links';
import { remarkReferenceLinks } from './reference-links';

const EXTERNAL_LINK_CLASS = 'wrap-anywhere font-medium text-primary underline';

const REPAIR_WITHOUT_MATH_CLOSERS: StreamdownProps['remend'] = { katex: false };

const ReplyPageFilenamesContext = createContext<ListedPageFilenames | undefined>(undefined);

function ListedFilenameBlock(props: BlockProps): ReactNode {
  const listing = use(ReplyPageFilenamesContext);
  return <Block {...props} remarkPlugins={withCloudPageFilenames(props.remarkPlugins, listing)} />;
}

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function linkDestinationsClass(hrefs: readonly string[]): string {
  const joined = hrefs.join('\n');
  let hash = 5381;
  for (let index = 0; index < joined.length; index++) {
    hash = (Math.imul(hash, 33) ^ joined.charCodeAt(index)) >>> 0;
  }
  return `ok-links-${hash.toString(36)}`;
}

function classLinkAncestors(node: HastNode): string[] {
  const hrefs: string[] = [];
  for (const child of node.children ?? []) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'a') {
      const href = child.properties?.href;
      hrefs.push(typeof href === 'string' ? href : '');
    }
    hrefs.push(...classLinkAncestors(child));
  }
  if (node.type === 'element' && node.tagName !== 'a' && hrefs.length > 0) {
    const className = node.properties?.className;
    const classes = Array.isArray(className)
      ? className
      : className === undefined
        ? []
        : [className];
    node.properties = { ...node.properties, className: [...classes, linkDestinationsClass(hrefs)] };
  }
  return hrefs;
}

function rehypeLinkDestinationClasses() {
  return (tree: HastNode): void => {
    classLinkAncestors(tree);
  };
}

const REPLY_REHYPE_PLUGINS = [
  ...CHAT_REHYPE_PLUGINS.flatMap((plugin) =>
    plugin === defaultRehypePlugins.harden
      ? [rehypeNetworkPathLinksAsText, rehypeUnmatchedRelativePageLinksAsText, plugin]
      : [plugin],
  ),
  rehypeLinkDestinationClasses,
];

function AgentAnchor(props: { href?: string; children?: ReactNode }): ReactNode {
  const { t } = useLingui();
  const shownBrain = useShownBrain();
  const pageList = useOptionalPageList();
  const resolverReady = use(DocPathResolverReadyContext);
  const cloudPageFilenames = use(ReplyPageFilenamesContext);
  const { href, children } = props;
  if (href?.startsWith('#/')) {
    const documentPath = docPathFromHash(href) ?? assetPathFromHash(href) ?? href;
    return (
      <a
        href={routeHref(href)}
        data-testid="agent-thread-doc-link"
        title={t`Open ${documentPath}`}
        className="text-primary underline underline-offset-2 decoration-primary/40 hover:decoration-primary"
      >
        {children}
      </a>
    );
  }
  const localPath =
    href === undefined || window.okDesktop?.shell === undefined ? null : localFilePathOfHref(href);
  const brainListingPending =
    shownBrain?.kind === 'cloud'
      ? cloudPageFilenames === undefined
      : shownBrain?.kind === 'local' &&
        !resolverReady &&
        (pageList === null || pageList.loading || (!pageList.listed && pageList.error !== null));
  if (href !== undefined && isPagePathHref(href) && (localPath === null || brainListingPending)) {
    return children;
  }
  if (localPath !== null) {
    const open = (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      event.preventDefault();
      if (event.detail > 1) return;
      openChatFileLink(localPath);
    };
    return (
      <a
        href={href}
        onClick={open}
        onAuxClick={open}
        data-streamdown="link"
        className={EXTERNAL_LINK_CLASS}
      >
        {children}
      </a>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-streamdown="link"
      className={EXTERNAL_LINK_CLASS}
    >
      {children}
    </a>
  );
}

export function AgentMarkdown({
  text,
  className,
  untrusted = false,
  mentionLinks = [],
  cloudPageFilenames,
}: {
  text: string;
  cloudPageFilenames?: ListedPageFilenames;
  className?: string;
  untrusted?: boolean;
  mentionLinks?: readonly MentionLink[];
}): ReactNode {
  const resolverReady = use(DocPathResolverReadyContext);
  const loadedMath = useSyncExternalStore(subscribeChatMath, currentChatMath, currentChatMath);
  const wantsMath = text.includes('$$');
  const math = wantsMath ? loadedMath : null;
  useEffect(() => {
    if (wantsMath) loadChatMath();
  }, [wantsMath]);
  return (
    <ErrorBoundary
      resetKeys={[text]}
      fallbackRender={() => <span className="whitespace-pre-wrap">{text}</span>}
      onError={(error) => {
        console.error('[AgentMarkdown] markdown render failed, falling back to plain text', error);
      }}
    >
      <ReplyPageFilenamesContext value={cloudPageFilenames}>
        <Streamdown
          key={`${resolverReady ? 'with-resolver' : 'no-resolver'}:${math === null ? 'text' : 'math'}`}
          BlockComponent={ListedFilenameBlock}
          className={cn(
            math !== null && 'overflow-clip [overflow-clip-margin:0.5rem]',
            '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_pre_code>span]:block [&_ol]:list-outside [&_ul]:list-outside [&_ol]:ps-6 [&_ul]:ps-6 [&_li+li]:mt-2 [&_li>p]:block! [&_li>*+*]:mt-2 [&_li_[data-streamdown=code-block]]:my-2! [&_code]:text-1sm [&_pre]:text-1sm [&_[data-streamdown=code-block-body]]:p-3 [&_[data-streamdown=code-block-body]]:max-h-80 [&_[data-streamdown=code-block-body]]:overflow-auto [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1',
            className,
          )}
          remarkPlugins={[
            ...Object.values(defaultRemarkPlugins),
            remarkHardBreaks,
            ...(untrusted ? [remarkUntrustedContent()] : []),
            remarkMentionLinks(mentionLinks),
            remarkDocPathLinks(),
            remarkReferenceLinks,
          ]}
          rehypePlugins={REPLY_REHYPE_PLUGINS}
          components={{ a: AgentAnchor } as Components}
          lineNumbers={false}
          controls={{ code: { copy: true, download: false }, table: false, mermaid: false }}
          plugins={math === null ? { code: codeHighlighter } : { code: codeHighlighter, math }}
          remend={REPAIR_WITHOUT_MATH_CLOSERS}
          linkSafety={{ enabled: false }}
        >
          {math === null ? text : settleMathFences(text)}
        </Streamdown>
      </ReplyPageFilenamesContext>
    </ErrorBoundary>
  );
}
