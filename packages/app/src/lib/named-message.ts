import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n, type MessageDescriptor } from '@lingui/core';
import type { ReactElement } from 'react';
import { renderEntityName, renderEntityNameList } from '@/components/entity-name';
import { renderLocalizedMessage } from './render-localized-message';
import { formatToolList } from './tool-list-format';

type NamedMessage = { readonly text: string | MessageDescriptor; readonly rich: ReactElement };
export type ProseMessage = string | NamedMessage;

export function namedMessage(
  message: MessageDescriptor,
  names: Readonly<Record<string, string | readonly string[]>>,
): NamedMessage {
  const textValues: Record<string, string> = {};
  const richValues: Record<string, ReactElement> = {};
  for (const [key, value] of Object.entries(names)) {
    if (typeof value === 'string') {
      textValues[key] = escapeNameForDisplay(value);
      richValues[key] = renderEntityName(value);
    } else {
      textValues[key] = formatToolList(value.map(escapeNameForDisplay), i18n.locale);
      richValues[key] = renderEntityNameList(value, i18n.locale);
    }
  }
  return {
    text: { ...message, values: textValues },
    rich: renderLocalizedMessage(message, richValues),
  };
}

export function messageContent(message: ProseMessage) {
  return typeof message === 'string' ? message : message.rich;
}

export function messageText(message: ProseMessage, translate = i18n._.bind(i18n)) {
  const text = typeof message === 'string' ? message : message.text;
  return typeof text === 'string' ? text : translate(text);
}
