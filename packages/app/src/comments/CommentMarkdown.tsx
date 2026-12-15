import type { JSONContent } from '@tiptap/core';
import { Fragment, type ReactNode, Suspense } from 'react';
import { ChunkFailureFallback } from '@/components/ChunkFailureFallback';
import { CloudPagePreview } from '@/editor/link-preview/CloudPagePreview';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';
import { asksForNewWindow, openExternalUrl } from '@/lib/external-link';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { commentTextContent } from './comment-rich-text';

const ChatCodeBlock = lazyWithPreload(async () => ({
  default: (await import('@/components/acp/AgentMarkdown')).AgentMarkdown,
}));

export function fencedCommentCode(code: string, language: unknown): string {
  const longestBacktickRun = Math.max(0, ...[...code.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  const info = typeof language === 'string' && /^[\w#+.-]+$/.test(language) ? language : '';
  return `${fence}${info}\n${code}\n${fence}`;
}

function CommentCodeBlock({ code, language }: { code: string; language: unknown }) {
  const plain = (
    <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-1sm">
      <code>{code}</code>
    </pre>
  );
  return (
    <ChunkFailureFallback fallback={plain}>
      <Suspense fallback={plain}>
        <ChatCodeBlock text={fencedCommentCode(code, language)} />
      </Suspense>
    </ChunkFailureFallback>
  );
}

type ContentMark = NonNullable<JSONContent['marks']>[number];

function nonClickableHref(node: JSONContent): string | undefined {
  const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
  return typeof href === 'string' && !isSafeNavigationUrl(href) ? href : undefined;
}

export function CommentMarkdown({
  content,
  renderMention,
  previewPageLinks = false,
}: {
  previewPageLinks?: boolean;
  content: JSONContent;
  renderMention: (mark: ContentMark, label: string) => ReactNode;
}) {
  function render(node: JSONContent): ReactNode {
    if (node.type === 'text') {
      const text = node.text ?? '';
      const mention = node.marks?.find((mark) => mark.type.startsWith('comment'));
      let value: ReactNode = mention ? renderMention(mention, text) : text;
      for (const mark of node.marks ?? []) {
        if (mark.type === 'strong') value = <strong>{value}</strong>;
        else if (mark.type === 'emphasis') value = <em>{value}</em>;
        else if (mark.type === 'strike') value = <s>{value}</s>;
        else if (mark.type === 'code')
          value = (
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-1sm">{value}</code>
          );
        else if (
          mark.type === 'link' &&
          typeof mark.attrs?.href === 'string' &&
          isSafeNavigationUrl(mark.attrs.href)
        ) {
          const href = mark.attrs.href;
          const link = (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="wrap-anywhere font-medium text-primary underline underline-offset-2"
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                openExternalUrl(href, { newWindow: asksForNewWindow(event) });
              }}
            >
              {value}
            </a>
          );
          value = previewPageLinks ? <CloudPagePreview href={href}>{link}</CloudPagePreview> : link;
        }
      }
      return value;
    }
    const occurrences = new Map<string, number>();
    const children = node.content?.map((child, index, siblings) => {
      const identity = JSON.stringify(child);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      const href = nonClickableHref(child);
      let destination = '';
      if (href !== undefined && nonClickableHref(siblings[index + 1] ?? {}) !== href) {
        let start = index;
        while (start > 0 && nonClickableHref(siblings[start - 1]) === href) start -= 1;
        const label = siblings
          .slice(start, index + 1)
          .map(commentTextContent)
          .join('');
        if (label !== href) destination = ` (${href})`;
      }
      return (
        <Fragment key={`${identity}:${occurrence}`}>
          {render(child)}
          {destination}
        </Fragment>
      );
    });
    switch (node.type) {
      case 'doc':
        return <>{children}</>;
      case 'paragraph':
        return <p className="whitespace-pre-wrap">{children}</p>;
      case 'hardBreak':
        return <br />;
      case 'blockquote':
        return (
          <blockquote className="border-muted-foreground/30 border-s-2 ps-3 text-muted-foreground">
            {children}
          </blockquote>
        );
      case 'list':
        return node.attrs?.ordered ? (
          <ol start={node.attrs.start} className="list-outside list-decimal space-y-1 ps-5">
            {children}
          </ol>
        ) : (
          <ul className="list-outside list-disc space-y-1 ps-5">{children}</ul>
        );
      case 'listItem':
        return <li>{children}</li>;
      case 'codeBlock':
        return <CommentCodeBlock code={commentTextContent(node)} language={node.attrs?.language} />;
      default:
        return <>{children}</>;
    }
  }
  return render(content);
}
