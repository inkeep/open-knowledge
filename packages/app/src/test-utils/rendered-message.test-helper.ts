import { decodeEntityRefs } from '@inkeep/openknowledge-core/markdown/entity-ref-guard';
import { I18nProvider } from '@lingui/react';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { i18n } from '@/lib/i18n';
import type { Notice } from '@/lib/toast';

export function renderedMessageText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  const markup = renderToStaticMarkup(createElement(I18nProvider, { i18n }, node));
  return decodeEntityRefs(markup.replace(/<[^>]+>/g, ''));
}

export function renderedNotice(notice: Notice): Notice {
  return {
    ...notice,
    title: renderedMessageText(notice.title),
    ...(notice.description === undefined
      ? {}
      : { description: renderedMessageText(notice.description) }),
  };
}
