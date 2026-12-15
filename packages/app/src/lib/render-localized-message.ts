import type { MessageDescriptor } from '@lingui/core';
import { type I18nContext, Trans, useLingui } from '@lingui/react';
import { createElement, type ReactElement, type ReactNode } from 'react';

export function renderLocalizedMessage(
  descriptor: MessageDescriptor,
  values?: Readonly<Record<string, ReactNode>>,
): ReactElement;
export function renderLocalizedMessage(descriptor: MessageDescriptor, values = descriptor.values) {
  return createElement(Trans, { ...descriptor, values });
}

type LocaleRenderer = (context: I18nContext) => ReactNode;

function LocalizedContent({ read }: { read: LocaleRenderer }) {
  return read(useLingui());
}

export function renderOnLocaleChange(read: LocaleRenderer) {
  return createElement(LocalizedContent, { read });
}
